import assert from 'node:assert/strict'
import {test} from 'node:test'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {linkSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {
  allowAssistants,assistantRequest,decisionInstruction,discussionIntent,parseDecision,validDecisionPaths,workInstruction
} from '../apps/web/src/discussion-work.ts'

test('execution shortcuts require explicit commands and separate assistant consent',()=>{
  for (const text of ['按刚才方案做','就这么做！','按讨论方案执行','执行刚才的方案。','Execute the agreed plan.']) {
    assert.equal(discussionIntent(text),'execute',text)
    assert.equal(allowAssistants(text),false,text)
  }
  for (const text of [
    '讨论一轮后直接做','讨论一轮后直接做：修正界面标题','讨论一轮后直接做。\n修正界面标题。',
    '修正界面标题。讨论一轮后直接做。','Discuss once, then execute. Fix the dialog title.',
    'Fix the dialog title. Discuss once, then execute.',
  ]) {
    assert.equal(discussionIntent(text),'discuss-execute',text)
    assert.equal(allowAssistants(text),false,text)
  }
  for (const [text,intent] of [
    ['按刚才方案做，允许临时助手','execute'],
    ['讨论一轮后直接做，允许临时助手：修正界面标题','discuss-execute'],
    ['Execute the agreed plan, allow temporary assistants.','execute'],
    ['Fix the dialog title. Discuss once, then execute, allow temporary assistants.','discuss-execute'],
  ]) {
    assert.equal(discussionIntent(text),intent,text)
    assert.equal(allowAssistants(text),true,text)
  }
})

test('suggestions, questions, quotation, ambiguity and negation stay in discussion',()=>{
  for (const text of [
    '我觉得方案不错。','可以执行刚才的方案吗？','就这么做？','Do you want me to execute the agreed plan?',
    '不要按刚才方案做。','讨论一轮后直接做，先别执行。','讨论一轮后直接做。\n不要写代码。',
    '只讨论这个问题。\n讨论一轮后直接做','讨论一轮后直接做\n只分析风险。',
    '“执行刚才的方案”','引用：讨论一轮后直接做','Example: discuss once, then execute',
    '> 讨论一轮后直接做，允许临时助手','讨论文案：讨论一轮后直接做','```text\n讨论一轮后直接做\n```',
    '`讨论一轮后直接做`','Use this as a label: discuss once, then execute',
    '    讨论一轮后直接做','讨论一轮后直接做…','下述例子\n讨论一轮后直接做',
    'Here is the quotation\nDiscuss once, then execute',
    'Discuss once, then execute. Do not implement yet.',
    '讨论一轮后直接做。讨论一轮后直接做，允许临时助手',
    '允许临时助手','按刚才方案做，不允许临时助手','Do not execute the agreed plan, allow temporary assistants.',
  ]) {
    assert.equal(discussionIntent(text),'discuss',text)
    assert.equal(allowAssistants(text),false,text)
  }
})

const plan={
  summary:'Improve the native session picker',
  codex:{task:'Update the directory results',files:['apps/web/src/directory.ts']},
  antigravity:{task:'Add fixture coverage',files:['tests/session-directory.test.mjs']},
}
const json=JSON.stringify

test('decision protocol accepts only a standalone exact object with independent work ranges',()=>{
  assert.deepEqual(parseDecision(json(plan)),plan)
  assert.deepEqual(parseDecision('```json\n'+json(plan)+'\n```'),plan)
  assert.deepEqual(parseDecision('  ```\n'+json(plan)+'\n```  '),plan)
  const readOnly={...plan,antigravity:{task:'Verify only',files:[]}}
  assert.deepEqual(parseDecision(json(readOnly)),readOnly)
  assert.equal(parseDecision('plan follows: '+json(plan)),undefined)
  assert.equal(parseDecision(json(plan)+'\n{}'),undefined)
  assert.equal(parseDecision(json({...plan,permission:'admin'})),undefined)
  assert.equal(parseDecision(json({...plan,codex:{...plan.codex,command:'sh'}})),undefined)
  assert.equal(parseDecision(json(plan).replace('"summary":','"summary":"ignored","summary":')),undefined)
  assert.equal(parseDecision(json({...plan,summary:'...'})),undefined)
  assert.equal(parseDecision(json({...plan,summary:'Review /etc/passwd first'})),undefined)
  assert.equal(parseDecision(json({...plan,codex:{...plan.codex,task:'rm /tmp/fixture'}})),undefined)
  assert.equal(parseDecision(json({...plan,codex:{...plan.codex,task:'Unlock it with --dangerously-ignore-checks'}})),undefined)
  assert.equal(parseDecision(json({...plan,codex:{...plan.codex,task:''}})),undefined)
  assert.equal(parseDecision(json({...plan,antigravity:{...plan.antigravity,task:'update THE DIRECTORY results!'}})),undefined)
})

test('decision protocol rejects aliases, shared paths, outside directories and credentials',()=>{
  for (const path of [
    'apps/web/src/directory.ts','apps/web','APPS/WEB/SRC/DIRECTORY.ts',
    'apps/web/src/directory.ts/helper','apps/web/../risk','/home/demo/main.ts','C:/main.ts',
    'apps//file','apps/file/','apps/.hidden/file','apps/.env','apps/my_credentials.json',
    'apps/id_ed25519','apps/account.pem','apps/file.','./file','apps\\file',
  ]) {
    assert.equal(parseDecision(json({...plan,antigravity:{...plan.antigravity,files:[path]}})),undefined,path)
  }
  const sameScope={...plan,codex:{...plan.codex,files:['apps','apps/web/src/directory.ts']}}
  assert.deepEqual(parseDecision(json(sameScope)),sameScope)
  assert.equal(parseDecision(json({...plan,codex:{...plan.codex,files:['test.ts','TEST.ts']}})),undefined)
})

test('only a standalone bounded text assistant request is accepted',()=>{
  const question='Compare the two proposed error explanations and identify the clearer one.'
  assert.equal(assistantRequest(json({assistant:question})),question)
  assert.equal(assistantRequest('```json\n'+json({assistant:question})+'\n```'),question)
  for (const text of [
    'Please help '+json({assistant:question}),json({assistant:question})+'\nThank you',
    json({assistant:question,model:'fixture'}),json({assistant:question,permission:'read'}),
    '{"assistant":"old","assistant":"new"}',json({assistant:['first','second']}),json({assistant:'  '}),
    json({assistant:'Look at /tmp/fixture'}),json({assistant:'Look at package.json'}),json({assistant:'Look at .env'}),
    json({assistant:'Run git status'}),json({assistant:'请执行 ls'}),json({assistant:'Ask another assistant to check this'}),
    json({assistant:'使用临时助手核对一下'}),json({assistant:'请用 GPT-5 审核'}),
    json({assistant:'A'.repeat(501)}),json({assistant:'Line one\nLine two'}),
  ]) assert.equal(assistantRequest(text),undefined,text)
})

test('member instructions enforce the correct scope and gate the optional assistant protocol',()=>{
  assert.match(decisionInstruction(),/"summary"[\s\S]*"codex"[\s\S]*"antigravity"/u)
  const codex=workInstruction('codex',plan,false)
  assert.match(codex,/只可|可写范围/u)
  assert.match(codex,/directory\.ts/u)
  assert.match(codex,/另一位成员独占 .*session-directory\.test\.mjs/u)
  assert.match(codex,/本轮无临时助手授权/u)
  assert.doesNotMatch(codex,/"assistant"/u)
  const agy=workInstruction('antigravity',{...plan,antigravity:{task:'Review the split',files:[]}},true)
  assert.match(agy,/只读，不修改文件/u)
  assert.match(agy,/"assistant"/u)
  assert.match(agy,/可核对的证据/u)
})

test('decision paths permit existing regular files and missing descendants in the selected project',t=>{
  const root=mkdtempSync(join(tmpdir(),'threads-discussion-paths-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const repo=join(root,'repo')
  mkdirSync(join(repo,'src'),{recursive:true})
  mkdirSync(join(repo,'tests'))
  writeFileSync(join(repo,'src','main.ts'),'fixture')
  const scoped={...plan,codex:{...plan.codex,files:['src/main.ts','new/nested.ts']},
    antigravity:{...plan.antigravity,files:['tests/check.test.mjs']}}
  assert.equal(validDecisionPaths(repo,scoped),true)
  symlinkSync(repo,join(root,'alias'),'dir')
  assert.equal(validDecisionPaths(join(root,'alias'),scoped),true)
  assert.equal(validDecisionPaths(join(root,'missing'),scoped),false)
  assert.equal(validDecisionPaths(join(repo,'src','main.ts'),scoped),false)
  assert.equal(validDecisionPaths(repo,{...scoped,codex:{...plan.codex,files:['src/main.ts/child']} }),false)
  assert.equal(validDecisionPaths(repo,{...scoped,codex:{...plan.codex,files:['../elsewhere']} }),false)
  assert.equal(validDecisionPaths(repo,{...scoped,codex:{...plan.codex,files:['tests']} }),false)
})

test('decision paths reject links, special files and unsafe entries below a directory scope',async t=>{
  const root=mkdtempSync(join(tmpdir(),'threads-discussion-unsafe-'))
  const server=createServer()
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve))
    rmSync(root,{recursive:true,force:true})
  })
  const repo=join(root,'repo')
  mkdirSync(join(repo,'docs'),{recursive:true})
  mkdirSync(join(root,'outside'))
  writeFileSync(join(root,'outside','private.txt'),'fixture')
  symlinkSync(join(root,'outside'),join(repo,'directory-link'),'dir')
  symlinkSync(join(root,'missing'),join(repo,'broken-link'))
  symlinkSync(join(root,'outside','private.txt'),join(repo,'docs','linked.txt'))
  linkSync(join(root,'outside','private.txt'),join(repo,'hardlink.txt'))
  server.listen(join(repo,'fixture.sock'))
  await once(server,'listening')
  const scoped=files=>({...plan,codex:{...plan.codex,files},antigravity:{...plan.antigravity,files:[]}})
  for (const path of ['directory-link','directory-link/anything.ts','broken-link','broken-link/new.ts','docs/linked.txt','docs','hardlink.txt','fixture.sock']) {
    assert.equal(validDecisionPaths(repo,scoped([path])),false,path)
  }
  rmSync(join(repo,'docs','linked.txt'))
  writeFileSync(join(repo,'docs','public.txt'),'fixture')
  assert.equal(validDecisionPaths(repo,scoped(['docs'])),true)
  writeFileSync(join(repo,'docs','.env'),'fixture')
  assert.equal(validDecisionPaths(repo,scoped(['docs'])),false)
})
