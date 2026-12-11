import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildMetadata, readZip } from '../lib/handoff.js'
import { createArchiveWithSevenZip, extractArchiveWithSevenZip, findSevenZip, freeBytes, listArchive } from '../lib/external.js'

const sevenZip = await findSevenZip()
if (sevenZip === null) {
  console.log('skip 7-Zip not installed')
  process.exit(0)
}
console.log(`ok   found 7-Zip at ${sevenZip}`)

const free = await freeBytes(os.tmpdir())
assert.ok(free === null || free > 0, 'free space probe must return a positive number or null')
console.log(`ok   free space probe (${free} bytes)`)

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-7z-'))
const workspace = path.join(root, 'ws')
await fsp.mkdir(path.join(workspace, 'src', 'nested'), { recursive: true })
await fsp.mkdir(path.join(workspace, 'node_modules', 'junk'), { recursive: true })
await fsp.writeFile(path.join(workspace, 'readme.md'), '# hi\n')
await fsp.writeFile(path.join(workspace, 'src', 'nested', '中文.txt'), '内容'.repeat(500))
await fsp.writeFile(path.join(workspace, 'node_modules', 'junk', 'index.js'), 'x'.repeat(1000))

const metadata = await buildMetadata({
  workspaceRoot: workspace,
  pluginVersion: 'test',
  archiver: '7-Zip',
  workspaceStats: { fileCount: 2, totalBytes: 12, truncated: false, skipped: [] },
  session: {
    id: 'session-7z',
    title: '七压测试',
    cwd: workspace,
    createdAt: 1700000000000,
    events: [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } }],
  },
})

const archivePath = path.join(root, 'bundle.zip')
const packed = await createArchiveWithSevenZip({
  files: metadata.files,
  workspaceRoot: workspace,
  outFile: archivePath,
  options: { level: 1, excludeDirs: ['node_modules'], excludeFiles: ['bundle.zip'] },
})
assert.ok(packed.bytes > 0, 'archive must not be empty')
console.log(`ok   7-Zip packed ${packed.bytes} bytes`)

const names = await listArchive(archivePath)
assert.ok(names.includes('manifest.json'), names.join(','))
assert.ok(names.some(name => name === 'workspace/readme.md'), `workspace file missing: ${names.join(',')}`)
assert.ok(names.some(name => name.endsWith('src/nested/中文.txt')), 'nested unicode file missing')
assert.ok(!names.some(name => name.includes('node_modules')), 'excluded directory leaked into the archive')
console.log('ok   archive layout and excludes')

const entries = readZip(await fsp.readFile(archivePath))
const inner = entries.map(entry => entry.name)
assert.ok(inner.includes('conversation/transcript.md'), 'built-in reader should also read 7-Zip output')
assert.ok(inner.some(name => name === 'workspace/src/nested/中文.txt'), 'names must be POSIX-normalised')
const manifest = JSON.parse(entries.find(entry => entry.name === 'manifest.json').data.toString('utf8'))
assert.equal(manifest.generator.archiver, '7-Zip')
assert.equal(manifest.session.title, '七压测试')
console.log('ok   built-in reader parses the 7-Zip archive')

const extracted = path.join(root, 'out')
const count = await extractArchiveWithSevenZip({ archive: archivePath, targetDir: extracted })
assert.ok(count >= 4, `expected several files, got ${count}`)
const restored = await fsp.readFile(path.join(extracted, 'workspace', 'src', 'nested', '中文.txt'), 'utf8')
assert.equal(restored.length, 1000)
console.log('ok   7-Zip extraction round-trip')

await fsp.rm(root, { recursive: true, force: true })
console.log('\nALL PASS')
