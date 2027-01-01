import {ProviderError,assertActive,failure,serviceFailure,hasCredentialEcho,validModelId,
  type ModelInfo,type ModelProvider,type ProviderEvent,type ProviderId,type TurnInput} from './model-provider.ts'
import {decodePicture,maxImageBytes,maxImageCount} from './image-input.ts'
import {record,responsesStream} from './responses-stream.ts'

type Access=(profile:string,signal?:AbortSignal)=>Promise<string>
type Options={fetch?:typeof fetch;timeoutMs?:number}
type Opaque={scope:string;output:unknown[];calls:string[];characters:number}
const urls={
  'codex-subscription':'https://api.openai.com/v1',
  openrouter:'https://openrouter.ai/api/v1'
}
// A turn with pasted images carries up to 5 MiB of verified bytes on top of
// the ordinary text budget.
const maxBodyBytes=512*1024
const maxImageBodyBytes=8*1024*1024

async function readCatalog(response:Response,signal:AbortSignal) {
  if (!response.body) throw new ProviderError('protocol_error')
  const reader=response.body.getReader()
  const abort=()=>{void reader.cancel().catch(()=>{})}
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let bytes=0,text=''
  signal.addEventListener('abort',abort,{once:true})
  try {
    for (;;) {
      assertActive(signal)
      const {done,value}=await reader.read()
      assertActive(signal)
      if (done) break
      bytes+=value.byteLength
      if (bytes>16*1024*1024) throw new ProviderError('protocol_error')
      text+=decoder.decode(value,{stream:true})
    }
    return record(JSON.parse(text+decoder.decode()))
  } catch {
    assertActive(signal)
    throw new ProviderError('protocol_error')
  } finally {
    signal.removeEventListener('abort',abort)
    abort()
    reader.releaseLock()
  }
}

function properties(value:unknown) {
  return value && typeof value==='object' && !Array.isArray(value)?record(value):{}
}
function modelEntry(value:unknown,subscription:boolean):ModelInfo[] {
  if (typeof value!=='object' || !value || Array.isArray(value)) return []
  const row=record(value)
  if (subscription && row.visibility!=='list') return []
  const id=subscription?row.slug:row.id
  const label=subscription?row.display_name:row.name
  if (!validModelId(id)) return []
  let levels=row.supported_reasoning_levels
  let imageInput=false
  if (subscription) {
    imageInput=Array.isArray(row.input_modalities) && row.input_modalities.includes('image')
  } else {
    // A catalog is not a grant. Exclude models that explicitly lack one of
    // our primitives. Older catalogs may omit individual capability fields.
    const accepts=(items:unknown,need:string)=>items===undefined || Array.isArray(items) && items.includes(need)
    const architecture=properties(row.architecture)
    if (!accepts(row.endpoints,'/api/v1/responses') || !accepts(row.supported_parameters,'tools') ||
        !accepts(architecture.input_modalities,'text') || !accepts(architecture.output_modalities,'text')) return []
    // Images need an explicit confirmation. An omitted field stays unknown.
    imageInput=Array.isArray(architecture.input_modalities) && architecture.input_modalities.includes('image')
    levels=properties(row.reasoning).supported_efforts??levels
  }
  const efforts=Array.isArray(levels)
    ?[...new Set(levels.map(v=>typeof v==='string'?v:v?.effort)
      .filter((v):v is string=>typeof v==='string' && /^[a-z]{1,20}$/u.test(v)))]:[]
  return [{id,label:typeof label==='string' && label?label.slice(0,200):id,...(efforts.length?{efforts}:{}),
    ...(imageInput?{imageInput:true as const}:{})}]
}

