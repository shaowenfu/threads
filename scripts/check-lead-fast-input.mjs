import assert from 'node:assert/strict'
import {test} from 'node:test'
import {fixture} from './lead-input-fixture.mjs'

for (const cli of [false,true]) {
  test((cli?'CLI member':'self-hosted lead')+' accepts a second Enter during a delayed receipt and refresh',async t=>{
    const f=await fixture(t)
    if (cli) await f.openMember()
    const area=cli?f.child():f.primary()
    if (cli) {
      await area.fill('同文可重新发送。')
      await f.page.locator('#workers .composer .send').click()
      assert.equal(await area.evaluate(input=>document.activeElement===input),true)
    } else await f.send(area,'同文可重新发送。')
    await f.count(1)
    assert.equal(await area.inputValue(),'')
    await area.press('Enter')
    await area.press('Enter')
    assert.equal(f.calls.length,1)
    await f.send(area,'同文可重新发送。')
    await f.note(area).getByText(/1 条本机待发/u).waitFor()
    assert.equal(await area.inputValue(),'')
    await area.fill('还没有提交的下一条草稿。')
    const unblock=f.holdRefresh()
    f.calls[0].reply(200)
    await f.count(2)
    assert.equal(f.calls[0].action.text,f.calls[1].action.text)
    assert.notEqual(f.calls[0].action.requestId,f.calls[1].action.requestId)
    assert.ok(f.calls.every(({path,action})=>path===(cli?'/api/action':'/api/lead') &&
      action.type===(cli?'sendMemberChat':'send') && action.projectId==='first' &&
      (cli?action.threadId==='worker-first' && action.sessionId==='session-first':action.version===1)))
    f.calls[1].reply(200)
    await f.note(area).waitFor({state:'hidden'})
    unblock()
    assert.equal(await area.inputValue(),'还没有提交的下一条草稿。')
  })
}

for (const outcome of [409,'network']) {
  test('a failed first send keeps separate drafts without resending: '+outcome,async t=>{
    const f=await fixture(t)
    const area=f.primary()
    await f.send(area,'第一条。')
    await f.count(1)
    await f.send(area,'第二条。')
    await area.fill('仍在编辑的第三条。')
    f.calls[0].reply(outcome)
    const note=f.note(area)
    await note.getByText(outcome==='network'?/1 条发送结果待核对/u:/2 条草稿待取回/u).waitFor()
    assert.equal(await area.inputValue(),'仍在编辑的第三条。')
    await note.getByRole('button',{name:outcome==='network'?'取回待核对原文':'取回草稿'}).click()
    assert.equal(await area.inputValue(),'第一条。')
    await note.getByRole('button',{name:'取回草稿'}).click()
    assert.equal(await area.inputValue(),'第二条。')
    await note.getByRole('button',{name:'取回草稿'}).click()
    assert.equal(await area.inputValue(),'仍在编辑的第三条。')
    assert.equal(f.calls.length,1)
  })
}

test('reloading retains queued text and a pending receipt for manual recovery',async t=>{
  const f=await fixture(t)
  await f.send(f.primary(),'等待回执的第一条。')
  await f.count(1)
  await f.send(f.primary(),'尚未发送的第二条。')
  await f.primary().fill('刚开始写的第三条。')
  await f.page.reload()
  const note=f.note(f.primary())
  await note.getByText(/1 条发送结果待核对 · 1 条草稿待取回/u).waitFor()
  assert.equal(await f.primary().inputValue(),'刚开始写的第三条。')
  assert.equal(f.calls.length,1)
  await note.getByRole('button',{name:'取回待核对原文'}).click()
  assert.equal(await f.primary().inputValue(),'等待回执的第一条。')
  await note.getByRole('button',{name:'取回草稿'}).click()
  assert.equal(await f.primary().inputValue(),'尚未发送的第二条。')
  assert.equal(f.calls.length,1)
})

