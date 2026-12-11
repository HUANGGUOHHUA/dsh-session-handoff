import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildHandoffArchive, collectWorkspace, createZip, formatBytes, mangleWorkspaceDir,
  readZip, renderTranscript, restoreHandoffArchive, restoreSessionLog, slug, stamp, titleOf,
} from '../lib/handoff.js'

const failures = []
const check = (name, run) => {
  try {
    run()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

check('mangle matches observed store directory names', () => {
  assert.equal(mangleWorkspaceDir('D:\\XZ\\Mobile Devices\\新建文件夹'), '--D-XZ-Mobile~0020Devices-~65B0~5EFA~6587~4EF6~5939--')
  assert.equal(mangleWorkspaceDir('D:\\XZ'), '--D-XZ--')
  assert.equal(mangleWorkspaceDir('C:\\Users\\mcqwe\\Desktop\\新建文件夹'), '--C-Users-mcqwe-Desktop-~65B0~5EFA~6587~4EF6~5939--')
  assert.equal(mangleWorkspaceDir('C:\\Users\\mcqwe\\Desktop\\computer-python-all'), '--C-Users-mcqwe-Desktop-computer-python-all--')
})

check('zip round-trips text, binary and unicode names', () => {
  const entries = [
    { name: 'a.txt', data: Buffer.from('hello world') },
    { name: '目录/笔记.md', data: Buffer.from('# 中文内容\n'.repeat(200)) },
    { name: 'bin.dat', data: Buffer.from([0, 1, 2, 3, 255, 254]) },
  ]
  const archive = createZip(entries)
  const back = readZip(archive)
  assert.equal(back.length, 3)
  for (const entry of entries) {
    const found = back.find(item => item.name === entry.name)
    assert.ok(found, `missing ${entry.name}`)
    assert.deepEqual([...found.data], [...entry.data], `mismatch ${entry.name}`)
  }
})

check('zip detects corruption', () => {
  const archive = createZip([{ name: 'a.txt', data: Buffer.from('payload'.repeat(50)) }])
  const broken = Buffer.from(archive)
  broken[40] = broken[40] ^ 0xFF
  assert.throws(() => readZip(broken), /checksum mismatch|inflate|invalid/i)
})

check('helpers format as expected', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(slug('新建 文件夹/a'), '新建-文件夹-a')
  assert.match(stamp(new Date(2026, 0, 2, 3, 4, 5)), /^20260102-030405$/u)
})

check('transcript unwraps stored event envelopes', () => {
  const doc = renderTranscript([
    { type: 'session/title', seq: 1, data: { title: '示例会话' } },
    { type: 'turn/start', seq: 2, data: { turn: 1 } },
    { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看看这个项目' }] } },
    { type: 'user/message', seq: 4, data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '<system-reminder>噪音</system-reminder>' }] } },
    { type: 'tool/call', seq: 5, data: { turn: 1, step: 1, callId: 'c1', name: 'fs_read', arguments: '{"path":"a.txt"}' } },
    { type: 'tool/result', seq: 6, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '文件内容' }] } } },
    { type: 'assistant/message', seq: 7, data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '内心戏' }, { type: 'text', text: '看完了' }] } } },
  ], { sessionId: 'session-x', cwd: 'D:\\w', createdAt: 1700000000000, title: titleOf([
    { type: 'session/title', data: { title: '示例会话' } },
  ]) })
  assert.match(doc, /# 对话转录 · 示例会话/u)
  assert.match(doc, /帮我看看这个项目/u)
  assert.doesNotMatch(doc, /噪音/u, 'injected context should be omitted')
  assert.match(doc, /fs_read/u)
  assert.match(doc, /文件内容|\u7ed3果/u)
  assert.match(doc, /看完了/u)
  assert.doesNotMatch(doc, /内心戏/u, 'reasoning should be omitted')
  assert.match(doc, /1 条注入/u)
})

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-test-'))
const workspace = path.join(root, 'ws')
await fsp.mkdir(path.join(workspace, 'src', 'deep'), { recursive: true })
await fsp.mkdir(path.join(workspace, 'node_modules', 'junk'), { recursive: true })
await fsp.writeFile(path.join(workspace, 'README.md'), '# 示例项目\n')
await fsp.writeFile(path.join(workspace, 'src', 'deep', '中文.txt'), '中文内容'.repeat(100))
await fsp.writeFile(path.join(workspace, 'node_modules', 'junk', 'index.js'), 'x'.repeat(10))
await fsp.writeFile(path.join(workspace, 'src', 'empty.txt'), '')

const collected = await collectWorkspace(workspace)
check('collectWorkspace skips node_modules and counts bytes', () => {
  const names = collected.files.map(file => file.relative).sort()
  assert.deepEqual(names, ['README.md', 'src/deep/中文.txt', 'src/empty.txt'])
  assert.ok(collected.skipped.some(item => item.relative === 'node_modules/'))
  assert.ok(collected.totalBytes > 0)
})

