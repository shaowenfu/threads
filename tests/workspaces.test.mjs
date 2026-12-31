import assert from 'node:assert/strict'
import {readFileSync, realpathSync} from 'node:fs'
import {createRequire} from 'node:module'
import {test} from 'node:test'

const root = new URL('../', import.meta.url)
const modules = ['apps/server', 'apps/client', 'apps/web', 'packages/protocol',
  'packages/adapters', 'packages/mcp', 'packages/coordinator']

for (const dir of modules) {
  test(dir + ' has a source entry and resolves its local dependencies', () => {
    const file = new URL(dir + '/package.json', root)
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    const resolve = createRequire(file).resolve
    const name = '@threads/' + dir.split('/')[1]
    assert.equal(manifest.name, name)
    const source = realpathSync(new URL('src/index.ts', file))
    if (dir.startsWith('packages/')) assert.equal(resolve(name), source)
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (!dependency.startsWith('@threads/')) continue
      const local = 'packages/' + dependency.slice('@threads/'.length) + '/src/index.ts'
      assert.equal(resolve(dependency), realpathSync(new URL(local, root)))
    }
  })
}
