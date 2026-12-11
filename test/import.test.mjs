import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { importArchivedConversation } from '../index.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-import-'))
const target = path.join(root, 'restored-project')
await fsp.mkdir(path.join(target, '.dsh-handoff', 'conversation'), { recursive: true })

const archive = {
  id: 'session-old',
  title: '旧对话',
  cwd: 'D:\\old\\place',
  createdAt: 1700000000000,
  events: [
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一句' }] } },
    { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '第一答' }] }, stream: [] } },
    { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二句' }] } },
  ],
}
await fsp.writeFile(path.join(target, '.dsh-handoff', 'conversation', 'session.json'), JSON.stringify(archive))

function fakeCtx({ workspaces = [] } = {}) {
  const calls = { create: [], append: [], flush: 0, close: 0, attach: [], createWorkspace: [] }
  const ctx = {
    sessionPersistence: {
      statHeaders: [],
      async stat(id) {
        const next = ctx.sessionPersistence.statHeaders.shift()
        if (next instanceof Error) throw next
        return next ?? { header: { version: 4 } }
      },
      async create(header) {
        calls.create.push(header)
        return {
          async append(events) { calls.append.push(...events) },
          async flush() { calls.flush += 1 },
          async close() { calls.close += 1 },
        }
      },
    },
    workspaceRegistry: {
      list: () => workspaces,
      async create(p) {
        calls.createWorkspace.push(p)
        const workspace = {
          path: p,
          async attachSession(id) { calls.attach.push(id) },
        }
        workspaces.push(workspace)
        return workspace
      },
    },
  }
  return { ctx, calls }
}

// Case 1: no workspace for the folder yet — one is created and the Session attached.
const { ctx, calls } = fakeCtx()
const result = await importArchivedConversation(ctx, target)

assert.equal(result.imported, true, result.reason)
assert.match(result.id, /^session-[0-9a-f-]{36}$/u, `unexpected id ${result.id}`)
assert.equal(result.turns, 2)

assert.equal(calls.create.length, 1)
const header = calls.create[0]
assert.equal(header.cwd, target, 'the new Session must claim the restored folder as its cwd')
assert.equal(header.id, result.id)
assert.equal(header.version, 4)
assert.equal(header.isSeeded, false)

assert.ok(calls.append.length > 0, 'events must be appended')
assert.equal(calls.append[0].seq, 0, 'event seqs start at zero')
assert.equal(calls.append.filter(event => event.type === 'user/message').length, 2)
assert.equal(calls.append.filter(event => event.type === 'turn/end').length, 2)
assert.equal(calls.flush, 1, 'the log must be flushed')
assert.equal(calls.close, 1, 'the handle must be closed')

assert.deepEqual(calls.createWorkspace, [target], 'the restored folder becomes a workspace')
assert.deepEqual(calls.attach, [result.id], 'the Session is attached to that workspace')
assert.equal(result.workspaceCreated, true)
console.log('ok   import creates a Session under the chosen folder and attaches it')

// Case 1b: the caller may rename the restored conversation.
const namedCtx = fakeCtx()
const named = await importArchivedConversation(namedCtx.ctx, target, { title: '  我的 ADB 排查记录  ' })
assert.equal(named.imported, true)
assert.equal(named.title, '我的 ADB 排查记录', 'the requested name is trimmed and used')
const titleEvent = namedCtx.calls.append.find(event => event.type === 'session/title')
assert.ok(titleEvent, 'a session/title event is written')
assert.equal(titleEvent.data.title, '我的 ADB 排查记录', 'the new Session carries the requested name')
console.log('ok   a custom conversation name is written into the new Session')

// A blank name falls back to the archived title.
const blankCtx = fakeCtx()
const blank = await importArchivedConversation(blankCtx.ctx, target, { title: '   ' })
assert.equal(blank.title, '旧对话', 'a blank override keeps the archived title')
console.log('ok   a blank name keeps the archived title')

// The new Session copies the format version this DSH accepts, so a future
// upgrade that bumps the log format does not need a plugin update.
const versioned = fakeCtx()
versioned.ctx.sessionPersistence.statHeaders.push({ header: { version: 7 } })
const copied = await importArchivedConversation(versioned.ctx, target, { sessionId: 'session-asker' })
assert.equal(copied.imported, true)
assert.equal(versioned.calls.create[0].version, 7, 'the stored header version must be reused')

// Without a stored header the documented fallback stays in place.
const fallback = fakeCtx()
fallback.ctx.sessionPersistence.statHeaders.push(new Error('no such session'))
await importArchivedConversation(fallback.ctx, target, { sessionId: 'missing' })
assert.equal(fallback.calls.create[0].version, 4, 'the fallback version is used when the header is unreadable')
console.log('ok   the Session log version follows the running DSH')

// Case 2: a workspace already covers the folder — reuse it, do not create another.
const existing = { path: target, async attachSession(id) { this.attached = id } }
const second = fakeCtx({ workspaces: [existing] })
const again = await importArchivedConversation(second.ctx, target)
assert.equal(again.imported, true)
assert.deepEqual(second.calls.createWorkspace, [], 'an existing workspace must be reused')
assert.equal(existing.attached, again.id)
assert.notEqual(again.id, result.id, 'each import gets its own Session id')
console.log('ok   an existing workspace is reused instead of duplicated')

// Case 3: no archived conversation → nothing is created.
const bare = path.join(root, 'empty')
await fsp.mkdir(bare, { recursive: true })
const third = fakeCtx()
const skipped = await importArchivedConversation(third.ctx, bare)
assert.equal(skipped.imported, false)
assert.equal(third.calls.create.length, 0, 'no Session is created without an archive')
console.log('ok   a pack without conversation data imports nothing')

// Case 4: the writer fails — the error surfaces instead of a silent half-import.
const failing = {
  sessionPersistence: {
    async create() {
      return {
        async append() { throw new Error('append rejected: invalid seed') },
        async flush() {},
        async close() {},
      }
    },
  },
  workspaceRegistry: { list: () => [], async create() { throw new Error('unreachable') } },
}
await assert.rejects(() => importArchivedConversation(failing, target), /append rejected/u)
console.log('ok   a rejected append fails loudly')

await fsp.rm(root, { recursive: true, force: true })
console.log('\nALL PASS')
