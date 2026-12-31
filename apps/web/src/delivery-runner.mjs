// Read by delivery-sandbox.ts and passed as a constant Node entry point.
// The OS enforces isolation. The module linker defines the smaller test API.
import {readFileSync,writeFileSync} from 'node:fs'
import {posix} from 'node:path'
import {SourceTextModule,SyntheticModule,createContext,compileFunction} from 'node:vm'
import strict from 'node:assert/strict'

const {files,entry}=JSON.parse(readFileSync(0,'utf8'))
const context=createContext(Object.create(null),{codeGeneration:{strings:false,wasm:false}})
const cases=[]
let running=false
let checks=0
let invalid=false

// Expose only functions created inside the guest context. No process,
// import resolver, host exceptions, paths or test runner internals.
const bridge=(call)=>compileFunction('return (...args)=>call(...args)',['call'],{parsingContext:context})(call)
const test=bridge((name,fn,...extra)=>{
  if (running || typeof name!=='string' || !name.trim() || typeof fn!=='function' || extra.length || cases.length>=100) {
    invalid=true
    return
  }
  cases.push({name,fn})
})
const methods=['ok','equal','strictEqual','deepEqual','deepStrictEqual','notEqual','notStrictEqual']
const failure=compileFunction('return new Error("Assertion failed")',[],{parsingContext:context})()
function assertion(method) {
  const check=(...args)=>{
    if (!running) invalid=true
    checks++
    try { strict[method](...args) } catch (e) {
      if (!(e instanceof strict.AssertionError)) invalid=true
      return false
    }
    return true
  }
  return compileFunction('return (...args)=>{if(!check(...args)) throw failure}',[
    'check','failure'
  ],{parsingContext:context})(check,failure)
}
const assert=assertion('ok')
for (const key of methods) assert[key]=assertion(key)
Object.freeze(assert)
function builtins(values) {
  return new SyntheticModule(Object.keys(values),function() {
    for (const [key,value] of Object.entries(values)) this.setExport(key,value)
  },{context})
}
async function run() {
  const tests=builtins({default:test,test})
  const assertions=builtins({default:assert,...assert})
  const modules=new Map(files.map(({path,content})=>[path,new SourceTextModule(content,{context,identifier:path})]))
  const main=modules.get(entry)
  await main.link((specifier,parent)=>{
    if (parent===main && specifier==='node:test') return tests
    if (parent===main && specifier==='node:assert/strict') return assertions
    if (!/^\.\.?\//.test(specifier)) throw Error()
    const path=posix.join(posix.dirname(parent.identifier),specifier)
    if (path===entry || !modules.has(path)) throw Error()
    return modules.get(path)
  })
  if ([...modules.values()].some(module=>module.status!=='linked')) throw Error()
  await main.evaluate()
  if (invalid || !cases.length) throw Error()
  running=true
  const failures=[]
  for (const {name,fn} of cases) {
    checks=0
    try { await fn() } catch (error) {
      if (error!==failure) throw Error()
      failures.push(name)
    }
    if (!checks || invalid) throw Error()
  }
  return failures.length
    ? {status:'fail',detail:failures.length+'/'+cases.length+' 个用例断言失败。'+failures[0].slice(0,120)}
    : {status:'pass',detail:cases.length+' 个用例通过。'}
}
const result=await run().catch(()=>({status:'error',detail:'模块、用例或执行异常，请检查相对导入和断言。'}))
writeFileSync(1,JSON.stringify(result))