const external = path.join(root, 'extra', 'notes.md')
await fsp.mkdir(path.dirname(external), { recursive: true })
await fsp.writeFile(external, '外部笔记')

const built = await buildHandoffArchive({
  workspaceRoot: workspace,
  dshVersion: '0.0.0-test',
  excludeRoots: [path.join(root, 'store')],
  session: {
    id: 'session-abc',
    title: '测试会话',
    cwd: workspace,
    createdAt: 1700000000000,
    events: [
      { type: 'user/message', source: 'prompt', content: [{ type: 'text', text: `看下 ${external} 和 ${path.join(workspace, 'README.md')}` }] },
      { type: 'assistant/message', turn: 1, step: 1, message: { content: [{ type: 'text', text: '好的' }] } },
    ],
  },
})

check('archive carries manifest, transcript, workspace and referenced files', () => {
  const names = readZip(built.buffer).map(entry => entry.name)
  assert.ok(names.includes('manifest.json'))
  assert.ok(names.includes('README.md'))
  assert.ok(names.includes('conversation/transcript.md'))
  assert.ok(names.includes('conversation/session.json'))
  assert.ok(names.includes('workspace/README.md'))
  assert.ok(names.includes('workspace/src/deep/中文.txt'))
  assert.ok(!names.some(name => name.includes('node_modules')))
  assert.ok(names.some(name => name.startsWith('referenced/')), `referenced missing in ${names.join(',')}`)
  assert.equal(built.manifest.format, 'dsh-session-handoff')
  assert.equal(built.manifest.workspace.fileCount, 3)
})

const target = path.join(root, 'restored')
const restored = await restoreHandoffArchive({ archive: built.buffer, targetDir: target })
check('restore writes workspace files and a handoff doc', async () => {
  const readme = await fsp.readFile(path.join(target, 'README.md'), 'utf8')
  assert.equal(readme, '# 示例项目\n')
  const nested = await fsp.readFile(path.join(target, 'src', 'deep', '中文.txt'), 'utf8')
  assert.ok(nested.startsWith('中文内容'))
  const doc = await fsp.readFile(restored.handoffDoc, 'utf8')
  assert.match(doc, /交接说明/u)
  const transcript = await fsp.readFile(path.join(target, '.dsh-handoff', 'conversation', 'transcript.md'), 'utf8')
  assert.match(transcript, /好的/u)
  assert.equal(restored.written.length, 3)
})


const evil = createZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'dsh-session-handoff' })) }, { name: 'workspace/../../escape.txt', data: Buffer.from('x') }])
await assert.rejects(() => restoreHandoffArchive({ archive: evil, targetDir: path.join(root, 'evil') }), /越界/u)
console.log('ok   restore refuses path traversal')

const logSource = path.join(root, 'store-src', 'session.v4.jsonl.zstd')
await fsp.mkdir(path.dirname(logSource), { recursive: true })
await fsp.writeFile(logSource, Buffer.from('fake-zstd-bytes'))

const withLog = await buildHandoffArchive({
  workspaceRoot: workspace,
  session: { id: 'session-abc', title: '有日志', cwd: workspace, createdAt: 1700000000000, locationPath: logSource, events: [] },
})

await (async () => {
  const names = readZip(withLog.buffer).map(entry => entry.name)
  assert.ok(names.includes('session/session-abc/session.v4.jsonl.zstd'), names.join(','))
  assert.equal(withLog.manifest.session.rawLog, 'session/session-abc/session.v4.jsonl.zstd')
  console.log('ok   archive carries the raw session log')
})().catch(error => { failures.push(error.message); console.log('FAIL raw session log: ' + error.message) })

const sessionsRoot = path.join(root, 'store')
await (async () => {
  const logRestore = await restoreSessionLog({ archive: withLog.buffer, manifest: withLog.manifest, sessionsRoot, targetDir: workspace })
  assert.equal(logRestore.restored, true)
  const destination = path.join(sessionsRoot, mangleWorkspaceDir(workspace), 'session-abc', 'session.v4.jsonl.zstd')
  assert.equal(await fsp.readFile(destination, 'utf8'), 'fake-zstd-bytes')
  console.log('ok   session log returns to the store for the same workspace path')
  const mismatched = await restoreSessionLog({ archive: withLog.buffer, manifest: withLog.manifest, sessionsRoot, targetDir: path.join(root, 'elsewhere') })
  assert.equal(mismatched.restored, false)
  assert.match(mismatched.reason, /不同/u)
  console.log('ok   session log restore is skipped for a different workspace path')
})().catch(error => { failures.push(error.message); console.log('FAIL session log restore: ' + error.message) })

console.log(failures.length === 0 ? '\nALL PASS' : `\n${failures.length} FAILED`)
process.exit(failures.length === 0 ? 0 : 1)
