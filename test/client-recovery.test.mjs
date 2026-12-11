import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * A failed command call must not hide a pack the Host finished anyway. This is
 * the page-reconnect case: the dialog cannot know, so it keeps watching the
 * progress file and switches to "done" when the Host says so.
 */

const loaded = []
globalThis.window = { __ModuleLoader__: { load: definition => loaded.push(definition) } }

// The bundle picks Chinese or English labels from navigator.language, and every
// assertion below is written against the Chinese labels. Pin the language so a
// CI machine with an en-US locale cannot change what is being rendered.
Object.defineProperty(globalThis, 'navigator', {
  value: { language: 'zh-CN' },
  configurable: true,
})

const fakeReact = {
  Fragment: Symbol('Fragment'),
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: initial => [initial, () => {}],
  useEffect: () => {},
}

await import('../client.js')
const definition = loaded[0]
const plugin = definition.factory(name => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected import ${name}`)
})

const PLAN = {
  destination: 'C:\\Users\\me\\Downloads\\dsh-handoff-demo.zip',
  workspace: 'D:\\proj',
  title: '演示',
  engine: '7-Zip',
  level: 'fast',
  folders: [{ path: 'src', files: 3, bytes: 300 }],
  rootFiles: 0,
  totals: { files: 3, bytes: 300 },
  freeBytes: 1024 * 1024 * 1024,
  progressFile: 'C:\\Temp\\dsh-handoff-state\\progress-session-a.json',
}
const PLAN_FILE = 'C:\\Temp\\dsh-handoff-state\\plan-session-a.json'

let progressPayload = { phase: 'scan', done: 0, total: null }
const calls = []

const slots = {
  registrations: [],
  inject(_name, register) { register() },
  register(options, component) {
    this.registrations.push({ options, component })
    return () => {}
  },
}

const ctx = {
  slots,
  remote: {
    workspaceFiles: {
      read(_sessionId, file) {
        const payload = file === PLAN.progressFile ? progressPayload : PLAN
        return Promise.resolve({ ok: true, value: { offset: 0, lines: 2, eof: true, text: JSON.stringify(payload) } })
      },
    },
    commands: {
      execute(_sessionId, line) {
        calls.push(line)
        if (line.startsWith('/handoff-plan')) {
          return Promise.resolve({
            ok: true,
            value: { result: { kind: 'success', text: `打包预览：1 个文件夹\n@@plan-file: ${PLAN_FILE}` } },
          })
        }
        return Promise.reject(new Error('connection lost'))
      },
    },
  },
}

plugin.apply(ctx)
const [buttonReg, , overlayReg] = slots.registrations

const render = (element) => {
  let node = element
  for (let depth = 0; depth < 8 && node && typeof node.type === 'function'; depth += 1) node = node.type(node.props)
  return node
}
const walk = (node, visit) => {
  if (node === null || node === undefined) return
  if (typeof node === 'string') return visit(node)
  if (typeof node !== 'object') return
  if (Array.isArray(node)) return node.forEach(child => walk(child, visit))
  if (typeof node.type === 'function') return walk(node.type(node.props), visit)
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}
const textOf = (node) => {
  const parts = []
  walk(node, (entry) => { if (typeof entry === 'string') parts.push(entry) })
  return parts.join(' ')
}

await render(buttonReg.component({ sessionId: 'session-a' })).props.onClick()
const dialog = render(overlayReg.component({}))
assert.ok(dialog, 'the dialog opens after the plan')

const buttons = []
walk(dialog, (node) => { if (node.type === 'button') buttons.push(node) })
const confirm = buttons.find(node => textOf(node).includes('确定'))
assert.ok(confirm, 'the confirm button exists')

await confirm.props.onClick()

const errored = render(overlayReg.component({}))
const erroredText = textOf(errored)
assert.ok(erroredText.includes('打包失败'), `the failure must be shown: ${erroredText.slice(0, 120)}`)
assert.ok(erroredText.includes('仍在打包') || erroredText.includes('may still be packing'), 'the dialog must admit the pack may still run')
console.log('ok   a dropped connection is reported and the pack is not declared lost')

progressPayload = { phase: 'done', done: 300, total: 300, percent: 100, archive: 'F:\\out\\done.zip' }
await new Promise(resolve => setTimeout(resolve, 1200))

const settled = render(overlayReg.component({}))
const settledText = textOf(settled)
assert.ok(settledText.includes('打包完成'), `the finished pack must be reported: ${settledText.slice(0, 160)}`)
assert.ok(settledText.includes('F:\\out\\done.zip'), 'the archive path comes from the progress file')
console.log('ok   the still-running watcher reports a pack that finished after the call failed')

globalThis.window = undefined
console.log('\nALL PASS')