test('a connected Desktop child still pastes and sends images through its existing route',async t=>{
  const f=await fixture(t)
  await f.page.locator('#workers .thread-row[data-id="desktop-first"]').click()
  const area=f.child()
  const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFz0AAAAASUVORK5CYII='
  await area.evaluate((input,base64)=>{
    const data=new DataTransfer()
    const bytes=Uint8Array.from(atob(base64),char=>char.charCodeAt(0))
    data.items.add(new File([bytes],'fixture.png',{type:'image/png'}))
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))
  },image)
  const picture=f.page.locator('#workers .draft-images img')
  await picture.waitFor()
  await f.send(area,'附图文字。')
  await f.count(1)
  assert.equal(f.calls[0].path,'/api/action/images')
  assert.deepEqual(f.calls[0].action.pictures,[image])
  assert.equal(f.calls[0].action.sessionId,'desktop-session')
  assert.equal(f.calls[0].action.text,'附图文字。')
  assert.equal(await area.inputValue(),'附图文字。')
  f.calls[0].reply(200)
  await picture.waitFor({state:'detached'})
  assert.equal(await area.inputValue(),'')
})

test('changing projects does not redirect submitted text to the other project',async t=>{
  const f=await fixture(t)
  await f.send(f.primary(),'甲的第一条。')
  await f.count(1)
  await f.send(f.primary(),'甲的第二条。')
  await f.page.getByRole('button',{name:'第二个项目',exact:true}).click()
  await f.send(f.primary(),'乙自己的消息。')
  await f.count(2)
  assert.equal(f.calls[1].action.projectId,'second')
  f.calls[1].reply(200)
  f.calls[0].reply(200)
  await f.count(3)
  assert.deepEqual(f.calls.map(({action})=>[action.projectId,action.text]),[
    ['first','甲的第一条。'],['second','乙自己的消息。'],['first','甲的第二条。'],
  ])
})

for (const cli of [false,true]) {
  test('a binding or version change stops pending sends and preserves unsubmitted text: '+(cli?'CLI':'lead'),async t=>{
    const f=await fixture(t)
    if(cli) await f.openMember()
    const area=cli?f.child():f.primary()
    await f.send(area,'绑定变更前已发出的第一条。')
    await f.count(1)
    await f.send(area,'绑定变更前等待送达的第二条。')
    await area.fill('绑定变更前未提交的第三条。')
    const project=f.state.projects[0]
    if(cli) project.threads[0].sessionId='replacement-session'
    else project.lead.version++
    await f.refresh()
    await f.note(area).getByText(/1 条草稿待取回/u).waitFor()
    assert.equal(await area.inputValue(),'')
    f.calls[0].reply(200)
    await f.note(area).getByText(/2 条草稿待取回/u).waitFor()
    assert.equal(f.calls.length,1)
    const recovered=[]
    for(let i=0;i<2;i++) {
      await area.fill('')
      await f.note(area).getByRole('button',{name:'取回草稿'}).click()
      recovered.push(await area.inputValue())
    }
    assert.deepEqual(recovered.sort(),['绑定变更前等待送达的第二条。','绑定变更前未提交的第三条。'].sort())
    await f.send(area,'明确提交到新绑定。')
    await f.count(2)
    assert.equal(cli?f.calls[1].action.sessionId:f.calls[1].action.version,cli?'replacement-session':2)
  })
}

