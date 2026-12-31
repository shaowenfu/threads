// Private coordinator commands. Task text is read from stdin, never argv.
import {randomUUID} from 'node:crypto'
import {callBridgeRpc,defaultBridgeSocketPath} from '../../../packages/adapters/src/antigravity-session.ts'
import {readStdinText} from './child.ts'

const [action,subject,model='sonnet',effort='medium'] = process.argv.slice(2)
const coordinatorId = process.env.CODEX_THREAD_ID
const requestId = process.env.THREADS_REQUEST_ID || randomUUID()
try {
  if (!coordinatorId) throw Error('请通过已绑定的 Coordinator 操作。')
  if (!['start','follow','result','archive','restore','resolve','list'].includes(action) || (action!=='list' && !subject)) {
    throw Error('team.ts start TITLE [MODEL] [EFFORT] | follow THREAD | result MESSAGE | archive THREAD | restore THREAD | resolve THREAD MESSAGE [account|interrupted] | list')
  }
  const method = ['result','list'].includes(action) ? 'threads/'+action : 'team/'+action
  const params:Record<string,unknown> = {coordinatorId,requestId}
  if (action==='resolve') Object.assign(params,{messageId:process.argv[4],reason:process.argv[5] || 'interrupted'})
  if (action==='start') Object.assign(params,{title:subject,model,effort})
  else if (action==='result') params.messageId = subject
  else if (subject) params.threadId = subject
  if (action==='start' || action==='follow') params.text = await readStdinText()
  const data = await callBridgeRpc(process.env.THREADS_BRIDGE_SOCKET || defaultBridgeSocketPath(),method,params)
  if (!data) throw Error('没有找到这条派发记录。')
  console.log(JSON.stringify(data))
} catch (error) {
  console.error(error instanceof Error ? error.message : '无法联系工作台。')
  if (action==='start' || action==='follow') console.error('核对投递时请复用 THREADS_REQUEST_ID='+requestId)
  process.exitCode=1
}
