import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureDir, resolveArchivePath } from '../lib/paths.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-paths-'))
const workspace = path.join(root, 'project')
await fsp.mkdir(workspace, { recursive: true })
const defaultName = 'dsh-handoff-demo-20261206-160000.zip'
const context = { workspaceRoot: workspace, defaultName }

// A bare folder means "save inside it" and receives the generated file name.
const driveRoot = `${path.parse(root).root}`
assert.equal(
  await resolveArchivePath(`${driveRoot}`, context),
  path.join(path.resolve(driveRoot), defaultName),
  'a trailing separator must receive the generated name',
)
const nested = path.join(root, 'backup')
assert.equal(await resolveArchivePath(`${nested}${path.sep}`, context), path.join(nested, defaultName))
assert.equal(await resolveArchivePath(`  ${nested}${path.sep}  `, context), path.join(nested, defaultName), 'input is trimmed')
console.log('ok   a folder destination receives the generated file name')

// A path that already exists as a directory is a folder too.
const existing = path.join(root, 'existing-folder')
await fsp.mkdir(existing, { recursive: true })
assert.equal(await resolveArchivePath(existing, context), path.join(existing, defaultName))
console.log('ok   an existing directory receives the generated file name')

// A file name keeps its name and gains .zip when missing.
assert.equal(await resolveArchivePath(path.join(root, 'mine'), context), path.join(root, 'mine.zip'))
assert.equal(await resolveArchivePath(path.join(root, 'mine.ZIP'), context), path.join(root, 'mine.ZIP'), 'an existing extension is kept')
assert.equal(await resolveArchivePath(path.join(root, 'a.b.zip'), context), path.join(root, 'a.b.zip'))
console.log('ok   file destinations gain exactly one .zip suffix')

// Relative input resolves against the workspace, not the process cwd.
assert.equal(await resolveArchivePath('backup/my-pack', context), path.join(workspace, 'backup', 'my-pack.zip'))
console.log('ok   relative input resolves against the workspace')

assert.equal(await resolveArchivePath('', context), undefined)
assert.equal(await resolveArchivePath('   ', context), undefined)
console.log('ok   empty input means "no explicit destination"')

// ensureDir must never mkdir a drive root, and must be idempotent.
await ensureDir(driveRoot)
await ensureDir(driveRoot)
console.log('ok   ensureDir accepts a drive root without EPERM')

const created = path.join(root, 'a', 'b', 'c')
await ensureDir(created)
const again = await ensureDir(created)
assert.equal(again, path.resolve(created))
assert.ok((await fsp.stat(created)).isDirectory(), 'missing directories are created')
console.log('ok   ensureDir creates once and tolerates repeats')

// A path that exists as a file must fail loudly instead of pretending success.
const file = path.join(root, 'not-a-dir')
await fsp.writeFile(file, 'x')
await assert.rejects(() => ensureDir(file), /EEXIST|EPERM|ENOTDIR/u)
console.log('ok   ensureDir refuses to turn a file into a directory')

await fsp.rm(root, { recursive: true, force: true })
console.log('\nALL PASS')
