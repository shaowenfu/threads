import assert from 'node:assert/strict'
import {test} from 'node:test'
import {bluePng,pngData} from '../tests/fixtures/pasted-images.mjs'
import {fixture} from './lead-input-fixture.mjs'

async function paste(area,pictures) {
  await area.evaluate((input,images)=>{
    const clipboardData=new DataTransfer()
    for (const [name,base64] of images) {
      const bytes=Uint8Array.from(atob(base64),char=>char.charCodeAt(0))
      clipboardData.items.add(new File([bytes],name,{type:'image/png'}))
    }
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
  },pictures)
}

async function vision(f) {
  const lead=f.state.projects[0].lead
  lead.profileId='image-account'
  lead.imageInput=true
  await f.refresh()
  await f.page.locator('#write textarea[placeholder*="可粘贴图片"]').waitFor()
  return lead
}

test('the main composer deduplicates, previews, removes, and sends a screenshot without text',async t=>{
  const f=await fixture(t)
  await vision(f)
  const preview=f.page.locator('#write .draft-images')
  await paste(f.primary(),[['a.png',pngData],['copy.png',pngData],['b.png',bluePng]])
  const second=preview.getByRole('button',{name:'移除图片 2'})
  await second.waitFor()
  assert.equal(await preview.locator('img').count(),2)
  await f.page.waitForFunction(()=>[...document.querySelectorAll('#write .draft-images img')].every(image=>image.naturalWidth>0))
  await second.click()
  assert.equal(await preview.locator('img').count(),1)
  assert.equal(await f.primary().inputValue(),'')
  await f.primary().press('Enter')
  await f.count(1)
  assert.equal(f.calls[0].path,'/api/lead/images')
  assert.deepEqual(f.calls[0].action.pictures,[pngData])
  assert.equal(f.calls[0].action.text,'')
  f.calls[0].reply(200)
  await preview.locator('img').first().waitFor({state:'detached'})
})

test('a rejected send restores the original picture and keeps a newer picture as a separate draft',async t=>{
  const f=await fixture(t)
  await vision(f)
  const area=f.primary()
  const preview=f.page.locator('#write .draft-images img')
  await paste(area,[['first.png',pngData]])
  await preview.waitFor()
  await f.send(area,'第一张')
  await f.count(1)
  await paste(area,[['next.png',bluePng]])
  await preview.waitFor()
  await area.fill('第二张')
  f.calls[0].reply(409)
  await f.note(area).getByRole('button',{name:'取回草稿',exact:true}).click()
  assert.equal(await area.inputValue(),'第一张')
  assert.equal(await preview.count(),1)
  await area.press('Enter')
  await f.count(2)
  assert.deepEqual(f.calls[1].action.pictures,[pngData])
  assert.notEqual(f.calls[1].action.requestId,f.calls[0].action.requestId)
  f.calls[1].reply(200)
  await f.note(area).getByRole('button',{name:'取回草稿',exact:true}).click()
  assert.equal(await area.inputValue(),'第二张')
  await area.press('Enter')
  await f.count(3)
  assert.deepEqual(f.calls[2].action.pictures,[bluePng])
  f.calls[2].reply(200)
})

test('an uncertain send can be recovered and resent with its original request ID',async t=>{
  const f=await fixture(t)
  await vision(f)
  await paste(f.primary(),[['a.png',pngData]])
  await f.page.locator('#write .draft-images img').waitFor()
  await f.send(f.primary(),'断线的图文')
  await f.count(1)
  f.calls[0].reply('network')
  await f.note(f.primary()).getByRole('button',{name:'取回待核对原文'}).click()
  await f.primary().press('Enter')
  await f.count(2)
  assert.deepEqual(f.calls[1].action,f.calls[0].action)
  f.calls[1].reply(200)
})

test('the same project keeps image drafts under their original model and account',async t=>{
  const f=await fixture(t)
  const lead=await vision(f)
  const area=f.primary()
  const images=f.page.locator('#write .draft-images img')
  const original=lead.model
  await paste(area,[['a.png',pngData]])
  await images.waitFor()
  lead.model='fixture/other'
  lead.version++
  await f.refresh()
  await images.waitFor({state:'detached'})
  await f.page.getByText(/图文草稿请切回原模型取回/u).waitFor()
  await f.send(area,'另一个模型只发文本')
  await f.count(1)
  assert.equal(f.calls[0].path,'/api/lead')
  assert.equal(f.calls[0].action.pictures,undefined)
  f.calls[0].reply(200)
  lead.model=original
  lead.version++
  await f.refresh()
  await f.note(area).getByRole('button',{name:'取回草稿',exact:true}).click()
  await images.waitFor()
  lead.conversation='account-changed'
  lead.profileId='other-image-account'
  lead.version++
  await f.refresh()
  await images.waitFor({state:'detached'})
  assert.equal(await f.note(area).getByRole('button',{name:'核对原会话草稿'}).count(),0)
  await f.send(area,'新账号只发文本')
  await f.count(2)
  assert.equal(f.calls[1].path,'/api/lead')
  assert.equal(f.calls[1].action.pictures,undefined)
  f.calls[1].reply(200)
})

test('switching projects and refusing a paste on an unsupported channel leaves its draft intact',async t=>{
  const f=await fixture(t)
  await vision(f)
  const image=f.page.locator('#write .draft-images img')
  await paste(f.primary(),[['a.png',pngData]])
  await image.waitFor()
  await f.page.getByRole('button',{name:'第二个项目',exact:true}).click()
  await image.waitFor({state:'detached'})
  await f.primary().fill('先写文字')
  await paste(f.primary(),[['unsupported.png',bluePng]])
  await f.page.getByText(/未确认支持图片输入/u).waitFor()
  assert.equal(await f.primary().inputValue(),'先写文字')
  assert.equal(f.calls.length,0)
  await f.page.getByRole('button',{name:'第一个项目',exact:true}).click()
  await image.waitFor()
  await f.openMember()
  await f.child().fill('CLI 草稿')
  await paste(f.child(),[['unsupported.png',bluePng]])
  await f.page.getByText(/此成员仅接收文字/u).waitFor()
  assert.equal(await f.child().inputValue(),'CLI 草稿')
  assert.equal(await f.page.locator('#workers .draft-images img').count(),0)
})
