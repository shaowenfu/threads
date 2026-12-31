import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {DIRECTORY_ENTRY_LIMIT, browseDirectories, cloneRepo, githubRepos, normalizeRepo} from '../apps/web/src/project-sources.ts'

function temp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  return dir
}

// Puts a fake executable first on PATH and leaves the real PATH behind it so
// the shebang can still find node. No real gh, git, account or network is used.
function fakeBin(t, name, body) {
  const dir = temp(t, 'threads-sources-bin-')
  writeFileSync(join(dir, name), `#!/usr/bin/env node\n${body}\n`, {mode:0o755})
  const previous = process.env.PATH
  process.env.PATH = `${dir}:${previous}`
  t.after(() => { process.env.PATH = previous })
  return dir
}

const RECORDER = `import {mkdirSync, writeFileSync} from 'node:fs'
const args = process.argv.slice(2)
writeFileSync(process.env.RECORD, JSON.stringify({args, env:{GIT_TERMINAL_PROMPT:process.env.GIT_TERMINAL_PROMPT,GCM_INTERACTIVE:process.env.GCM_INTERACTIVE,GH_PROMPT_DISABLED:process.env.GH_PROMPT_DISABLED}}))
mkdirSync(args[args.length - 1], {recursive:true})
`

function record(t) {
  const file = join(temp(t, 'threads-sources-rec-'), 'record.json')
  process.env.RECORD = file
  t.after(() => { delete process.env.RECORD })
  return () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

test('browseDirectories defaults to the home directory', async t => {
  const home = temp(t, 'threads-sources-home-')
  const previous = [process.env.HOME, process.env.USERPROFILE]
  process.env.HOME = home
  process.env.USERPROFILE = home
  t.after(() => { [process.env.HOME, process.env.USERPROFILE] = previous })
  mkdirSync(join(home, 'project'))
  const listing = await browseDirectories()
  assert.equal(listing.path, home)
  assert.equal(listing.parent, dirname(home))
  assert.deepEqual(listing.entries, [{name:'project', path:join(home, 'project')}])
})

test('browseDirectories lists only real, visible directories in name order', async t => {
  const root = temp(t, 'threads-sources-dir-')
  for (const name of ['b', 'a', '.hidden', 'C'])
    mkdirSync(join(root, name))
  mkdirSync(join(root, 'elsewhere'))
  writeFileSync(join(root, 'file.txt'), 'x')
  symlinkSync(join(root, 'a'), join(root, 'link-to-dir'))
  symlinkSync(join(root, 'file.txt'), join(root, 'link-to-file'))
  symlinkSync(join(root, 'missing'), join(root, 'dangling'))
  const listing = await browseDirectories(root)
  assert.equal(listing.path, root)
  assert.deepEqual(listing.entries.map(e => e.name), ['C', 'a', 'b', 'elsewhere'])
  assert.deepEqual(listing.entries.map(e => e.path), ['C', 'a', 'b', 'elsewhere'].map(n => join(root, n)))
})

test('browseDirectories caps the number of entries', async t => {
  const root = temp(t, 'threads-sources-many-')
  for (let i = 0; i < DIRECTORY_ENTRY_LIMIT + 5; i++)
    mkdirSync(join(root, `d${String(i).padStart(4, '0')}`))
  const listing = await browseDirectories(root)
  assert.equal(listing.entries.length, DIRECTORY_ENTRY_LIMIT)
  assert.equal(listing.entries[0].name, 'd0000')
  assert.equal(listing.entries[DIRECTORY_ENTRY_LIMIT - 1].name, `d${String(DIRECTORY_ENTRY_LIMIT - 1).padStart(4, '0')}`)
})

test('browseDirectories resolves a symlinked path and reports no parent at the root', async t => {
  const root = temp(t, 'threads-sources-link-')
  mkdirSync(join(root, 'real'))
  mkdirSync(join(root, 'real', 'child'))
  symlinkSync(join(root, 'real'), join(root, 'alias'))
  const listing = await browseDirectories(join(root, 'alias'))
  assert.equal(listing.path, join(root, 'real'))
  assert.deepEqual(listing.entries, [{name:'child', path:join(root, 'real', 'child')}])
  assert.equal((await browseDirectories('/')).parent, null)
})

test('browseDirectories rejects relative paths, files and missing directories', async t => {
  const root = temp(t, 'threads-sources-bad-')
  writeFileSync(join(root, 'file.txt'), 'x')
  for (const bad of ['', 'relative/path', './x', join(root, 'file.txt'), join(root, 'missing'), join(root, 'a\0b')])
    await assert.rejects(() => browseDirectories(bad), /[一-鿿]/)
  await assert.rejects(() => browseDirectories({}), /[一-鿿]/)
})

test('normalizeRepo accepts owner/repo and https GitHub URLs with optional .git', () => {
  assert.equal(normalizeRepo('octocat/Hello-World'), 'octocat/Hello-World')
  assert.equal(normalizeRepo('  octocat/Hello-World  '), 'octocat/Hello-World')
  assert.equal(normalizeRepo('https://github.com/octocat/Hello-World'), 'octocat/Hello-World')
  assert.equal(normalizeRepo('https://github.com/octocat/Hello-World.git'), 'octocat/Hello-World')
  assert.equal(normalizeRepo('octocat/hello_world.js'), 'octocat/hello_world.js')
  assert.equal(normalizeRepo('octo-cat/.github'), 'octo-cat/.github')
  assert.equal(normalizeRepo('https://github.com/a/b/'), 'a/b')
  assert.equal(normalizeRepo('a/b'), 'a/b')
})

test('normalizeRepo rejects credentials, options, special paths, queries and other hosts', () => {
  const bad = [
    '', '   ', 'owner', '/owner/repo', 'owner/repo/extra', 'owner/', '/repo',
    '-o/r', '--upload-pack=touch /tmp/x', 'owner/-repo', 'owner/..', 'owner/.', '..', '../repo', 'a/../b', 'a//b',
    'https://github.com/a/../b', 'https://github.com/a/%2e%2e/b', 'a/b.git.git', 'https://github.com/a/b/c',
    'https://github.com/a/b?x=1', 'https://github.com/a/b#frag', 'https://github.com/a/b.git?x=1',
    'https://user:pass@github.com/a/b', 'https://ghp_token@github.com/a/b', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b',
    'http://github.com/a/b', 'https://gitlab.com/a/b', 'https://github.com.evil.example/a/b', 'https://github.com@evil.example/a/b',
    'https://github.com:443/a/b', 'https://github.com\\a\\b', 'file:///etc/passwd', 'ext::sh -c id',
    'owner/re po', 'own er/repo', 'owner/re\tpo', 'owner/repo.git.git..', 'a--b/c', '-a/b', 'a-/b', 'a'.repeat(40) + '/b',
    'owner/' + 'r'.repeat(101), 'https://github.com/', 'https://github.com', 'github.com/a/b'
  ]
  for (const input of bad)
    assert.throws(() => normalizeRepo(input), /[一-鿿]/, `expected rejection: ${JSON.stringify(input)}`)
  assert.throws(() => normalizeRepo(undefined), /[一-鿿]/)
  assert.throws(() => normalizeRepo(null), /[一-鿿]/)
})

test('githubRepos reads nameWithOwner from gh and keeps only valid names', async t => {
  const read = record(t)
  fakeBin(t, 'gh', `const {writeFileSync}=require('node:fs')
writeFileSync(process.env.RECORD, JSON.stringify({args:process.argv.slice(2), env:{GIT_TERMINAL_PROMPT:process.env.GIT_TERMINAL_PROMPT,GCM_INTERACTIVE:process.env.GCM_INTERACTIVE,GH_PROMPT_DISABLED:process.env.GH_PROMPT_DISABLED}}))
process.stdout.write(JSON.stringify([
  {nameWithOwner:'acme/app', extra:'ignored'},
  {nameWithOwner:'https://github.com/acme/other.git'},
  {nameWithOwner:'acme/app'},
  {nameWithOwner:'not a repo'},
  {nameWithOwner:'https://user:pass@github.com/acme/secret'},
  {nameWithOwner:42},
  null
]))
`)
  assert.deepEqual(await githubRepos(), {repos:['acme/app', 'acme/other']})
  assert.deepEqual(read().args, ['repo', 'list', '--json', 'nameWithOwner', '--limit', '100'])
  assert.equal(read().env.GH_PROMPT_DISABLED, '1')
})

test('githubRepos returns empty when gh is not logged in, missing or unusable', async t => {
  fakeBin(t, 'gh', `process.stderr.write('To get started with GitHub CLI: gh auth login token=ghp_SECRET\\n')
process.exit(1)
`)
  assert.deepEqual(await githubRepos(), {repos:[]})

  fakeBin(t, 'gh', `process.stdout.write('not json at all')
`)
  assert.deepEqual(await githubRepos(), {repos:[]})

  fakeBin(t, 'gh', `process.stdout.write('{"nameWithOwner":"acme/app"}')
`)
  assert.deepEqual(await githubRepos(), {repos:[]})

  fakeBin(t, 'gh', `process.exit(1)
`)
  assert.deepEqual(await githubRepos(), {repos:[]})

  const empty = temp(t, 'threads-sources-empty-')
  const previous = process.env.PATH
  process.env.PATH = empty
  t.after(() => { process.env.PATH = previous })
  assert.deepEqual(await githubRepos(), {repos:[]})
})

test('cloneRepo runs a non-interactive git clone of the chosen repo into the given directory', async t => {
  const read = record(t)
  fakeBin(t, 'git', RECORDER)
  const root = temp(t, 'threads-sources-clone-')
  const destination = join(root, 'new dir; touch pwned $(id)')
  await cloneRepo('https://github.com/acme/app.git', destination)
  const {args, env} = read()
  assert.deepEqual(args, [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always',
    'clone', '--', 'https://github.com/acme/app.git', destination
  ])
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GCM_INTERACTIVE, 'never')
  assert.ok(existsSync(destination))
  assert.ok(!existsSync(join(root, 'pwned')))
})

