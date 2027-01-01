import {createWorkbenchServer} from './apps/web/src/index.ts'

// IPC is private to the desktop process. Losing it (including a desktop
// crash) asks the workbench to finish accepted HTTP requests before exiting.
const {server, close} = createWorkbenchServer()
process.once('disconnect', close)
process.once('SIGTERM', close)
process.once('SIGINT', close)
server.once('error', () => {
  close()
  if (process.connected) process.disconnect()
  process.exitCode = 1
})
server.listen(Number(process.env.PORT), '127.0.0.1', () => {
  if (process.connected) process.send('ready')
  else close()
})
