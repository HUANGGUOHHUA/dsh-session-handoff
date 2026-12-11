import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { summarizeWorkspace } from '../lib/plan.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-plan-'))
const workspace = path.join(root, 'ws')
await fsp.mkdir(path.join(workspace, 'src', 'deep'), { recursive: true })
await fsp.mkdir(path.join(workspace, 'docs'), { recursive: true })
await fsp.mkdir(path.join(workspace, 'node_modules', 'junk'), { recursive: true })
await fsp.writeFile(path.join(workspace, 'README.md'), '# hi')
await fsp.writeFile(path.join(workspace, 'package.json'), '{}')
await fsp.writeFile(path.join(workspace, 'src', 'a.js'), 'a'.repeat(100))
await fsp.writeFile(path.join(workspace, 'src', 'deep', '中文.js'), 'b'.repeat(50))
await fsp.writeFile(path.join(workspace, 'docs', 'guide.md'), 'c'.repeat(10))
await fsp.writeFile(path.join(workspace, 'node_modules', 'junk', 'x.js'), 'd'.repeat(999))

const summary = await summarizeWorkspace(workspace)
const names = summary.folders.map(folder => folder.path)
assert.deepEqual(names, ['docs', 'src'], `folders must be the top level only, got ${names.join(',')}`)
assert.equal(summary.folders.find(folder => folder.path === 'src').files, 2)
assert.equal(summary.folders.find(folder => folder.path === 'src').bytes, 150)
assert.equal(summary.folders.find(folder => folder.path === 'docs').files, 1)
assert.equal(summary.rootFiles, 2, 'root-level files are counted, not listed as folders')
assert.equal(summary.totals.files, 5)
assert.equal(summary.totals.bytes, 4 + 2 + 150 + 10)
assert.ok(summary.skipped.some(entry => entry.relative === 'node_modules/'), 'excluded directory reported')
console.log('ok   top-level folder breakdown, root files and excluded directories')

const all = await summarizeWorkspace(workspace, { excludeDirs: [] })
assert.ok(all.folders.some(folder => folder.path === 'node_modules'), '--all must include excluded directories')
assert.equal(all.totals.files, 6)
console.log('ok   --all keeps excluded directories')

await fsp.rm(root, { recursive: true, force: true })
console.log('\nALL PASS')
