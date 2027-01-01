import assert from 'node:assert/strict'
import {test} from 'node:test'
import {researchLookup} from '../apps/web/src/research-lookup.ts'

const files=rows=>new Map(rows.map(([path,text])=>[path,{contents:Buffer.from(text)}]))
const sample=files([
  ['说明.md','看这里 [a.*] 🍊\n第二行\n'],
  ['src/t.ts','\uFEFF[a.*] text\r\n\r\naaaa\r\n[a.*] 2'],
  ['empty','']
])

test('directory, single-file reads and literal searches share sorted paths and original line numbers',()=>{
  const lookup=researchLookup(sample)
  assert.deepEqual(lookup({}),{paths:['empty','src/t.ts','说明.md'],skipped:0,truncated:false})
  assert.deepEqual(lookup({offset:1}).paths,['src/t.ts','说明.md'])
  assert.deepEqual(lookup({path:'empty'}).lines,[])
  const path='src/t.ts'
  const lines=[{path,line:1,text:'[a.*] text'},{path,line:2,text:''},{path,line:3,text:'aaaa'},{path,line:4,text:'[a.*] 2'}]
  assert.deepEqual(lookup({path}),{lines,skipped:0,truncated:false})
  assert.deepEqual(lookup({path,contains:'[a.*]',offset:1}).lines,[lines[3]])
  assert.deepEqual(lookup({contains:'[a.*]',offset:1}).lines,[lines[3],{path:'说明.md',line:1,text:'看这里 [a.*] 🍊'}])
  assert.deepEqual(lookup({contains:'[A.*]'}).lines,[])
  assert.deepEqual(lookup({contains:'🍊'}).lines,[{path:'说明.md',line:1,text:'看这里 [a.*] 🍊'}])
  assert.deepEqual(lookup({path,offset:99}).lines,[])
})

test('unsafe map keys and malformed requests cannot access content, enumerate unsafe paths or run getters',()=>{
  const unsafe=['','/absolute','~/user','C:/drive','src\\a','src/a:1','../src','./x','a/../x','a//x','x/','a/.b',
    '.git/config','a\0b','x\u202ey','a\ud800','a\nfoo','x/ aux','NUL.txt','a/*','file://x','a'.repeat(321)]
  const lookup=researchLookup(files(unsafe.map(path=>[path,'forbidden'])))
  assert.deepEqual(lookup({}),{paths:[],skipped:unsafe.length,truncated:true})
  assert.deepEqual(lookup({contains:'forbidden'}).lines,[])
  assert.deepEqual(lookup({path:'missing'}),{error:'unavailable'})
  const bad=[undefined,null,1,'text',[],{extra:true},{path:2},{path:undefined},{contains:null},
    {contains:''},{contains:'a\nb'},{contains:'\ud800'},{contains:'x'.repeat(161)},{contains:['x']},
    {offset:-1},{offset:0.5},{offset:Infinity},{offset:Number.MAX_SAFE_INTEGER+1},{offset:'0'},
    {get path(){assert.fail()}},{[Symbol()]:1},Object.create({path:'a'}),JSON.parse('{"__proto__":{}}'),
    new Proxy({},{ownKeys(){assert.fail()}}),...unsafe.map(path=>({path}))]
  for(const args of bad) assert.deepEqual(lookup(args),{error:'invalid_arguments'})
})

test('binary, malformed and oversized files are skipped entirely and the snapshot owns its bytes',()=>{
  const original=Buffer.from('other blob|pinned line|other blob')
  const source=files([['binary','visible\n\0'],['malformed',[97,255]],['control','visible\n\x1b'],
    ['carriage','visible\rhidden'],['big',Buffer.alloc(2*1024*1024+1,65)]])
  source.set('safe',{contents:original.subarray(11,22)})
  const lookup=researchLookup(source)
  original.fill(0)
  source.clear()
  assert.deepEqual(lookup({}),{paths:['safe'],skipped:5,truncated:true})
  assert.deepEqual(lookup({path:'safe'}).lines,[{path:'safe',line:1,text:'pinned line'}])
  assert.deepEqual(lookup({contains:'visible'}).lines,[])
  assert.deepEqual(lookup({path:'binary'}),{error:'unavailable'})
  assert.deepEqual(lookup({path:'big'}),{error:'unavailable'})
})

test('only the first 8 MiB in sorted path order are retained, even for small views of a larger buffer',()=>{
  const bytes=Buffer.alloc(10*1024*1024,97)
  const lookup=researchLookup(new Map(['e','c','b','a','d'].map(path=>[path,{contents:bytes.subarray(0,2*1024*1024)}])))
  assert.deepEqual(lookup({}),{paths:['a','b','c','d'],skipped:1,truncated:true})
  assert.deepEqual(lookup({path:'e'}),{error:'unavailable'})
  assert.deepEqual(lookup({contains:'miss'}),{lines:[],skipped:1,truncated:true})
  const empty={contents:Buffer.alloc(0)}
  const tooMany=new Map(Array.from({length:20_001},(_,i)=>[String(i),empty]))
  assert.deepEqual(researchLookup(tooMany)({}),{paths:[],skipped:tooMany.size,truncated:true})
})

test('every page fits in 4000 JSON characters and offset advances by returned matches, without gaps',()=>{
  const paths=Array.from({length:250},(_,i)=>'docs/'+String(i).padStart(3,'0')+'-'.repeat(28)+'.md')
  const lookup=researchLookup(files(paths.map(path=>[path,'skip\n\t'+'literal\t'.repeat(8)])))
  for(const [query,key] of [[{},'paths'],[{contains:'literal'},'lines']]) {
    const seen=[]
    let offset=0
    do {
      const page=lookup({...query,offset})
      assert.ok(JSON.stringify(page).length<=4000)
      assert.ok(page[key].length)
      seen.push(...page[key].map(item=>item.path??item))
      offset=page.nextOffset
      assert.equal(page.truncated,offset!==undefined)
      if(offset!==undefined) assert.equal(offset,seen.length)
    } while(offset!==undefined)
    assert.deepEqual(seen,paths)
  }
})

test('long lines preserve Unicode boundaries and the matching literal, even at the end of a line',()=>{
  const path='a'.repeat(320),needle='收件'
  const text='a'.repeat(1199)+'🥑'+'\t'.repeat(8000)+'🍊'+needle
  const lookup=researchLookup(files([[path,text+'\n'+needle]]))
  const first=lookup({path})
  assert.ok(first.lines[0].clipped)
  assert.equal(first.lines[0].text,'a'.repeat(1199))
  assert.ok(JSON.stringify(first).length<=4000)
  const hit=lookup({contains:needle})
  assert.equal(hit.lines[0].clipped,true)
  assert.equal(hit.lines[0].text.isWellFormed(),true)
  assert.ok(hit.lines[0].text.endsWith('🍊'+needle))
  assert.equal(hit.truncated,true)
  assert.ok(JSON.stringify(hit).length<=4000)
  assert.deepEqual(lookup({contains:needle,offset:1}),{lines:[{path,line:2,text:needle}],truncated:false,skipped:0})
})
