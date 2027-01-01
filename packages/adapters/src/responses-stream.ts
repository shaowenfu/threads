import {ProviderError,assertActive,credentialForEchoCheck,hasCredentialEcho,safeRequestId,serviceFailure,
  type ToolCall,type Usage} from './model-provider.ts'

type ObjectValue=Record<string,unknown>
export function record(value:unknown):ObjectValue {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new ProviderError('protocol_error')
  return value as ObjectValue
}
function check(ok:unknown):asserts ok {
  if (!ok) throw new ProviderError('protocol_error')
}

// Event delimiters, argument fragments and even individual code points may
// straddle reads. Never mistake a partial EOF or [DONE] for response.completed.
async function* events(response:Response,signal:AbortSignal) {
  if (!response.body) throw new ProviderError('incomplete_response')
  const reader=response.body.getReader()
  const abort=()=>{void reader.cancel().catch(()=>{})}
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let buffer='',lines:string[]=[],length=0,bytes=0
  signal.addEventListener('abort',abort,{once:true})
  try {
    for (;;) {
      assertActive(signal)
      const {value,done}=await reader.read().catch(()=>{
        assertActive(signal)
        throw new ProviderError('delivery_unknown')
      })
      assertActive(signal)
      bytes+=value?.byteLength??0
      check(bytes<=16*1024*1024)
      try { buffer+=decoder.decode(value,{stream:!done}) }
      catch { throw new ProviderError('protocol_error') }
      let start=0
      for (let i=0;i<buffer.length;i++) {
        if (buffer[i]!=='\n' && buffer[i]!=='\r') continue
        if (buffer[i]==='\r' && i===buffer.length-1 && !done) break
        const line=buffer.slice(start,i)
        if (buffer[i]==='\r' && buffer[i+1]==='\n') i++
        start=i+1
        if (line==='' && lines.length) {
          const raw=lines.join('\n')
          lines=[]
          length=0
          if (raw.trim()==='[DONE]') return
          try { yield record(JSON.parse(raw)) }
          catch { throw new ProviderError('protocol_error') }
        } else if (line.startsWith('data:')) {
          const content=line.slice(5).replace(/^ /u,'')
          length+=content.length+1
          check(length<=4*1024*1024)
          lines.push(content)
        }
      }
      buffer=buffer.slice(start)
      check(buffer.length<=4*1024*1024)
      if (done) return
    }
  } finally {
    signal.removeEventListener('abort',abort)
    abort()
    reader.releaseLock()
  }
}

type Pending={kind?:string;id?:string;callId?:string;name?:string;delta?:string;final?:string}
function match(pending:Pending,item:ObjectValue,complete:boolean) {
  check(typeof item.type==='string' && (!pending.kind || pending.kind===item.type))
  pending.kind=item.type
  if (complete && pending.id) check(item.id===pending.id)
  if (item.id!==undefined) {
    check(safeRequestId(item.id) && (!pending.id || pending.id===item.id))
    pending.id=String(item.id)
  }
  if (item.type!=='function_call') return
  if (item.call_id!==undefined) {
    check(safeRequestId(item.call_id) && (!pending.callId || pending.callId===item.call_id))
    pending.callId=String(item.call_id)
  }
  if (item.name!==undefined) {
    check(typeof item.name==='string' && /^[A-Za-z0-9_-]{1,64}$/u.test(item.name) && (!pending.name || pending.name===item.name))
    pending.name=item.name
  }
  if (complete) {
    check(typeof item.arguments==='string' && item.arguments.length<=64_000)
    check((pending.delta===undefined || pending.delta===item.arguments) && (pending.final===undefined || pending.final===item.arguments))
    pending.final=item.arguments
  } else if (item.arguments!==undefined && item.arguments!=='') {
    check(typeof item.arguments==='string' && item.arguments.length<=64_000 && pending.delta===undefined && pending.final===undefined)
    pending.delta=item.arguments
  }
}

function usageOf(raw:unknown):Usage|undefined {
  if (!raw || typeof raw!=='object') return
  const usage=raw as ObjectValue
  const result:Usage={}
  const count=(key:keyof Usage,n:unknown)=>{
    if (typeof n==='number' && n>=0 && Number.isSafeInteger(n)) result[key]=n
  }
  count('inputTokens',usage.input_tokens)
  count('outputTokens',usage.output_tokens)
  count('cachedTokens',(usage.input_tokens_details as ObjectValue)?.cached_tokens)
  count('reasoningTokens',(usage.output_tokens_details as ObjectValue)?.reasoning_tokens)
  if (typeof usage.cost==='number' && Number.isFinite(usage.cost) && usage.cost>=0) result.cost=usage.cost
  return Object.keys(result).length?result:undefined
}

function guardDeltas(credential?:string) {
  if (!credential) return () => ({push:(text:string)=>text,tail:()=>''})
  // A prefix table lets incremental matching keep only the possible echo
  // suffix, including when the token has repeated characters or is very long.
  const fallback=new Uint32Array(credential.length)
  for (let i=1,matched=0;i<credential.length;i++) {
    while (matched && credential[i]!==credential[matched]) matched=fallback[matched-1]
    if (credential[i]===credential[matched]) matched++
    fallback[i]=matched
  }
  return () => {
    let held=0
    return {
      push(text:string) {
        const buffered=credential.slice(0,held)+text
        for (let i=0;i<text.length;i++) {
          while (held && text[i]!==credential[held]) held=fallback[held-1]
          if (text[i]===credential[held]) held++
          check(held<credential.length)
        }
        return buffered.slice(0,buffered.length-held)
      },
      tail:()=>credential.slice(0,held)
    }
  }
}

