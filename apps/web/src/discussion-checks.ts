import {mkdtemp,rmdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {codexRunner} from './codex-run.ts'
import type {discussions,TextCheck} from './discussion-store.ts'

// The short-lived check receives exactly one question. It must never inherit
// a project brief, native Desktop conversation, repository or tools.
export function discussionChecks(store:ReturnType<typeof discussions>,run:ReturnType<typeof codexRunner>,ready:()=>void) {
  const active=new Map<TextCheck,AbortController>()
  let closed=false
  async function start(job:TextCheck,controller:AbortController) {
    let dir:string|undefined,answer:string|undefined
    try {
      dir=await mkdtemp(join(tmpdir(),'threads-check-'))
      if(closed || !store.checkActive(job)) return
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(300_000)])
      answer=await run({path:dir,textOnly:true,resume:false,sessionId:'pending:'+job.id,
        text:job.question,execution:'review',model:'default',effort:'low'},()=>{},signal,()=>{})
      signal.throwIfAborted()
    } catch {
      // The requester can finish independently. Never substitute a different
      // account, or pass native diagnostics back into an assistant prompt.
      answer=undefined
    } finally {
      active.delete(job)
      if(dir) await rmdir(dir).catch(()=>{})
      if(!closed && store.finishCheck(job,answer)) ready()
    }
  }
  return {
    drain() {
      if(closed) return
      for(const [job,c] of active) if(!store.checkActive(job)) c.abort()
      while(active.size<2) {
        const job=store.takeCheck()
        if(!job) return
        const c=new AbortController()
        active.set(job,c)
        void start(job,c).catch(()=>{})
      }
    },
    close() {
      closed=true
      for(const c of active.values()) c.abort()
    },
  }
}
