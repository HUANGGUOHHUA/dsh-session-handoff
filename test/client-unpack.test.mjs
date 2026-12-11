import assert from 'node:assert/strict'

/**
 * The unpack dialog: recent archives, editable target, optional overwrite, and
 * the exact command it sends. Browser half only; the Host is stubbed.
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
const plugin = loaded[0].factory(name => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected import ${name}`)
})

const UNPACK_PLAN = {
  recents: [
    { archive: 'F:\\back\\one.zip', name: 'one.zip', size: 1024 * 1024, modifiedAt: 1764540000000, title: '使用ADB检查应用包安装' },
    { archive: 'D:\\back\\two.zip', name: 'two.zip', size: 2048, modifiedAt: 1764530000000, title: 'two' },
  ],
  archive: 'F:\\back\\one.zip',
  target: 'F:\\back\\handoff-one',
  title: '使用ADB检查应用包安装',
  progressFile: 'C:\\Temp\\dsh-handoff-state\\progress-session-u.json',
}
const UNPACK_PLAN_FILE = 'C:\\Temp\\dsh-handoff-state\\unpack-plan-session-u.json'

const calls = []
const ctx = {
  slots: {
    registrations: [],
    inject(_name, register) { register() },
    register(options, component) { this.registrations.push({ options, component }); return () => {} },
  },
  remote: {
    workspaceFiles: {
      read(_sessionId, file) {
        const payload = file === UNPACK_PLAN.progressFile ? { phase: 'extract', done: 3, total: 10 } : UNPACK_PLAN
        return Promise.resolve({ ok: true, value: { offset: 0, lines: 2, eof: true, text: JSON.stringify(payload) } })
      },
    },
    commands: {
      execute(_sessionId, line) {
        calls.push(line)
        if (line.startsWith('/handoff-unpack-plan')) {
          return Promise.resolve({
            ok: true,
            value: { result: { kind: 'success', text: `解压预览：最近 2 个可用的压缩包\n@@unpack-plan-file: ${UNPACK_PLAN_FILE}` } },
          })
        }
        return Promise.resolve({ ok: true, value: { result: { kind: 'success', text: '已恢复到：F:\\back\\handoff-one' } } })
      },
    },
  },
}

plugin.apply(ctx)
const [packReg, unpackReg, overlayReg] = ctx.slots.registrations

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
const collect = (node, predicate) => {
  const found = []
  walk(node, (entry) => { if (entry && typeof entry === 'object' && predicate(entry)) found.push(entry) })
  return found
}

// The pack action must still exist and stay untouched by the new one.
assert.equal(packReg.options.id, 'handoff')
assert.equal(unpackReg.options.id, 'handoff-unpack')

// Opening unpack asks the Host for the plan, then renders the form.
await render(unpackReg.component({ sessionId: 'session-u' })).props.onClick()
assert.equal(calls[0], '/handoff-unpack-plan', `unexpected first call ${calls[0]}`)

let dialog = render(overlayReg.component({}))
assert.ok(dialog, 'the unpack dialog must open')
const inputs = collect(dialog, node => node.type === 'input')
assert.equal(inputs.length, 4, 'archive, target, conversation name and the overwrite checkbox')

const [archiveInput, targetInput, titleInput, forceInput] = inputs
assert.equal(archiveInput.props.value, UNPACK_PLAN.archive)
assert.equal(targetInput.props.value, UNPACK_PLAN.target)
assert.equal(titleInput.props.value, UNPACK_PLAN.title, 'the archived title is suggested')
assert.equal(forceInput.props.type, 'checkbox')
assert.equal(forceInput.props.checked, false, 'overwrite is off by default')

const dialogText = textOf(dialog)
assert.ok(dialogText.includes('one.zip'), 'recent archives must be listed')
assert.ok(dialogText.includes('two.zip'))
assert.ok(!dialogText.includes('开始打包'), 'the pack confirm must not appear in unpack mode')

// Picking a recent archive fills the field.
const recentButtons = collect(dialog, node => node.type === 'button' && textOf(node).includes('two.zip'))
assert.equal(recentButtons.length, 1)
recentButtons[0].props.onClick()
dialog = render(overlayReg.component({}))
assert.equal(collect(dialog, node => node.type === 'input')[0].props.value, 'D:\\back\\two.zip')
console.log('ok   the dialog lists recent archives and picking one fills the field')

// An empty target blocks the confirm.
collect(dialog, node => node.type === 'input')[1].props.onChange({ target: { value: '   ' } })
dialog = render(overlayReg.component({}))
const blocked = collect(dialog, node => node.type === 'button' && textOf(node).includes('开始解压'))[0]
assert.equal(blocked.props.disabled, true, 'an empty target must block unpack')
collect(dialog, node => node.type === 'input')[1].props.onChange({ target: { value: 'F:\\back\\dest' } })
console.log('ok   an empty target disables the start button')

// Confirm sends exactly the shown archive and target, without --force.
dialog = render(overlayReg.component({}))
const start = collect(dialog, node => node.type === 'button' && textOf(node).includes('开始解压'))[0]
assert.equal(start.props.disabled, false)
await start.props.onClick()
const command = calls[calls.length - 1]
assert.equal(command, '/handoff-unpack "D:\\back\\two.zip" "F:\\back\\dest" --title "two"', command)
console.log('ok   confirm sends the shown archive and target')

// Ticking overwrite turns into --force.
await render(unpackReg.component({ sessionId: 'session-u' })).props.onClick()
dialog = render(overlayReg.component({}))
collect(dialog, node => node.type === 'input')[3].props.onChange({ target: { checked: true } })
dialog = render(overlayReg.component({}))
const startForce = collect(dialog, node => node.type === 'button' && textOf(node).includes('开始解压'))[0]
await startForce.props.onClick()
assert.ok(calls[calls.length - 1].includes(' --force'), calls[calls.length - 1])
assert.ok(calls[calls.length - 1].includes(`--title "${UNPACK_PLAN.title}"`), calls[calls.length - 1])

// Renaming the conversation reaches the command.
await render(unpackReg.component({ sessionId: 'session-u' })).props.onClick()
dialog = render(overlayReg.component({}))
collect(dialog, node => node.type === 'input')[2].props.onChange({ target: { value: '我的 ADB 排查记录' } })
dialog = render(overlayReg.component({}))
const startNamed = collect(dialog, node => node.type === 'button' && textOf(node).includes('开始解压'))[0]
await startNamed.props.onClick()
assert.ok(calls[calls.length - 1].includes('--title "我的 ADB 排查记录"'), calls[calls.length - 1])

// An empty name keeps the archived title, so no --title is sent.
await render(unpackReg.component({ sessionId: 'session-u' })).props.onClick()
dialog = render(overlayReg.component({}))
collect(dialog, node => node.type === 'input')[2].props.onChange({ target: { value: '   ' } })
dialog = render(overlayReg.component({}))
const startBlank = collect(dialog, node => node.type === 'button' && textOf(node).includes('开始解压'))[0]
await startBlank.props.onClick()
assert.ok(!calls[calls.length - 1].includes('--title'), calls[calls.length - 1])
console.log('ok   the overwrite box adds --force')
console.log('ok   a custom conversation name reaches the command')
console.log('ok   a blank name sends no --title and keeps the archived one')

globalThis.window = undefined
console.log('\nALL PASS')
