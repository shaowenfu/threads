import assert from 'node:assert/strict'
import {test} from 'node:test'
import {researchCitations} from '../apps/web/src/research-citations.ts'

const file=value=>({contents:Buffer.from(value)})
const literal='const allowed = readGrant(id) || false'
const sample=new Map([['src/access.ts',file(literal+'\r\n\r\nreturn allowed\r\n')],
  ['设计 说明.md',file('🍊 库存数量按箱统计。\n核对申请编号。')]])
const check=(rows,files=sample)=>researchCitations(rows.join('\n'),files)

test('numbered, bulleted and plain citations check literal excerpts in report order without returning text',()=>{
  const result=check([
    'A claim about behavior is not itself evidence.',
    '1. `src/access.ts:3` | `return allowed`\r',
    '- 设计 说明.md:1 | 库存数量',
    '`src/access.ts`:1 | readGrant(id) || false',
    '`设计 说明.md:2 | 核对申请编号`',
    'src/access.ts:1 | const allowed',
  ])
  assert.deepEqual(result,{matched:[{path:'src/access.ts',line:3},{path:'设计 说明.md',line:1},
    {path:'src/access.ts',line:1},{path:'设计 说明.md',line:2}],mismatched:0,truncated:false})
})

test('a location alone, wrong line, approximate quote or weak fragment cannot count as a match',()=>{
  assert.deepEqual(check(['src/access.ts:1','some | prose']),{matched:[],mismatched:0,truncated:false})
  const text='abcdefgh 库存数量 1111111111 abcabcabcabc'
  const files=new Map([['example',file(text+'\nsecond target\nthird result')]])
  for(const quote of ['','abcdefg','库存数','1111111111','abcabcabcabc','ABCDEFGH','abcdefgh  库存数量','second target']) {
    const row='example:1 | '+quote
    assert.deepEqual(check([row,row],files),{matched:[],mismatched:1,truncated:false})
  }
  assert.equal(check(['example:1 | abcdefgh'],files).matched.length,1)
  const wrong=['0','-1','01','2.0','1e0','4','999999999','9007199254740993']
  assert.deepEqual(check(wrong.map(n=>'example:'+n+' | abcdefgh'),files),
    {matched:[],mismatched:wrong.length,truncated:false})
})

test('forged or ambiguous paths never become evidence, even if an unsafe key exists in the map',()=>{
  const paths=['/abs.ts','./relative','../escape','a/../b','a//b','C:/drive','a\\b','x\0y','bad\u202efile',
    '.git/config','fake\ud800','https://example.test/file','a'.repeat(321)]
  const files=new Map(paths.map(path=>[path,file(literal)]))
  const result=check([...paths,'missing.ts'].map(path=>path+':1 | '+literal),files)
  assert.deepEqual(result,{matched:[],mismatched:paths.length+1,truncated:false})
})

test('binary bytes, malformed UTF-8 and control characters invalidate the whole cited file',()=>{
  const files=new Map([['nul',file(literal+'\n\0')],['binary',file(literal+'\n\x1b[31m')],
    ['malformed',{contents:Buffer.concat([Buffer.from(literal+'\n'),Buffer.from([0xff])])}],
    ['valid',file(literal)]])
  const result=check([...files.keys()].map(path=>path+':1 | '+literal),files)
  assert.deepEqual(result,{matched:[{path:'valid',line:1}],mismatched:3,truncated:false})
})

test('bounded reports never validate a partial last quote or silently drop excess references',()=>{
  const row='src/access.ts:1 | '+literal
  const partial='\n'.repeat(64_000-row.length)+row+' invented suffix'
  assert.deepEqual(researchCitations(partial,sample),{matched:[],mismatched:0,truncated:true})
  const oversized=check([row+'x'.repeat(1200),'src/access.ts:3 | return allowed'])
  assert.deepEqual(oversized,{matched:[{path:'src/access.ts',line:3}],mismatched:0,truncated:true})
  const rows=Array.from({length:40},(_,i)=>'file:'+(i+1)+' | '+literal)
  const result=check(rows,new Map([['file',file((literal+'\n').repeat(40))]]))
  assert.equal(result.matched.length,32)
  assert.equal(result.truncated,true)
  assert.equal(result.mismatched,0)
})

test('per-file and total byte limits are explicit and unscanned files are not labelled mismatches',()=>{
  const bytes=Buffer.alloc(2*1024*1024,32)
  bytes.write(literal)
  const files=new Map([['oversized',{contents:Buffer.concat([bytes,Buffer.from('x')])}],
    ...['a','b','c','d','e'].map(path=>[path,{contents:bytes}])])
  const result=check([...files.keys()].map(path=>path+':1 | '+literal),files)
  assert.deepEqual(result,{matched:['a','b','c','d'].map(path=>({path,line:1})),mismatched:0,truncated:true})
})

test('an exact duplicate counts once, while a distinct quote at that location must match',()=>{
  const correct='src/access.ts:1 | '+literal
  const incorrect='src/access.ts:1 | const denied = rejectGrant(id)'
  const duplicates=Array(40).fill(correct)
  assert.deepEqual(check(duplicates),{matched:[{path:'src/access.ts',line:1}],mismatched:0,truncated:false})
  for(const rows of [[correct,incorrect,incorrect],[incorrect,correct,correct]]) {
    assert.deepEqual(check(rows),{matched:[{path:'src/access.ts',line:1}],mismatched:1,truncated:false})
  }
})

test('the reference limit counts distinct quotes even when all cite one file position',()=>{
  const quotes=Array.from({length:33},(_,index)=>'synthetic evidence number '+String(index).padStart(2,'0'))
  const files=new Map([['sample.js',file(quotes.join(' '))]])
  const rows=quotes.map(quote=>'sample.js:1 | '+quote)
  const first=rows.slice(0,32)
  assert.deepEqual(check([...first,rows[0]],files),{matched:[{path:'sample.js',line:1}],mismatched:0,truncated:false})
  assert.deepEqual(check(rows,files),{matched:[{path:'sample.js',line:1}],mismatched:0,truncated:true})
})
