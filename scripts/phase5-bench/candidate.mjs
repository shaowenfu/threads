import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {cp,lstat,readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {git,replay,testSummary} from '../bench-workspace.mjs'
import {acceptanceV2,solutionV1,targetFile} from './fixture.mjs'

const copy={recursive:true,errorOnExist:true,force:false}
const counts=logs=>({independent:testSummary(logs.acceptance),project:testSummary(logs.authored)})

// Only a clean, ordinary file at the exact expected path can reach the
// reviewer. Test code runs only in the same disposable replay as deliveries.
export async function controls(root,seed) {
  const testPath=join(root,'independent.mjs')
  await writeFile(testPath,acceptanceV2.replace("'../src/","'./src/"),{mode:0o600,flag:'wx'})
  const control={}
  for(const sample of ['baseline','superseded']) {
    const path=join(root,'control-'+sample)
    await cp(seed,path,copy)
    if(sample==='superseded') await writeFile(join(path,targetFile),solutionV1)
    const result=counts(await replay(path,testPath))
    assert.equal(result.independent.status,'assertion')
    assert.equal(result.independent.tests,14)
    assert.ok(result.independent.fail>0)
    assert.equal(result.project.status,'pass')
    control[sample]=result
  }
  return {testPath,control}
}

export async function evaluate({root,seed,testPath,jobs,coordinatorId,messageId}) {
  const {workspace}=jobs.read({coordinatorId,messageId})
  const baseline=git(seed,'rev-parse','HEAD')
  assert.equal(workspace?.base,baseline)
  assert.deepEqual(workspace.paths,[targetFile])
  const patch=join(root,'candidate.patch'),path=join(root,'replay')
  await cp(seed,path,copy)
  assert.equal(git(path,'rev-parse','HEAD'),baseline)
  assert.equal(git(path,'status','--porcelain'),'')
  const diff=(await jobs.patch(messageId)).toString('utf8')
  assert.doesNotMatch(diff,/^(new file mode|old mode|new mode|deleted file|rename |copy |GIT binary patch)/mu)
  await writeFile(patch,diff,{mode:0o600,flag:'wx'})
  assert.deepEqual(git(path,'apply','--numstat',patch).split('\n').map(row=>row.split('\t')[2]),[targetFile])
  git(path,'apply','--check','--index',patch)
  git(path,'apply','--index',patch)
  assert.equal(git(path,'diff','--cached','--name-only'),targetFile)
  assert.ok((await lstat(join(path,targetFile))).isFile())
  const source=await readFile(join(path,targetFile),'utf8')
  assert.ok(source && !source.includes('\0') && source.length<=16000)
  const checks=counts(await replay(path,testPath))
  const passed=checks.independent.status==='pass' && checks.independent.pass===14 &&
    checks.project.status==='pass' && checks.project.pass===2 && workspace.project?.candidate.status==='pass'
  const digest=createHash('sha256').update(source).digest('hex').slice(0,12)
  return {source,result:{digest,passed,...checks}}
}