// The raw output (including any opaque reasoning items) lives only as long as
// its specific tool loop. It cannot be supplied by a browser or another model.
class ResponsesProvider implements ModelProvider {
  readonly id:ProviderId
  readonly #access:Access
  readonly #fetch:typeof fetch
  readonly #timeout:number
  readonly #catalogs=new Map<string,ModelInfo[]>()
  readonly #paused=new Set<string>()
  readonly #refs=new WeakMap<object,Opaque>()
  constructor(id:ProviderId,access:Access,options:Options) {
    this.id=id
    this.#access=access
    this.#fetch=options.fetch??fetch
    this.#timeout=options.timeoutMs??120_000
  }
  clear(profileId:string) {
    this.#catalogs.delete(profileId)
    this.#paused.delete(profileId)
  }
  isPaused(profileId:string) {return this.#paused.has(profileId)}
  resume(profileId:string) {return this.#paused.delete(profileId)}
  async #request(profile:string,signal:AbortSignal,body?:string,requestId?:string,limit=maxBodyBytes) {
    assertActive(signal)
    if (body && Buffer.byteLength(body)>limit) throw new ProviderError('budget_exhausted')
    const token=await this.#access(profile,signal)
    assertActive(signal)
    if (!token || /\s/u.test(token)) throw new ProviderError('auth_invalid')
    const headers:Record<string,string>={Authorization:'Bearer '+token,Accept:body?'text/event-stream':'application/json'}
    if (body) headers['Content-Type']='application/json'
    if (requestId) headers['X-Client-Request-Id']=requestId
    const response=await this.#fetch(urls[this.id]+(body?'/responses':'/models'),{
      method:body?'POST':'GET',signal,redirect:'error',cache:'no-store',credentials:'omit',headers,
      body
    })
    assertActive(signal)
    if (!response.ok) {
      let error:unknown
      try { error=(await readCatalog(response,signal)).error } catch { /* only expose safe metadata */ }
      assertActive(signal)
      throw serviceFailure(error,response.status,response.headers,token)
    }
    return {response,token}
  }
  async listModels(profile:string,external?:AbortSignal) {
    const timeout=AbortSignal.timeout(Math.min(this.#timeout,20_000))
    const signal=external?AbortSignal.any([external,timeout]):timeout
    this.#catalogs.delete(profile)
    try {
      const {response,token}=await this.#request(profile,signal)
      const body=await readCatalog(response,signal)
      assertActive(signal)
      const subscription=this.id==='codex-subscription'
      const rows=subscription?body.models:body.data
      if (!Array.isArray(rows)) throw new ProviderError('protocol_error')
      const models=rows.flatMap(row=>modelEntry(row,subscription))
      if(hasCredentialEcho(models,token)) throw new ProviderError('protocol_error')
      this.#catalogs.set(profile,structuredClone(models))
      return models
    } catch (e) {
      if (e instanceof ProviderError) throw e
      throw new ProviderError(external?.aborted?'cancelled':failure(e).code)
    }
  }
  #input(turn:TurnInput,scope:string) {
    const input:unknown[]=[]
    const due=new Set<string>()
    let imageCount=0,imageBytes=0
    // Count JSON syntax and escapes, including the exact internal output
    // carried by a continuation. Bound expansion before appending its items.
    let characters=2
    function append(items:unknown[],size=JSON.stringify(items).length) {
      if (!items.length) return
      characters+=size-2+(input.length?1:0)
      if (characters>108_000) throw new ProviderError('budget_exhausted')
      input.push(...items)
    }
    for (const part of turn.messages) {
      if (part.type==='tool_result') {
        if (!due.delete(part.callId)) throw new ProviderError('protocol_error')
        append([{type:'function_call_output',call_id:part.callId,output:part.output}])
      } else if (due.size) throw new ProviderError('protocol_error')
      else if (part.type==='text') append([{role:part.role,content:part.text}])
      else if (part.type==='image') {
        if (part.role!=='user' || !Array.isArray(part.images) || !part.images.length ||
          (imageCount+=part.images.length)>maxImageCount) {
          throw new ProviderError('protocol_error')
        }
        const content:unknown[]=part.text?[{type:'input_text',text:part.text}]:[]
        for (const image of part.images) {
          // Re-check the real bytes here. A declared media type is not evidence.
          const decoded=decodePicture(image?.mime,image?.data)
          if (!decoded || (imageBytes+=decoded.length)>maxImageBytes) throw new ProviderError('protocol_error')
          content.push({type:'input_image',image_url:'data:'+image.mime+';base64,'+image.data})
        }
        // Image bytes have their own limit. Only their JSON structure uses the text budget.
        const shape=content.map(item=>(item as {type:string}).type==='input_image'?{type:'input_image',image_url:''}:item)
        append([{role:'user',content}],JSON.stringify([{role:'user',content:shape}]).length)
      } else {
        const entry=this.#refs.get(part.ref)
        if (!entry || entry.scope!==scope) throw new ProviderError('protocol_error')
        append(entry.output,entry.characters)
        for (const id of entry.calls) due.add(id)
      }
    }
    if (due.size) throw new ProviderError('protocol_error')
    return input
  }
  async *streamTurn(turn:TurnInput):AsyncGenerator<ProviderEvent> {
    const {profileId,model,conversationId,requestId}=turn
    const timeout=AbortSignal.timeout(this.#timeout)
    const signal=AbortSignal.any([turn.signal,timeout])
    try {
      assertActive(signal)
      if (this.#paused.has(profileId)) throw new ProviderError('subscription_sharing_usage_limit_exceeded')
      const selection=this.#catalogs.get(profileId)?.find(entry=>entry.id===model)
      if (!selection) throw new ProviderError('model_unavailable')
      const hasImages=turn.messages.some(part=>part.type==='image')
      // Never send a text placeholder in place of an image, and never let a
      // provider route the turn somewhere else.
      if (hasImages && !selection.imageInput) throw new ProviderError('image_input_unsupported')
      const scope=JSON.stringify([this.id,profileId,model,conversationId])
      const effort=turn.effort && turn.effort!=='default'?turn.effort:undefined
      if (effort && !selection.efforts?.includes(effort)) throw new ProviderError('model_unavailable')
      const body={
        model,store:false,stream:true,instructions:turn.instructions,input:this.#input(turn,scope),
        tools:turn.tools.map(tool=>({type:'function',name:tool.name,description:tool.description,parameters:tool.inputSchema,strict:false})),
        ...(effort?{reasoning:{effort}}:{}),
        ...(this.id==='openrouter'?{provider:{allow_fallbacks:false,require_parameters:true}}:{})
      }
      const {response,token}=await this.#request(profileId,signal,JSON.stringify(body),requestId,
        hasImages?maxImageBodyBytes:maxBodyBytes)
      for await (const event of responsesStream(response,signal,token)) {
        assertActive(signal)
        if (event.type!=='complete') { yield event; continue }
        const {output,...data}=event
        const continuation=Object.freeze({})
        const opaqueCharacters=JSON.stringify(output).length
        this.#refs.set(continuation,{scope,output,calls:event.toolCalls.map(c=>c.callId),characters:opaqueCharacters})
        yield {...data,type:'completed',continuation,opaqueCharacters}
        return
      }
    } catch (e) {
      const error=turn.signal.aborted?failure({},'cancelled'):timeout.aborted?failure({},'delivery_unknown'):failure(e,'delivery_unknown')
      if (error.code==='subscription_sharing_usage_limit_exceeded') this.#paused.add(profileId)
      if (error.code==='auth_expired' || error.code==='auth_invalid') this.#catalogs.delete(profileId)
      yield {type:'failed',error}
    }
  }
}

export class CodexSubscriptionProvider extends ResponsesProvider {
  constructor(access:Access,options:Options={}) { super('codex-subscription',access,options) }
}
export class OpenRouterProvider extends ResponsesProvider {
  constructor(access:Access,options:Options={}) { super('openrouter',access,options) }
}
