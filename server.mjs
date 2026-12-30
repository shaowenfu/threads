import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {homedir} from 'node:os'
import {openProjects} from './projects.mjs'
import {engines,run} from './adapters.mjs'
const dir=resolve(process.env.THREADS_HOME||join(homedir(),'.threads-local'))
const html=readFileSync(new URL('index.html',import.meta.url))
const loopback='127.0.0.1'
const hosts=new Set()
let projects
const server=createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('Content-Type','application/json; charset=utf-8')
  try{
    const host=req.headers.host
    if(!hosts.has(host)||req.headers['sec-fetch-site']==='cross-site')throw Error('仅限本机')
    const {pathname,searchParams}=new URL(req.url,'http://'+host)
    if(req.method==='GET'&&pathname==='/'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      return res.end(html)
    }
    const project=searchParams.get('project')??'default'
    const app=projects.get(project)
    if(req.method==='GET'&&pathname==='/state'){
      const revision=projects.etag(project)
      if(req.headers['if-none-match']===String(revision)){res.writeHead(304);return res.end()}
      res.setHeader('ETag',String(revision))
      return res.end(JSON.stringify({state:app.state,projects:projects.list(),engines,model:process.env.CHAT_MODEL}))
    }
    if(req.method!=='POST'||pathname!=='/act'||req.headers.origin!=='http://'+host||req.headers['content-type']!=='application/json')throw Error('请求被拒绝')
    let body=''
    req.setEncoding('utf8')
    for await(const chunk of req){body+=chunk;if(body.length>50000)throw Error('请求太长')}
    const data=JSON.parse(body)
    if(data.op==='createProject')return res.end(JSON.stringify({project:projects.create(data.title,data)}))
    if(['changes','verify','commit','cancelCheck'].includes(data.op)){
      return res.end(JSON.stringify(await app.delivery(data)))
    }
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
  projects=openProjects(dir,run,engines)
  console.log('打开 http://'+loopback+suffix+'  ·  本地数据 '+dir)
})
