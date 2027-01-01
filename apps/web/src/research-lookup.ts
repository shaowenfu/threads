import {isProxy} from 'node:util/types'

type Query={path?:string;contains?:string;offset?:number}
type Line={path:string;line:number;text:string;clipped?:true}
const fileLimit=2*1024*1024,totalLimit=4*fileLimit
const binary=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/u

function safe(path:string) {
  return path.length<=320 && path.isWellFormed() && !/[\\:`<>*?"|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
    path.split('/').every(part=>part && !part.startsWith('.') && !part.endsWith('.') && part===part.trim() &&
      !/^(?:~|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))
}

function parse(args:unknown) {
  if(!args || typeof args!=='object' || isProxy(args) || Array.isArray(args)) return
  const prototype=Object.getPrototypeOf(args)
  if(prototype!==null && prototype!==Object.prototype) return
  const query:Query=Object.create(null)
  for(const key of Reflect.ownKeys(args)) {
    const value=Object.getOwnPropertyDescriptor(args,key)?.value
    if(key==='path' && typeof value==='string' && safe(value)) query.path=value
    else if(key==='contains' && typeof value==='string' && value.length && value.length<=160 &&
      value.isWellFormed() && !binary.test(value) && !/[\r\n\p{Zl}\p{Zp}]/u.test(value)) query.contains=value
    else if(key==='offset' && Number.isSafeInteger(value) && value>=0) query.offset=value
    else return
  }
  return query
}

// Copy approved blobs, never the parent buffer of a git cat-file subarray.
// Charge even invalid UTF-8 to the scan budget. Do not close over the input map.
function snapshot(files:ReadonlyMap<string,{contents:Buffer}>) {
  const data=new Map<string,Buffer>()
  // Same file count bound as task-workspace's Git snapshot, before sorting.
  if(files.size>20_000) return {data,skipped:files.size}
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let remaining=totalLimit
  for(const path of [...files.keys()].filter(safe).sort()) {
    const bytes=files.get(path)!.contents
    if(bytes.length>fileLimit || bytes.length>remaining) continue
    remaining-=bytes.length
    try {
      if(binary.test(decoder.decode(bytes))) continue
    } catch {continue}
    const copy=Buffer.alloc(bytes.length)
    copy.set(bytes)
    data.set(Buffer.from(path).toString(),copy)
  }
  return {data,skipped:files.size-data.size}
}

function* results(data:Map<string,Buffer>,{path,contains,offset=0}:Query) {
  const decoder=new TextDecoder()
  let index=0
  for(const [name,bytes] of data) {
    if(path && path!==name) continue
    if(!path && !contains) {
      if(index++>=offset) yield name
      continue
    }
    const text=decoder.decode(bytes)
    if(contains && !text.includes(contains)) continue
    for(let start=0,line=1;start<text.length;line++) {
      const newline=text.indexOf('\n',start)
      const end=newline<0?text.length:newline-Number(text[newline-1]==='\r')
      const row=text.slice(start,end)
      start=newline<0?text.length:newline+1
      const match=contains?row.indexOf(contains):0
      if(match<0 || index++<offset) continue
      // Keep the literal match visible even when a source line is very long.
      let from=Math.max(0,Math.min(match-400,row.length-1200))
      let to=Math.min(row.length,from+1200)
      if(from && /[\uDC00-\uDFFF]/u.test(row[from])) from++
      if(to<row.length && /[\uD800-\uDBFF]/u.test(row[to-1])) to--
      const excerpt=Buffer.from(row.slice(from,to)).toString()
      const result:Line={path:name,line,text:excerpt}
      if(from || to<row.length) result.clipped=true
      yield result
    }
  }
}

export function researchLookup(files:ReadonlyMap<string,{contents:Buffer}>):(args:unknown)=>object {
  const {data,skipped}=snapshot(files)
  return args=>{
    const query=parse(args)
    if(!query) return {error:'invalid_arguments'}
    if(query.path && !data.has(query.path)) return {error:'unavailable'}
    const rows:(Line|string)[]=[]
    const key=query.path || query.contains?'lines':'paths'
    let truncated=skipped>0
    let remaining=4000-96 // Envelope including both counts and the next offset.
    for(const row of results(data,query)) {
      remaining-=JSON.stringify(row).length+1
      if(remaining<0) return {[key]:rows,skipped,truncated:true,nextOffset:(query.offset??0)+rows.length}
      if(typeof row!=='string' && row.clipped) truncated=true
      rows.push(row)
    }
    return {[key]:rows,skipped,truncated}
  }
}
