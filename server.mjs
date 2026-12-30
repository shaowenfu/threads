import {createServer} from 'node:http'
import {readFileSync,writeFileSync,renameSync,existsSync,mkdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {homedir} from 'node:os'
import {createEngine} from './engine.mjs'
import {engines,run} from './adapters.mjs'
const dir=resolve(process.env.THREADS_HOME||join(homedir(),'.threads-local'))
mkdirSync(dir,{recursive:true,mode:0o700})
const file=join(dir,'project.json')
const state=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{title:'我的项目',memory:'',version:0,worker:'demo',threads:[]}
const html=readFileSync(new URL('index.html',import.meta.url))
const loopback='127.0.0.1'
const hosts=new Set()
let revision=Date.now()
function save(){
  writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600})
  renameSync(file+'.tmp',file)
  revision++
}
let app
const server=createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('Content-Type','application/json; charset=utf-8')
  try{
    const host=req.headers.host
    if(!hosts.has(host)||req.headers['sec-fetch-site']==='cross-site')throw Error('仅限本机')
    if(req.method==='GET'&&req.url==='/'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      return res.end(html)
    }
    if(req.method==='GET'&&req.url==='/state'){
      if(req.headers['if-none-match']===String(revision)){res.writeHead(304);return res.end()}
      res.setHeader('ETag',String(revision))
      return res.end(JSON.stringify({state,engines,model:process.env.CHAT_MODEL}))
    }
    if(req.method!=='POST'||req.url!=='/act'||req.headers.origin!=='http://'+host||req.headers['content-type']!=='application/json')throw Error('请求被拒绝')
    let body=''
    req.setEncoding('utf8')
    for await(const chunk of req){body+=chunk;if(body.length>50000)throw Error('请求太长')}
    const data=JSON.parse(body)
    const id=app.act(data)
    if(data.op==='preview')return res.end(JSON.stringify({id:data.id??0,preview:id}))
    res.end(JSON.stringify({id,receipt:app.receipt(data.requestId)}))
  }catch(e){res.writeHead(400);res.end(JSON.stringify({error:e.message}))}
})
server.on('error',e=>{console.error('启动失败',e.message);process.exitCode=1})
server.listen(Number(process.env.PORT||4317),loopback,()=>{
  const {port}=server.address()
  const suffix=port===80?'':':'+port
  hosts.add(loopback+suffix)
  hosts.add('localhost'+suffix)
  app=createEngine(state,save,run,engines)
  console.log('打开 http://'+loopback+suffix+'  ·  本地数据 '+file)
})
