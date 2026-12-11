import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * The unpack dialog's data source: which archives this Host can offer, and a
 * default target for the newest one. The state directory is redirected so the
 * test never touches the real one DSH is using.
 */

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-unpack-plan-'))
process.env.DSH_HANDOFF_STATE_DIR = root

const { unpackPlan } = await import('../index.js')

const archives = path.join(root, 'archives')
await fsp.mkdir(archives, { recursive: true })
const newer = path.join(archives, 'bundle-new.zip')
const older = path.join(archives, 'bundle-old.zip')
await fsp.writeFile(newer, Buffer.alloc(2048, 1))
await fsp.writeFile(older, Buffer.alloc(1024, 2))
await fsp.utimes(newer, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
await fsp.utimes(older, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))

// Finished packs are offered; failures and vanished files are not.
await fsp.writeFile(path.join(root, 'progress-session-a.json'), JSON.stringify({ phase: 'done', archive: newer, title: '使用ADB检查应用包安装' }))
await fsp.writeFile(path.join(root, 'progress-session-b.json'), JSON.stringify({ phase: 'done', archive: older }))
await fsp.writeFile(path.join(root, 'progress-session-c.json'), JSON.stringify({ phase: 'compress', archive: path.join(archives, 'still-running.zip') }))
await fsp.writeFile(path.join(root, 'progress-session-d.json'), JSON.stringify({ phase: 'done', archive: path.join(archives, 'deleted.zip') }))
// The same archive recorded twice must appear once.
await fsp.writeFile(path.join(root, 'progress-session-e.json'), JSON.stringify({ phase: 'done', archive: newer }))

const result = await unpackPlan('session-a')
const { plan } = result

assert.equal(plan.recents.length, 2, `expected two usable archives, got ${plan.recents.map(item => item.name).join(',')}`)
assert.equal(plan.recents[0].archive, newer, 'the newest archive comes first')
assert.equal(plan.recents[0].name, 'bundle-new.zip')
assert.equal(plan.recents[0].size, 2048)
// The pack recorded its title; the dialog suggests it as the conversation name.
assert.equal(plan.recents[0].title, '使用ADB检查应用包安装', 'the packed title comes from the progress file')
assert.equal(plan.title, '使用ADB检查应用包安装', 'and becomes the suggested name')
assert.equal(plan.recents[1].title, 'bundle-old', 'a pack without a recorded title falls back to its file name')
assert.ok(!plan.recents.some(item => item.name === 'still-running.zip'), 'unfinished packs are not offered')
assert.ok(!plan.recents.some(item => item.name === 'deleted.zip'), 'missing files are not offered')
console.log('ok   only finished, still-present archives are listed, newest first')

assert.equal(plan.archive, newer, 'the newest archive is preselected')
assert.equal(plan.target, path.join(archives, 'handoff-使用ADB检查应用包安装'), 'the default target is named after the conversation and sits next to the archive')
assert.ok(typeof plan.progressFile === 'string' && plan.progressFile.includes('progress-session-a'), 'the dialog gets its own progress file')
console.log('ok   defaults point at the newest archive and a sibling folder')

assert.equal(result.planFile, path.join(root, 'unpack-plan-session-a.json'))
const written = JSON.parse(await fsp.readFile(result.planFile, 'utf8'))
assert.equal(written.archive, plan.archive)
console.log('ok   the plan is written for the Client to read')

// An empty state directory still produces a usable dialog.
const empty = path.join(root, 'empty-state')
await fsp.mkdir(empty, { recursive: true })
process.env.DSH_HANDOFF_STATE_DIR = empty
const bare = await unpackPlan('session-z')
assert.equal(bare.plan.recents.length, 0)
assert.equal(bare.plan.archive, '')
assert.equal(bare.plan.title, '')
assert.ok(bare.plan.target.length > 0, 'a target suggestion still exists')
console.log('ok   an empty state directory yields an empty but usable form')

delete process.env.DSH_HANDOFF_STATE_DIR
await fsp.rm(root, { recursive: true, force: true })
console.log('\nALL PASS')
