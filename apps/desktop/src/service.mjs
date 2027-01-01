import {startWorkbenchServer} from './apps/web/src/index.ts'

function failed() {
  if (process.connected) process.disconnect()
  process.exitCode = 1
}

// IPC is private to the desktop process. Losing it (including a desktop
// crash) asks the workbench to finish accepted HTTP requests before exiting.
try {
  const {server, close} = await startWorkbenchServer(Number(process.env.PORT))
  server.once('error', () => { close(); failed() })
  process.once('disconnect', close)
  process.once('SIGTERM', close)
  process.once('SIGINT', close)
  if (process.connected) process.send('ready')
  else close()
} catch { failed() }