test('a fast chain of corrections follows only the prior receipt, even before a refresh',async t=>{
  const f=await fixture(t)
  const area=f.primary()
  const release=f.holdRefresh()
  await f.send(area,'/in-your-own-words 我想先澄清需求。')
  await f.count(1)
  await f.send(area,'补充一，只做研究。')
  await f.send(area,'补充二，先不改代码。')
  await f.note(area).getByText(/2 条本机待发/u).waitFor()
  for(let i=0;i<3;i++) {
    await f.count(i+1)
    assert.equal(f.calls[i].action.clarification,'in-your-own-words')
    assert.equal(f.calls[i].action.clarifyFrom,i?'accepted-'+f.calls[i-1].action.requestId:undefined)
    f.calls[i].reply(200)
  }
  await f.note(area).waitFor({state:'hidden'})
  await f.send(area,'/reframe 我需要哪些术语？')
  await f.count(4)
  assert.equal(f.calls[3].action.clarification,'reframe')
  assert.equal(f.calls[3].action.clarifyFrom,'accepted-'+f.calls[2].action.requestId)
  release()
})

test('unsent and unknown drafts retain discussion-only mode after a binding change and reload',async t=>{
  const f=await fixture(t)
  const area=f.primary(),mode=f.page.locator('.draft-intent')
  await mode.selectOption('in-your-own-words')
  await f.send(area,'取回后请复述，不能执行。')
  await f.count(1)
  await mode.selectOption('reframe')
  await area.fill('列出可能的概念。')
  f.state.projects[0].lead.version++
  await f.refresh()
  const note=f.note(area)
  await note.getByText(/1 条草稿待取回/u).waitFor()
  f.calls[0].reply('network')
  await note.getByText(/待核对/u).first().waitFor()
  await f.page.reload()
  await mode.selectOption('')
  await note.getByRole('button',{name:'取回待核对原文'}).click()
  assert.equal(await mode.inputValue(),'in-your-own-words')
  assert.equal(await area.inputValue(),'取回后请复述，不能执行。')
  await area.fill('')
  await note.getByRole('button',{name:'取回草稿'}).click()
  assert.equal(await mode.inputValue(),'reframe')
  assert.equal(f.calls.length,1)
  await area.press('Enter')
  await f.count(2)
  assert.equal(f.calls[1].action.clarification,'reframe')
  assert.equal(f.calls[1].action.version,2)
})

test('a different tab cannot silently redirect corrections to a new discussion',async t=>{
  const f=await fixture(t)
  const area=f.primary()
  const coordination=f.state.projects[0].coordination
  coordination.clarification={id:'one',kind:'in-your-own-words',draft:'原来的描述',version:1,status:'completed'}
  await f.refresh()
  await f.page.locator('.draft-view').waitFor()
  await area.fill('补充的内容。')
  coordination.clarification={...coordination.clarification,id:'two',draft:'另一份描述'}
  await f.refresh()
  await f.page.getByText(/讨论稿已变化/u).first().waitFor()
  await area.press('Enter')
  await f.page.getByText('另一份描述').waitFor()
  assert.equal(f.calls.length,0)
  await f.page.getByRole('button',{name:'作为补充'}).click()
  assert.equal(f.calls.length,0)
  await area.press('Enter')
  await f.count(1)
  assert.equal(f.calls[0].action.clarification,'in-your-own-words')
  assert.equal(f.calls[0].action.clarifyFrom,'two')
})

test('changing account does not expose another conversation’s unsent discussion or receipt',async t=>{
  const f=await fixture(t)
  const lead=f.state.projects[0].lead,prior=lead.conversation
  const area=f.primary(),note=f.note(area),mode=f.page.locator('.draft-intent')
  await mode.selectOption('reframe')
  await f.send(area,'此前的术语题。')
  await f.count(1)
  f.calls[0].reply('network')
  await note.getByText(/发送结果待核对/u).waitFor()
  await area.fill('私人补充。')
  lead.conversation='other-account'
  await f.refresh()
  await f.page.locator('#write [data-lead="other-account"]').waitFor()
  for(const reload of [false,true]) {
    if(reload) await f.page.reload()
    assert.equal(await area.inputValue(),'')
    assert.equal(await mode.inputValue(),'')
    assert.equal(await note.isHidden(),true)
  }
  lead.conversation=prior
  await f.refresh()
  await note.getByText(/发送结果待核对/u).waitFor()
  assert.equal(await area.inputValue(),'私人补充。')
  assert.equal(await mode.inputValue(),'reframe')
  assert.equal(f.calls.length,1)
})

