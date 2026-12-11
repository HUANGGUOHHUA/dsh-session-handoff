import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unpackWithSevenZip } from '../index.js'
import { buildMetadata, mangleWorkspaceDir } from '../lib/handoff.js'
import { createArchiveWithSevenZip, findSevenZip } from '../lib/external.js'

if (await findSevenZip() === null) {
  console.log('skip 7-Zip not installed')
  process.exit(0)
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-restore-'))
const workspace = path.join(root, 'ws')
await fsp.mkdir(path.join(workspace, 'src'), { recursive: true })
await fsp.writeFile(path.join(workspace, 'README.md'), '# 项目\n')
await fsp.writeFile(path.join(workspace, 'src', '代码.js'), 'console.log(1)\n')

const logSource = path.join(root, 'store', 'x', 'y', 'session.v4.jsonl.zstd')
await fsp.mkdir(path.dirname(logSource), { recursive: true })
await fsp.writeFile(logSource, 'log-bytes')

const metadata = await buildMetadata({
  workspaceRoot: workspace,
  pluginVersion: 'test',
  archiver: '7-Zip',
  workspaceStats: { fileCount: 2, totalBytes: 30, truncated: false, skipped: [] },
  session: {
    id: 'session-ext',
    title: '外部恢复测试',
    cwd: workspace,
    createdAt: 1700000000000,
    locationPath: logSource,
    events: [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } }],
  },
})

const archivePath = path.join(root, 'bundle.zip')
await createArchiveWithSevenZip({
  files: metadata.files,
  workspaceRoot: workspace,
  outFile: archivePath,
  options: { level: 1, excludeDirs: [] },
})

// Case 1: restore somewhere else. The workspace files land flat in the target,
// the archive's own bookkeeping moves into .dsh-handoff, and the session log is
// not forced into the store because the path differs.
const target = path.join(root, 'restored')
const restored = await unpackWithSevenZip({ archivePath, targetDir: target, sessionsRoot: path.join(root, 'sessions') })
assert.equal(restored.manifest.session.id, 'session-ext')
assert.equal(await fsp.readFile(path.join(target, 'README.md'), 'utf8'), '# 项目\n')
assert.equal(await fsp.readFile(path.join(target, 'src', '代码.js'), 'utf8'), 'console.log(1)\n')
assert.ok(await fsp.readFile(path.join(target, 'HANDOFF.md'), 'utf8').then(text => text.includes('交接说明')))
assert.ok(await fsp.readFile(path.join(target, '.dsh-handoff', 'conversation', 'transcript.md'), 'utf8').then(text => text.includes('继续')))
assert.ok(await fsp.readFile(path.join(target, '.dsh-handoff', 'manifest.json'), 'utf8').then(text => text.length > 10))
assert.equal(await fsp.stat(path.join(target, '.dsh-handoff', 'session', 'session-ext', 'session.v4.jsonl.zstd')).then(() => true), true)
assert.equal(restored.sessionLog, null, 'a different target path must not touch the session store')
assert.ok(!(await fsp.stat(path.join(target, 'workspace')).catch(() => null)), 'workspace must be flattened, not nested')
console.log('ok   external restore flattens the workspace and files the bookkeeping')

// Case 2: restore onto the original path. The raw log goes into the store so the
// conversation can reappear in history.
const sessionsRoot = path.join(root, 'sessions')
const same = await unpackWithSevenZip({ archivePath, targetDir: workspace, sessionsRoot })
assert.ok(same.sessionLog, 'same path must place the session log')
const expected = path.join(sessionsRoot, mangleWorkspaceDir(workspace), 'session-ext', 'session.v4.jsonl.zstd')
assert.equal(await fsp.readFile(expected, 'utf8'), 'log-bytes')
assert.equal(await fsp.readFile(path.join(workspace, 'README.md'), 'utf8'), '# 项目\n')
console.log('ok   external restore returns the session log for the same workspace path')

// Case 3: restoring twice into the same folder must not replace the first copy.
const twiceA = path.join(root, 'twice')
const firstRun = await unpackWithSevenZip({ archivePath, targetDir: twiceA, sessionsRoot: path.join(root, 'sessions') })
const secondRun = await unpackWithSevenZip({ archivePath, targetDir: twiceA, sessionsRoot: path.join(root, 'sessions') })
assert.equal(secondRun.written, 0, 'a second run writes nothing new')
assert.ok(secondRun.skipped > 0, 'a second run reports the files it left alone')
assert.equal(firstRun.written, 2, 'the first run wrote the workspace files')
assert.equal(await fsp.readFile(path.join(twiceA, 'README.md'), 'utf8'), '# 项目\n', 'content survives the second run')
console.log('ok   a second restore leaves existing files alone')

const stray = await fsp.readdir(root)
assert.ok(!stray.some(name => name.startsWith('.dsh-handoff-extract-')), 'the extraction staging directory must be removed')
console.log('ok   extraction staging is cleaned up')

await fsp.rm(root, { recursive: true, force: true })
console.log('\nALL PASS')
