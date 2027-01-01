import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const checks = [
  'cli-permissions-ui',
  'lead-automation',
  'worker-resources',
  'handoff-ui',
  'lead-images',
  'member-conversation',
  'resident-ui',
  'discussion-ui',
  'timeline-ui',
  'localization',
  'blog',
  'cli-model-switch',
]

if (process.argv.length > 2) {
  console.error('The UI smoke runner takes no arguments and runs only its built-in offline fixtures.')
  process.exit(2)
}

const root = fileURLToPath(new URL('../../', import.meta.url))
const inherited = [
  'HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CACHE_HOME',
  'PLAYWRIGHT_BROWSERS_PATH', 'THREADS_UI_CHROMIUM',
]
const env = Object.fromEntries(inherited.filter(name => process.env[name] !== undefined)
  .map(name => [name, process.env[name]]))
try {
  const modulePath = process.env.THREADS_UI_PLAYWRIGHT_MODULE
  env.THREADS_UI_PLAYWRIGHT_MODULE = modulePath
    ? pathToFileURL(resolve(modulePath)).href
    : import.meta.resolve('playwright-core')
} catch {
  console.error('Install the test dependency with npm ci --prefix scripts/ui-smoke, or set THREADS_UI_PLAYWRIGHT_MODULE to an installed module file.')
  process.exit(1)
}

const child = spawn(process.execPath, [
  '--test', '--test-concurrency=2', '--test-timeout=120000',
  ...checks.map(name => `scripts/check-${name}.mjs`),
], { cwd: root, env, stdio: 'inherit' })

child.on('error', error => {
  console.error(error.message)
  process.exitCode = 1
})
child.on('exit', code => { process.exitCode = code ?? 1 })
