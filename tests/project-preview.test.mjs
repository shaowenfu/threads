import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {link,mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'
import {projectPreview} from '../apps/web/src/project-preview.ts'

const exec=promisify(execFile)

async function checkout(t) {
  const sandbox=await mkdtemp(join(tmpdir(),'threads-project-preview-'))
  t.after(()=>rm(sandbox,{recursive:true,force:true}))
  const root=join(sandbox,'checkout')
  await mkdir(root)
  async function file(relative,text) {
    const path=join(root,relative)
    await mkdir(dirname(path),{recursive:true})
    await writeFile(path,text)
    return path
  }
  return {sandbox,root,file}
}

test('returns original introduction and rules with stable source IDs and project-relative line ranges',async t=>{
  const f=await checkout(t)
  const description='这是管理实验室合成仪器库存的小工具。'
  await f.file('README.md',`# 样例备件仓\r\n\r\n${description}\r\n`)
  await f.file('README.zh-CN.md','# 中文补充\n这里记录样例的使用方式。\n')
  await f.file('AGENTS.md','# 任务规则\n\n- 运行已有测试。\n- 保持数据为合成样例。\n')
  await f.file('CLAUDE.md','交付之前核对每次修改的结果。\n')
  await f.file('docs/architecture.md','# 数据流\n输入是合成订单，结果为库存流水。\n')
  await f.file('.claude/rules/接口.md','---\npaths: "example/*"\n---\n# 合成接口\n复用稳定标识符。\n')
  await f.file('.claude/rules/nested/private.md','NOT_A_RULE_SOURCE')
  await f.file('docs/hidden.md','NOT_A_DOCUMENT_SOURCE')
  await f.file('package.json',JSON.stringify({name:'PRIVATE_PACKAGE_NAME',scripts:{test:'PRIVATE_COMMAND'},
    dependencies:{'PRIVATE_DEPENDENCY':'PRIVATE_DEPENDENCY_VALUE'}}))
  await f.file('src/main.mjs','NOT_A_SOURCE_FILE')
  await f.file('.git/HEAD','ref: refs/heads/local-sensitive-branch\n')
  await f.file('.git/refs/heads/local-sensitive-branch','123456789abcdef0123456789abcdef012345678\n')
  await f.file('.git/config','NOT_GIT_CONFIGURATION')

  const first=await projectPreview(f.root)
  const byLabel=Object.fromEntries(first.sources.map(source=>[source.label,source]))
  assert.equal(byLabel['README.md:1-3'].text,`# 样例备件仓\n\n${description}`)
  assert.equal(byLabel['AGENTS.md:1-4'].text,'# 任务规则\n\n- 运行已有测试。\n- 保持数据为合成样例。')
  assert.equal(byLabel['.claude/rules/接口.md:4-5'].text,'# 合成接口\n复用稳定标识符。')
  assert.equal(byLabel['.git/HEAD'].text,'当前提交 123456789abc。')
  assert.equal(byLabel['package.json'].text,'存在项目文件 package.json。')
  assert.equal(byLabel['src/'].text,'存在项目目录 src/。')
  assert.ok(first.sources.every(row=>/^[a-f0-9]{64}$/u.test(row.id)))
  assert.ok(!first.sources.some(row=>row.label.startsWith('/')))
  assert.doesNotMatch(JSON.stringify(first),/NOT_|PRIVATE_|local-sensitive-branch/u)
  assert.ok(!JSON.stringify(first).includes(f.root))
  assert.deepEqual(first.skipped,[])
  assert.deepEqual(await projectPreview(f.root),first)

  await f.file('README.md','# 样例备件仓\n\n更新后的项目介绍。\n')
  const next=await projectPreview(f.root)
  const revised=next.sources.find(row=>row.label==='README.md:1-3')
  assert.equal(revised.text,'# 样例备件仓\n\n更新后的项目介绍。')
  assert.notEqual(revised.id,byLabel['README.md:1-3'].id)
  assert.equal(next.sources.find(row=>row.label==='AGENTS.md:1-4').id,byLabel['AGENTS.md:1-4'].id)
})

test('ignores links and special files without reading their targets',async t=>{
  const f=await checkout(t)
  const outside=join(f.sandbox,'outside')
  await mkdir(outside)
  const outsideFile=join(outside,'private.md')
  await writeFile(outsideFile,'OUTSIDE_MARKER must never appear')
  await writeFile(join(outside,'architecture.md'),'OUTSIDE_MARKER from linked directory')
  await symlink(outsideFile,join(f.root,'README.md'))
  await link(outsideFile,join(f.root,'AGENTS.md'))
  await symlink(outside,join(f.root,'docs'),'dir')
  await symlink(outside,join(f.root,'.git'),'dir')
  await symlink(outsideFile,join(f.root,'package.json'))
  await exec('mkfifo',[join(f.root,'CLAUDE.md')])
  await f.file('README.zh-CN.md','该项目的公开备用说明。\n')

  const result=await projectPreview(f.root)
  assert.deepEqual(result.sources.map(row=>row.label),['README.zh-CN.md:1'])
  for(const path of ['README.md','AGENTS.md','CLAUDE.md','docs/architecture.md','package.json','.git/HEAD']) {
    assert.ok(result.skipped.some(label=>label.startsWith(path+' · ')),path)
  }
  assert.doesNotMatch(JSON.stringify(result),/OUTSIDE_MARKER/u)
  const linkedRoot=join(f.sandbox,'linked-checkout')
  await symlink(f.root,linkedRoot,'dir')
  assert.deepEqual((await projectPreview(linkedRoot)).sources,[])
})

test('omits invalid files, sensitive rows and invisible characters without joining across their line ranges',async t=>{
  const f=await checkout(t)
  const rows=[
    '# 有效标题',
    'repository purpose: fake-parts demo',
    'OPENAI_API_KEY=sk-proj-fixture-never-return-this-value',
    '先审核订单数量。',
    '使用 /home/fixture/private/account.txt 调试。',
    '说明文档须用简体中文。',
    'invisible\u200e marker is withheld',
    'PASSWORD:',
    '  multiline-fixture-secret',
    '',
    '无需网络即可阅读说明。',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'included-key-material-must-not-appear',
    '-----END OPENSSH PRIVATE KEY-----',
    '履历由独立验收确认。',
    '```sh',
    'configuration example is withheld',
    '```',
    '以上为公开约定。',
    'API key: placeholder-private-value',
    '配置保存在 /Custom Folder/hidden 中。',
  ]
  await f.file('README.md',rows.join('\n'))
  await f.file('CLAUDE.md',Buffer.from([0xc3,0x28]))
  await f.file('AGENTS.md','binary\0private')
  await f.file('docs/architecture.md','X'.repeat(65537))
  await f.file('.claude/rules/sk-or-do-not-return-this-token.md','identifier may itself be sensitive')
  const result=await projectPreview(f.root)
  assert.deepEqual(result.sources.map(source=>source.label),[
    'README.md:1-2','README.md:4','README.md:6','README.md:11','README.md:15','README.md:19',
  ])
  assert.deepEqual(result.sources.map(source=>source.text),[
    rows.slice(0,2).join('\n'),rows[3],rows[5],rows[10],rows[14],rows[18],
  ])
  assert.doesNotMatch(JSON.stringify(result),/fixture-secret|fixture-never|private\/account|private key|included-key|do-not-return|invisible marker|placeholder-private|Custom Folder/iu)
  for(const path of ['CLAUDE.md','AGENTS.md','docs/architecture.md','.claude/rules']) {
    assert.ok(result.skipped.some(label=>label.startsWith(path+' · ')),path)
  }
})

test('budgets preserve each major document and bound rules scanning',async t=>{
  const f=await checkout(t)
  for(const path of ['README.md','AGENTS.md','CLAUDE.md','docs/architecture.md','README.zh-CN.md']) {
    await f.file(path,'# 标题\n\n'+Array.from({length:100},(_,i)=>`第 ${i} 条说明 ${'测试样例。'.repeat(13)}`).join('\n'))
  }
  for(let i=0;i<68;i++) await f.file(`.claude/rules/rule-${i}.md`,'合成规则。')
  const result=await projectPreview(f.root)
  assert.ok(result.sources.length<=30)
  assert.ok(result.sources.reduce((n,row)=>n+row.text.length,0)<=5200)
  for(const source of result.sources) assert.ok(source.text.length<=880)
  for(const path of ['README.md','AGENTS.md','CLAUDE.md','docs/architecture.md','README.zh-CN.md']) {
    assert.match(result.sources.find(row=>row.label.startsWith(path+':')).text,/# 标题\n\n第 0 条说明/u)
  }
  assert.ok(result.skipped.some(item=>item.startsWith('.claude/rules · ')))
  assert.ok(result.sources.every(row=>!row.label.includes('/rule-')))
})

test('unsafe roots and nonlocal or malformed Git pointers are not used',async t=>{
  const f=await checkout(t)
  for(const path of ['', 'relative/root', f.root+'\0bad', join(f.root,'missing')]) {
    const result=await projectPreview(path)
    assert.deepEqual(result.sources,[])
    assert.equal(result.skipped.length,1)
    assert.ok(!result.skipped[0].includes(f.root))
  }
  for(const head of ['ref: ../../secret','ref: refs/heads/../../../secret','ref: refs/remotes/hidden','not a hash']) {
    await f.file('.git/HEAD',head+'\n')
    assert.ok(!(await projectPreview(f.root)).sources.some(source=>source.label==='.git/HEAD'))
  }
  await f.file('.git/HEAD','f'.repeat(64)+'\n')
  const result=await projectPreview(f.root)
  assert.equal(result.sources.find(source=>source.label==='.git/HEAD').text,'当前提交 ffffffffffff。')
})

test('a selected excerpt has the same identity in a full preview and a scoped reread near the character limit',async t=>{
  const f=await checkout(t)
  for(const path of ['README.md','AGENTS.md','CLAUDE.md','docs/architecture.md','README.zh-CN.md']) {
    await f.file(path,Array(9).fill('Document '+('a'.repeat(80))).join('\n'))
  }
  for(const name of ['a','b','c','d','e','f']) {
    await f.file('.claude/rules/'+name+'.md',Array(5).fill('Rule '+name+' '+('b'.repeat(80))).join('\n'))
  }
  const full=await projectPreview(f.root)
  assert.ok(full.sources.some(row=>row.label.startsWith('.claude/rules/')))
  for(const row of full.sources) {
    const scoped=await projectPreview(f.root,new Set([row.label.split(':')[0]]))
    assert.deepEqual(scoped.sources,[row])
  }
})
