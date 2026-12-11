import assert from 'node:assert/strict'

/**
 * Smoke test for the browser half without a browser: the module loader stub
 * captures the factory, a minimal React stand-in records the element tree, and
 * the Host RPC is a stub that answers the plan and pack commands.
 */

const loaded = []
globalThis.window = {
  __ModuleLoader__: {
    load: definition => loaded.push(definition),
  },
}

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
assert.equal(loaded.length, 1, 'module loader must receive exactly one definition')
const definition = loaded[0]
assert.equal(definition.id, 'dsh-session-handoff')

const requireStub = (name) => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected import ${name}`)
}

const plugin = definition.factory(requireStub)
assert.deepEqual(plugin.inject, ['slots', 'remote', 'remote.commands', 'remote.workspaceFiles'], 'every remote namespace touched must be declared: Cordis throws otherwise')

const PLAN_FILE = 'C:\\Users\\me\\AppData\\Local\\Temp\\dsh-handoff-state\\plan-session-a.json'
const PROGRESS = { phase: 'compress', done: 104857600, total: 209715200, percent: 50, text: '写入压缩包' }

const PLAN = {
  destination: 'C:\\Users\\me\\Downloads\\dsh-handoff-demo-20261206-160000.zip',
  workspace: 'D:\\proj',
  title: '演示',
  engine: '7-Zip',
  level: 'store',
  folders: [
    { path: 'src', files: 400, bytes: 209715200 },
    { path: 'docs', files: 2, bytes: 3072 },
  ],
  rootFiles: 3,
  totals: { files: 405, bytes: 209718272 },
  freeBytes: 100 * 1024 * 1024 * 1024,
  progressFile: 'C:\\Users\\me\\AppData\\Local\\Temp\\dsh-handoff-state\\progress-session-a.json',
  includeGit: false,
  all: false,
}

let progressPayload = null
const calls = []
const packGate = { pending: false, resolve: null }
const ctx = {
  slots: {
    injected: [],
    registrations: [],
    inject(name, register) { this.injected.push(name); register() },
    register(options, component) { this.registrations.push({ options, component }); return () => {} },
  },
  remote: {
    workspaceFiles: {
      reads: [],
      read(sessionId, file) {
        this.reads.push({ sessionId, file })
        const payload = file === PLAN.progressFile ? (progressPayload ?? PROGRESS) : PLAN
        // Mirror the real wire shape: a RemoteResult envelope around the page.
        return Promise.resolve({
          ok: true,
          value: { offset: 0, lines: String(JSON.stringify(payload, undefined, 1)).split('\n').length, eof: true, text: JSON.stringify(payload, undefined, 1) },
        })
      },
    },
    commands: {
      execute(sessionId, line) {
        calls.push({ sessionId, line })
        if (line.startsWith('/handoff-plan --inline')) {
          return Promise.resolve({ ok: true, value: { result: { kind: 'success', text: JSON.stringify(PLAN) } } })
        }
        if (line.startsWith('/handoff-plan')) {
          return Promise.resolve({
            ok: true,
            value: { result: { kind: 'success', text: `打包预览：2 个文件夹 / 405 个文件 / 200 MB\n@@plan-file: ${PLAN_FILE}` } },
          })
        }
        if (packGate.pending) return new Promise(resolve => { packGate.resolve = resolve })
        return Promise.resolve({ ok: true, value: { result: { kind: 'success', text: '已打包：ok；工作区 405 个文件' } } })
      },
    },
  },
}

plugin.apply(ctx)

assert.deepEqual(ctx.slots.injected, ['conversation.session.header.actions', 'shell.overlay'])
assert.equal(ctx.slots.registrations.length, 3, 'two header actions and one dialog')
const [buttonReg, unpackReg, overlayReg] = ctx.slots.registrations
assert.equal(buttonReg.options.name, 'conversation.session.header.actions')
assert.equal(buttonReg.options.id, 'handoff')
assert.equal(unpackReg.options.name, 'conversation.session.header.actions')
assert.equal(unpackReg.options.id, 'handoff-unpack', 'the unpack action needs its own cell id')
assert.equal(unpackReg.options.order, 1, 'and sits right after the pack action')
assert.equal(overlayReg.options.name, 'shell.overlay')
assert.equal(overlayReg.options.id, 'handoff.dialog')
assert.ok(!ctx.slots.injected.includes('conversation.header.leading'), 'the seat that stayed invisible is gone')

/** Resolve function components the way React would. */
const render = (element) => {
  let node = element
  for (let depth = 0; depth < 8 && node && typeof node.type === 'function'; depth += 1) {
    node = node.type(node.props)
  }
  return node
}

/** Depth-first walk over the recorded tree, including text children. */
const walk = (node, visit) => {
  if (node === null || node === undefined) return
  if (typeof node === 'string') {
    visit(node)
    return
  }
  if (typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node.type === 'function') {
    walk(node.type(node.props), visit)
    return
  }
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

const textOf = (node) => {
  const parts = []
  walk(node, (entry) => {
    if (typeof entry === 'string') parts.push(entry)
  })
  return parts.join(' ')
}

// Closed dialog: the overlay must render nothing.
const overlay = overlayReg.component
assert.equal(render(overlay({})), null, 'the overlay renders nothing while the dialog is closed')

// Button: disabled without a Session, enabled with one.
const closedButton = render(buttonReg.component({}))
assert.equal(closedButton.type, 'button')
assert.equal(closedButton.props.disabled, true)
assert.equal(render(buttonReg.component({ sessionId: 'session-a' })).props.disabled, false)

// Clicking asks the Host for a plan instead of packing straight away.
const button = render(buttonReg.component({ sessionId: 'session-a' }))
await button.props.onClick()
assert.equal(calls.length, 1, 'one plan call, no pack yet')
assert.equal(calls[0].line, '/handoff-plan')
assert.equal(ctx.remote.workspaceFiles.reads.length, 1, 'the plan file is read from the Host, not from the transcript')
assert.equal(ctx.remote.workspaceFiles.reads[0].file, PLAN_FILE)

// The confirmation dialog now carries destination, folder paths and a confirm button.
const dialog = render(overlay({}))
assert.ok(dialog, 'the dialog must open after the plan arrives')
const dialogText = textOf(dialog)
assert.ok(dialogText.includes('src/'), 'folder path missing')
assert.ok(dialogText.includes('docs/'), 'second folder path missing')
assert.ok(!dialogText.includes('file0.bin'), 'individual file names must not be listed')
assert.ok(dialogText.includes('405'), 'totals missing')
assert.ok(dialogText.includes('7-Zip'), 'engine missing')

const collect = (node, predicate) => {
  const found = []
  walk(node, (entry) => { if (predicate(entry)) found.push(entry) })
  return found
}
const inputs = collect(dialog, node => node.type === 'input')
assert.equal(inputs.length, 1, 'the destination must be an editable field')
assert.equal(inputs[0].props.value, PLAN.destination, 'prefilled with the Host default')

// A broken path blocks the confirm and explains why.
inputs[0].props.onChange({ target: { value: 'bad<path>.zip' } })
const blockedDialog = render(overlay({}))
const blockedText = textOf(blockedDialog)
assert.ok(blockedText.includes('不能有'), `a bad path must be explained: ${blockedText}`)
const blockedConfirm = collect(blockedDialog, node => node.type === 'button' && textOf(node).includes('确定'))[0]
assert.equal(blockedConfirm.props.disabled, true, 'a broken path must disable the confirm button')

// A user-chosen folder wins, and a missing .zip suffix is added.
const chosen = 'D:\\backup\\mine'
collect(render(overlay({})), node => node.type === 'input')[0].props.onChange({ target: { value: chosen } })

const readyDialog = render(overlay({}))
const readyInput = collect(readyDialog, node => node.type === 'input')[0]
assert.equal(readyInput.props.value, chosen, 'the field keeps the typed value')
const confirmButton = collect(readyDialog, node => node.type === 'button' && textOf(node).includes('确定'))[0]
assert.ok(confirmButton, 'confirm button missing')
assert.equal(confirmButton.props.disabled, false, 'a valid path enables the confirm button')

await confirmButton.props.onClick()
assert.equal(calls.length, 2, 'confirm triggers the pack')
assert.ok(calls[1].line.startsWith('/handoff-pack --file '), calls[1].line)
assert.ok(calls[1].line.includes('D:\\backup\\mine.zip'), `the typed destination must be used: ${calls[1].line}`)

// A bare folder (here a drive root) means "save inside it": the generated file
// name is appended instead of producing a `.zip` next to the drive letter. This
// is the case that used to fail with EPERM mkdir 'F:\'.
await button.props.onClick()
const folderDialog = render(overlay({}))
collect(folderDialog, node => node.type === 'input')[0].props.onChange({ target: { value: 'F:\\' } })
const folderReady = render(overlay({}))
const folderConfirm = collect(folderReady, node => node.type === 'button' && textOf(node).includes('确定'))[0]
await folderConfirm.props.onClick()
const folderCall = calls[calls.length - 1]
assert.ok(folderCall.line.includes('F:\\dsh-handoff-demo-20261206-160000.zip'), `a folder must receive the generated name: ${folderCall.line}`)
assert.ok(!folderCall.line.includes('F:\\.zip'), 'a drive root must never become a .zip file')

console.log('ok   button asks for a plan, dialog lists folders only, confirm packs the shown destination')
// A pending pack lets the running dialog be inspected with live progress: the
// Client polls the Host's progress file, which is where real percentages come from.
packGate.pending = true
await button.props.onClick()
const runningDialog = render(overlay({}))
const confirmAgain = (() => {
  const found = []
  walk(runningDialog, (node) => { if (node.type === 'button') found.push(node) })
  return found.find(node => textOf(node).includes('确定'))
})()
assert.ok(confirmAgain, 'confirm button must be present again')
const packPromise = confirmAgain.props.onClick()

await new Promise(resolve => setTimeout(resolve, 1200))

const progressDialog = render(overlay({}))
const bars = []
walk(progressDialog, (node) => {
  if (node.props && node.props.role === 'progressbar') bars.push(node)
})
assert.equal(bars.length, 1, 'the running dialog must show one progress bar')
assert.equal(bars[0].props['aria-valuenow'], 50, 'the bar must follow the Host percentage')
const fill = (() => {
  let found = null
  walk(progressDialog, (node) => {
    if (node.props && node.props.style && typeof node.props.style.width === 'string' && node.props.style.width.endsWith('%')) found = node
  })
  return found
})()
assert.ok(fill, 'a determinate bar needs a percentage width')
assert.equal(fill.props.style.width, '50%')
const progressText = textOf(progressDialog)
assert.ok(progressText.includes('50%'), `percentage must be visible: ${progressText}`)
assert.ok(progressText.includes('100.0 MB') || progressText.includes('100 MB'), 'written bytes must be visible')

packGate.resolve({ ok: true, value: { result: { kind: 'success', text: '已打包：ok' } } })
await packPromise
const finished = render(overlay({}))
assert.ok(textOf(finished).includes('打包完成'), 'the dialog reports completion')

console.log('ok   running dialog shows a determinate bar driven by the Host progress file')
console.log('\nALL PASS')