function checkToolArguments(value:string,secret?:string) {
  if (!secret) return
  let args:unknown
  try { args=JSON.parse(value) }
  catch { return }
  check(!hasCredentialEcho(args,secret))
}

export async function* responsesStream(response:Response,signal:AbortSignal,secret?:string) {
  const pending=new Map<number,Pending>()
  const credential=credentialForEchoCheck(secret)
  const guard=guardDeltas(credential)
  const textDeltas=guard(), summaryDeltas=guard(), combinedDeltas=guard()
  let streamed='',responseId:string|undefined
  for await (const frame of events(response,signal)) {
    assertActive(signal)
    const type=frame.type
    if (type==='error' || type==='response.failed' || type==='response.incomplete' || frame.error) {
      const error=frame.error || (frame.response as ObjectValue)?.error
      if (type==='response.incomplete' && !error) throw new ProviderError('incomplete_response')
      throw serviceFailure(error??frame,undefined,response.headers,credential)
    }
    if (type==='response.created' || type==='response.in_progress') {
      const id=safeRequestId(record(frame.response).id,credential)
      check(id && (!responseId || id===responseId))
      responseId=id
    } else if (type==='response.output_text.delta' || type==='response.refusal.delta' ||
               type==='response.reasoning_summary_text.delta') {
      check(typeof frame.delta==='string')
      combinedDeltas.push(frame.delta)
      if (type==='response.reasoning_summary_text.delta') {
        const text=summaryDeltas.push(frame.delta)
        if (text) yield {type:'summary_delta' as const,text}
      } else {
        streamed+=frame.delta
        check(streamed.length<=128_000)
        const text=textDeltas.push(frame.delta)
        if (text) yield {type:'text_delta' as const,text}
      }
    } else if (type==='response.output_item.added' || type==='response.output_item.done' ||
               type==='response.function_call_arguments.delta' || type==='response.function_call_arguments.done') {
      const item=type.startsWith('response.output_item.') ? record(frame.item) : undefined
      const index=frame.output_index
      check(typeof index==='number' && Number.isSafeInteger(index) && index>=0 && index<256)
      const call:Pending=pending.get(index)??{}
      if (item) {
        check(frame.item_id===undefined || frame.item_id===item.id)
        check(frame.call_id===undefined || frame.call_id===item.call_id)
        match(call,item,type==='response.output_item.done')
      } else {
        match(call,{type:'function_call',id:frame.item_id,arguments:frame.arguments,call_id:frame.call_id,name:frame.name},type.endsWith('.done'))
        if (type.endsWith('.delta')) {
          check(typeof frame.delta==='string' && call.final===undefined)
          call.delta=(call.delta??'')+frame.delta
          check(call.delta.length<=64_000)
        }
      }
      pending.set(index,call)
    } else if (type==='response.completed') {
      const final=record(frame.response)
      if (final.error) throw serviceFailure(final.error,undefined,response.headers,credential)
      check((!final.status || final.status==='completed') && safeRequestId(final.id,credential) && (!responseId || responseId===final.id))
      check(Array.isArray(final.output) && final.output.length<=256)
      check(!hasCredentialEcho(final.output,credential))
      const toolCalls:ToolCall[]=[]
      let text=''
      const ids=new Set<string>()
      const itemIds=new Set<string>()
      for (const [index,raw] of final.output.entries()) {
        const item=record(raw)
        match(pending.get(index)??{},item,true)
        pending.delete(index)
        if (typeof item.id==='string') {
          check(!itemIds.has(item.id))
          itemIds.add(item.id)
        }
        if (item.type==='message') {
          check(item.role==='assistant' && Array.isArray(item.content))
          for (const entry of item.content) {
            const part=record(entry)
            if (part.type==='output_text' && typeof part.text==='string') text+=part.text
            else if (part.type==='refusal' && typeof part.refusal==='string') text+=part.refusal
          }
        } else if (item.type==='function_call') {
          check(typeof item.name==='string' && typeof item.call_id==='string' && typeof item.arguments==='string')
          checkToolArguments(item.arguments,credential)
          check(!ids.has(item.call_id) && (!item.status || item.status==='completed'))
          ids.add(item.call_id)
          check(toolCalls.length<32)
          toolCalls.push({name:item.name,callId:item.call_id,arguments:item.arguments})
        } else check(item.type==='reasoning')
      }
      check(!pending.size && text.length<=128_000 && (!text || !streamed || text===streamed))
      check(typeof final.model==='string' && /^[a-zA-Z0-9_.:/+@-]{1,200}$/u.test(final.model))
      check(text || streamed || toolCalls.length)
      check(!hasCredentialEcho(text,credential) && !hasCredentialEcho(final.model,credential))
      const textTail=textDeltas.tail(), summaryTail=summaryDeltas.tail()
      if (textTail) yield {type:'text_delta' as const,text:textTail}
      if (summaryTail) yield {type:'summary_delta' as const,text:summaryTail}
      assertActive(signal)
      yield {type:'complete' as const,text:text||streamed,output:final.output,toolCalls,
        actualModel:final.model,responseId:String(final.id),usage:usageOf(final.usage),
        requestId:safeRequestId(response.headers.get('x-request-id'),credential)}
      return
    }
  }
  throw new ProviderError('incomplete_response')
}
