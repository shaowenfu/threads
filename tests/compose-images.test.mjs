import assert from 'node:assert/strict'
import {test} from 'node:test'
import {allowedPictures, clipboardImages, createPictureDrafts, pictureLimitMessage, pictureLimits} from '../apps/web/src/compose-images.js'

const file=(type,size=10,name='pasted')=>({type,size,name})
const entry=(item,encoded)=>({file:item,encoded})
const png=file('image/png',1024,'one.png')
const jpeg=file('image/jpeg',2048,'two.jpg')

function drafts() {
  const live=new Map()
  let issued=0
  const store=createPictureDrafts({
    createUrl:item=>{const url='blob:'+(++issued);live.set(url,item);return url},
    revokeUrl:url=>{live.delete(url)},
  })
  return {store,live}
}

test('clipboard input reads event image files only and deduplicates the same bytes with different names',()=>{
  assert.deepEqual(clipboardImages({files:[png,file('text/plain'),jpeg,file('',5)]}),[png,jpeg])
  assert.deepEqual(clipboardImages(null),[])
  const {store,live}=drafts()
  assert.equal(store.add('draft:a',[entry(png,'A'),entry({...png,name:'copy'},'A')]),'')
  assert.equal(store.add('draft:a',[entry({...png,name:'other copy'},'A')]),'')
  assert.equal(store.count('draft:a'),1)
  assert.equal(store.count('draft:b'),0)
  assert.equal(live.size,1)
  assert.equal(store.list('draft:a')[0].file,png)
  assert.match(store.list('draft:a')[0].url,/^blob:/u)
})

test('count, media type and total size are limited, and a rejected paste adds nothing',()=>{
  const {store,live}=drafts()
  assert.equal(store.add('draft:a',[png,jpeg,png,jpeg].map((item,index)=>entry(item,String(index)))),'')
  assert.equal(store.add('draft:a',[entry(png,'4')]),pictureLimitMessage)
  assert.equal(store.add('draft:a',[entry(png,'1')]),'')
  assert.equal(store.count('draft:a'),4)
  assert.equal(live.size,4)
  assert.equal(allowedPictures([file('image/svg+xml')]),false)
  assert.equal(allowedPictures([file('image/png',0)]),false)
  assert.equal(allowedPictures([file('image/png',pictureLimits.bytes+1)]),false)
  assert.equal(allowedPictures([file('image/gif',pictureLimits.bytes-1),file('image/webp',1)]),true)
})

test('draft pictures move into only one message and restore with the same preview',()=>{
  const {store,live}=drafts()
  store.add('draft:one',[entry(png,'A')])
  store.add('draft:two',[entry(jpeg,'B')])
  assert.deepEqual(store.list('draft:one').map(entry=>entry.file),[png])
  assert.deepEqual(store.list('draft:two').map(entry=>entry.file),[jpeg])
  assert.equal(store.remove('draft:one',5),undefined)
  const [original]=store.list('draft:one')
  const taken=store.take('draft:one')
  assert.deepEqual(taken,[original])
  assert.equal(store.count('draft:one'),0)
  assert.equal(live.size,2)
  store.restore('draft:one',taken)
  assert.deepEqual(store.list('draft:one'),[original])
  assert.equal(live.get(original.url),png)
  store.drop('draft:one')
  assert.equal(store.count('draft:one'),0)
  assert.equal(live.size,1)
  store.add('draft:project:one',[entry(png,'A')])
  store.add('draft:project:two',[entry(jpeg,'B')])
  store.add('draft:other:one',[entry(png,'A')])
  store.dropPrefix('draft:project:')
  assert.equal(store.count('draft:project:one'),0)
  assert.equal(store.count('draft:project:two'),0)
  assert.equal(store.count('draft:other:one'),1)
  assert.equal(live.size,2)
})
