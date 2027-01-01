import {execFileSync} from 'node:child_process'
import {chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {packager} from '@electron/packager'
import {flipFuses, FuseVersion, FuseV1Options as fuse} from '@electron/fuses'

const root = resolve(import.meta.dirname, '../../..')
const desktop = join(root, 'apps/desktop')
const platform = process.argv[2] ?? process.platform
const [major, minor] = process.versions.node.split('.').map(Number)
if (process.arch !== 'x64' || !['win32', 'linux'].includes(platform) ||
    (platform === 'linux' && process.platform !== 'linux') || major !== 24 || minor < 2) {
  throw Error('Use the latest Node.js 24 x64 patch release (minimum 24.2.0). Linux bundles require a Linux host.')
}

const version = process.env.THREADS_DESKTOP_VERSION ?? '0.7.0'
if (!/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/u.test(version) ||
    version.split('.').some(part => Number(part) > 65535)) throw Error('Invalid desktop version.')
const electronVersion = '45.8.3'
const checksums = {
  'electron-v45.8.3-linux-x64.zip': '274b637d90afc70e027efac2423161769b4ccc953c3af248d0287af6e6fe5d4c',
  'electron-v45.8.3-win32-x64.zip': 'ecd177071a451c969516cc945187ea1c9dcd5c95804c852081e8d36a994c7600'
}

function copy(source, destination) {
  if (!lstatSync(source).isFile()) throw Error('Expected a regular build input: ' + source)
  mkdirSync(dirname(destination), {recursive: true})
  copyFileSync(source, destination)
}

function copyPackage(source, destination) {
  cpSync(source, destination, {recursive: true, filter(path) {
    const name = basename(path)
    if (name.startsWith('.') || ['npmrc', '_cacache', '_logs'].includes(name)) return false
    const info = lstatSync(path)
    if (!info.isDirectory() && !info.isFile()) throw Error('Unexpected package entry: ' + path)
    return true
  }})
}

function stageLinux(directory) {
  // Keep Node outside the ASAR so native type stripping, SQLite, IPC and
  // process.execPath in workspace checks all use the same Node 24 runtime.
  copy(process.execPath, join(directory, 'bin/node'))
  copy(resolve(dirname(process.execPath), '../LICENSE'), join(directory, 'LICENSE.node'))
  copy(join(desktop, 'src/service.mjs'), join(directory, 'service.mjs'))
  writeFileSync(join(directory, 'package.json'), JSON.stringify({private: true, type: 'module'}))
  const paths = execFileSync('git', ['ls-files', '-z', '--',
    'apps/web/src', 'apps/client/src', 'packages/adapters/src', 'packages/protocol/src', 'packages/coordinator/src'
  ], {cwd: root, encoding: 'utf8'}).split('\0')
  for (const path of paths) {
    if (/\.(ts|js|mjs|html|css|svg)$/u.test(path)) copy(join(root, path), join(directory, path))
  }
  const manifest = JSON.parse(readFileSync(join(root, 'apps/web/package.json'), 'utf8'))
  for (const name of Object.keys(manifest.dependencies)) {
    if (name.startsWith('@threads/')) continue
    const source = join(root, 'node_modules', name)
    if (!lstatSync(source).isDirectory() ||
        JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).version !== manifest.dependencies[name]) {
      throw Error('Run npm ci in the repository root before packaging.')
    }
    copyPackage(source, join(directory, 'node_modules', name))
  }
}

const out = join(desktop, 'dist')
mkdirSync(out, {recursive: true})
const temp = mkdtempSync(join(out, '.stage-'))
try {
  const dir = join(temp, 'app')
  for (const name of ['main.mjs', 'workbench.mjs', 'login.mjs', 'preload.cjs', 'language.mjs']) copy(join(desktop, 'src', name), join(dir, name))
  // Both icon formats are direct exports of apps/web/src/icon.svg.
  copy(join(desktop, 'assets/icon.png'), join(dir, 'icon.png'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'threads-desktop', productName: 'Threads', version, main: 'main.mjs', type: 'module'
  }))
  const extraResource = [join(root, 'LICENSE')]
  if (platform === 'linux') {
    const directory = join(temp, 'workbench')
    stageLinux(directory)
    extraResource.push(directory)
  }
  const [bundle] = await packager({
    dir, name: 'Threads', platform, arch: 'x64', out, overwrite: true, prune: false,
    electronVersion, download: {checksums, cacheRoot: process.env.ELECTRON_CACHE},
    icon: platform === 'win32' ? join(desktop, 'assets/icon.ico') : undefined,
    asar: true, extraResource
  })
  if (platform === 'linux') {
    const launcher = join(bundle, 'threads-workbench')
    copy(join(desktop, 'src/threads-workbench'), launcher)
    chmodSync(launcher, 0o755)
  }
  if (platform === 'win32') renameSync(join(bundle, 'electron_wer.dll'), join(bundle, 'Threads_wer.dll'))
  await flipFuses(join(bundle, platform === 'win32' ? 'Threads.exe' : 'Threads'), {
    version: FuseVersion.V1,
    [fuse.RunAsNode]: false,
    [fuse.EnableNodeOptionsEnvironmentVariable]: false,
    [fuse.EnableNodeCliInspectArguments]: false,
    [fuse.GrantFileProtocolExtraPrivileges]: false,
    [fuse.OnlyLoadAppFromAsar]: true,
    [fuse.EnableEmbeddedAsarIntegrityValidation]: platform === 'win32'
  })
  console.log(bundle)
} finally {
  rmSync(temp, {recursive: true, force: true})
}