test('cloneRepo refuses an existing directory or file without running git', async t => {
  const read = record(t)
  fakeBin(t, 'git', RECORDER)
  const root = temp(t, 'threads-sources-exists-')
  mkdirSync(join(root, 'existing'))
  writeFileSync(join(root, 'existing', 'keep.txt'), 'keep')
  writeFileSync(join(root, 'file.txt'), 'keep')
  symlinkSync(join(root, 'missing'), join(root, 'dangling'))
  for (const destination of [root, join(root, 'existing'), join(root, 'file.txt'), join(root, 'dangling'), '/'])
    await assert.rejects(() => cloneRepo('acme/app', destination), /[一-鿿]/)
  assert.equal(read(), null)
  assert.equal(readFileSync(join(root, 'existing', 'keep.txt'), 'utf8'), 'keep')
  assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'keep')
})

test('cloneRepo refuses relative destinations, missing parents and unselected sources', async t => {
  const read = record(t)
  fakeBin(t, 'git', RECORDER)
  const root = temp(t, 'threads-sources-refuse-')
  writeFileSync(join(root, 'file.txt'), 'x')
  for (const destination of ['', 'relative', './relative', join(root, 'no', 'such', 'parent'), join(root, 'file.txt', 'child'), join(root, 'a\0b'), undefined])
    await assert.rejects(() => cloneRepo('acme/app', destination), /[一-鿿]/)
  for (const repo of ['git@github.com:acme/app.git', '--upload-pack=touch /tmp/x', 'https://gitlab.com/acme/app', 'https://user:pass@github.com/acme/app', 'acme/../app', '', undefined])
    await assert.rejects(() => cloneRepo(repo, join(root, 'target')), /[一-鿿]/)
  assert.equal(read(), null)
  assert.ok(!existsSync(join(root, 'target')))
})

test('cloneRepo hides raw git output on failure', async t => {
  fakeBin(t, 'git', `process.stderr.write("fatal: could not read Username for 'https://ghp_SECRET@github.com': No such device\\n")
process.exit(128)
`)
  const root = temp(t, 'threads-sources-fail-')
  await assert.rejects(() => cloneRepo('acme/app', join(root, 'target')), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /[一-鿿]/)
    assert.ok(!error.message.includes('ghp_SECRET'))
    assert.ok(!error.message.includes('fatal'))
    assert.equal(error.stderr, undefined)
    assert.equal(error.stdout, undefined)
    return true
  })
})

test('cloneRepo aborts on timeout', async t => {
  fakeBin(t, 'git', `setTimeout(() => {}, 10000)
`)
  const root = temp(t, 'threads-sources-timeout-')
  await assert.rejects(() => cloneRepo('acme/app', join(root, 'target'), {timeoutMs:200}), /超时/)
})
