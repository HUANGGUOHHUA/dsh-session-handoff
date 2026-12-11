import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildHandoffArchive, restoreHandoffArchive } from '../lib/handoff.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-restore-'))
const workspace = path.join(root, 'ws')
await fsp.mkdir(path.join(workspace, 'docs'), { recursive: true })
await fsp.writeFile(path.join(workspace, 'README.md'), 'from the pack\n')
await fsp.writeFile(path.join(workspace, 'docs', 'report.md'), 'fresh report\n')

const built = await buildHandoffArchive({
  workspaceRoot: workspace,
  session: { id: 'session-r', title: '恢复测试', cwd: workspace, createdAt: 1700000000000, events: [] },
})

// Case 1: the target already holds the user's own README.md.
const target = path.join(root, 'target')
await fsp.mkdir(target, { recursive: true })
await fsp.writeFile(path.join(target, 'README.md'), 'KEEP ME - my own notes\n')

const first = await restoreHandoffArchive({ archive: built.buffer, targetDir: target })
assert.equal(await fsp.readFile(path.join(target, 'README.md'), 'utf8'), 'KEEP ME - my own notes\n', 'an existing file must survive a restore')
assert.deepEqual(first.skipped, ['README.md'], 'the skipped file is reported')
assert.deepEqual(first.written, ['docs/report.md'], 'only missing files are written')
assert.equal(await fsp.readFile(path.join(target, 'docs', 'report.md'), 'utf8'), 'fresh report\n')
console.log('ok   a restore never replaces a file the user already has')

// Case 2: the same restore with overwrite replaces it.
const second = await restoreHandoffArchive({ archive: built.buffer, targetDir: target, overwrite: true })
assert.equal(await fsp.readFile(path.join(target, 'README.md'), 'utf8'), 'from the pack\n', '--force replaces the file')
assert.equal(second.skipped.length, 0)
console.log('ok   an explicit overwrite replaces files')

// Case 3: bookkeeping under .dsh-handoff is refreshed either way.
const third = await restoreHandoffArchive({ archive: built.buffer, targetDir: target })
assert.ok(await fsp.stat(path.join(target, 'HANDOFF.md')).then(() => true))
const manifest = JSON.parse(await fsp.readFile(path.join(target, '.dsh-handoff', 'manifest.json'), 'utf8'))
assert.equal(manifest.session.id, 'session-r')
assert.ok(third.skipped.length > 0, 'the second run skips what it already wrote')
console.log('ok   bookkeeping is refreshed while workspace files stay untouched')

// Case 4: a directory link inside the target must not redirect the write.
if (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux') {
  const outside = path.join(root, 'outside')
  await fsp.mkdir(outside, { recursive: true })
  const linked = path.join(root, 'linked-target')
  await fsp.mkdir(linked, { recursive: true })
  let linkedOk = true
  try {
    await fsp.symlink(outside, path.join(linked, 'docs'), 'junction')
  } catch {
    linkedOk = false
  }
  if (linkedOk) {
    await assert.rejects(
      () => restoreHandoffArchive({ archive: built.buffer, targetDir: linked }),
      /目录联接之外|越界写入/u,
    )
    const leaked = await fsp.readdir(outside)
    assert.deepEqual(leaked, [], 'nothing may be written through the link')
    console.log('ok   a directory link cannot redirect a restore outside the target')
  } else {
    console.log('skip junction check (link creation unavailable)')
  }
}

await fsp.rm(root, { recursive: true, force: true })
console.log('\nALL PASS')