test('returning to an account with a new conversation preserves old drafts for read-only review',async t=>{
  const f=await fixture(t)
  const {page}=f
  const lead=f.state.projects[0].lead
  const area=f.primary(),mode=page.locator('.draft-intent')
  const inspect=f.note(area).getByRole('button',{name:'核对原会话草稿',exact:true})
  const dialog=page.locator('#modal')
  const unknown='A 原会话发送结果未知的复述。'
  const draft='A 原会话尚未发送的术语草稿。<b>原文</b>'

  async function switchAccount(profileId,conversation) {
    Object.assign(lead,{profileId,conversation,version:lead.version+1})
    await f.refresh()
    await page.locator('#write [data-lead="'+conversation+'"]').waitFor()
  }
  async function checkEmpty() {
    assert.equal(await area.inputValue(),'')
    assert.equal(await mode.inputValue(),'')
    assert.equal(f.calls.length,1)
  }
  async function openOriginals() {
    await inspect.click()
    for(const text of [unknown,draft,'发送结果待核对 · 复述确认','未发送 · 找术语']) {
      await dialog.getByText(text,{exact:true}).waitFor()
    }
    assert.equal(await dialog.locator('input:not([readonly]),textarea:not([readonly]),[contenteditable=true],button[type=submit]').count(),0)
  }

  lead.profileId='profile-a'
  await page.reload()
  await mode.selectOption('in-your-own-words')
  await f.send(area,unknown)
  await f.count(1)
  assert.equal(f.calls[0].action.clarification,'in-your-own-words')
  f.calls[0].reply('network')
  await f.note(area).getByText(/发送结果待核对/u).waitFor()
  await mode.selectOption('reframe')
  await area.fill(draft)

  await switchAccount('profile-b','lead-first-b')
  await page.reload()
  await checkEmpty()
  assert.equal(await inspect.isVisible(),false)
  for(const text of [unknown,draft]) assert.equal(await page.getByText(text,{exact:true}).isVisible(),false)

  lead.provider='codex-subscription'
  await switchAccount('profile-a','different-provider')
  assert.equal(await inspect.isVisible(),false)
  lead.provider='openrouter'
  await switchAccount('profile-a','lead-first-a-new')
  await checkEmpty()
  await openOriginals()
  await checkEmpty()
  await dialog.getByRole('button',{name:'关闭',exact:true}).click()
  await f.send(area,'新会话的普通消息。')
  await f.count(2)
  assert.equal(f.calls[1].action.text,'新会话的普通消息。')
  assert.equal(f.calls[1].action.clarification,undefined)
  f.calls[1].reply(200)
  await page.reload()
  await openOriginals()
  await switchAccount('profile-b','lead-first-b-new')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await dialog.getByText(draft,{exact:true}).count(),0)
  assert.equal(await area.inputValue(),'')
  assert.equal(await inspect.isVisible(),false)
  assert.equal(f.calls.length,2)
})

test('a pre-upgrade outbox with no original recipient can be viewed but never posted',async t=>{
  const f=await fixture(t)
  await f.page.evaluate(()=>sessionStorage.setItem('draft:first:outbox:lead',JSON.stringify({
    items:[{text:'这是升级前的待核对内容。',status:'sending'}],
  })))
  await f.page.reload()
  await f.note(f.primary()).getByRole('button',{name:'核对旧版草稿'}).click()
  await f.page.getByText('这是升级前的待核对内容。').waitFor()
  await f.page.getByRole('button',{name:'已核对，移出待取回'}).click()
  await f.note(f.primary()).waitFor({state:'hidden'})
  assert.equal(await f.primary().inputValue(),'')
  assert.equal(f.calls.length,0)
})
