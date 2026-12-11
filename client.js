/**
 * Browser half of 「对话与工作区打包」.
 *
 * Two seats, one shared store:
 *  - `conversation.session.header.actions` — the title-adjacent 打包 button;
 *  - `shell.overlay` — the confirmation / progress dialog.
 *
 * Only the React surface documented for client bundles is used
 * (`createElement`, `useState`, `useEffect`); every style is inline so a
 * header control never depends on a stylesheet surviving a reload.
 * @module dsh-session-handoff/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-handoff',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const zh = (() => {
      try {
        return String((typeof navigator === 'object' && navigator !== null && navigator.language) || '')
          .toLowerCase().startsWith('zh')
      } catch {
        return false
      }
    })()
    const T = zh
      ? {
        label: '打包',
        unpackLabel: '解压',
        unpackTitle: '解压压缩包并还原对话',
        archiveLabel: '压缩包',
        recentsLabel: '最近打包',
        targetLabel: '恢复到',
        titleLabel: '对话名称',
        titleHint: '还原出来的对话在侧栏显示这个名字；留空则沿用存档里的标题。',
        titleKeep: '（沿用存档里的标题）',
        unpackHint: '目标目录里已有的同名文件默认跳过，勾选下面才会覆盖。',
        forceLabel: '覆盖已存在的同名文件',
        startUnpack: '开始解压',
        extracting: '解压中',
        restoringSession: '还原会话',
        unpackDone: '解压完成',
        unpackPlanning: '正在查找最近的压缩包…',
        title: '打包当前对话与工作区',
        planning: '正在统计工作区…',
        dialogTitle: '打包当前对话与工作区',
        savingTo: '将保存到',
        pickFolder: '保存位置（可以修改）',
        needPath: '请填写保存路径',
        badPath: '路径里不能有 < > " | ? * 这些字符',
        defaultPath: '用默认位置',
        pathHint: '直接改上面的完整路径即可；文件夹不存在会自动创建，文件名以 .zip 结尾。',
        folders: '将打包的文件夹',
        rootFiles: '根目录文件',
        total: '合计',
        engine: '压缩引擎',
        free: '目标磁盘剩余',
        cancel: '取消',
        confirm: '确定并开始',
        running: '正在打包…',
        elapsed: '已用',
        runningHint: '大工作区可能要几分钟到几十分钟；结果也会写进对话。',
        scanning: '正在统计工作区 · 已扫描',
        writing: '正在写入压缩包',
        done: '打包完成',
        failed: '打包失败',
        close: '关闭',
        noSession: '请先打开一个会话',
        noFolders: '（工作区里没有可打包的子文件夹）',
        stillRunning: '连接中断了，但宿主可能仍在打包；完成情况会显示在对话里。',
        files: '个文件',
      }
      : {
        label: 'Pack',
        unpackLabel: 'Unpack',
        unpackTitle: 'Unpack an archive and restore its conversation',
        archiveLabel: 'Archive',
        recentsLabel: 'Recent packs',
        targetLabel: 'Restore into',
        titleLabel: 'Conversation name',
        titleHint: 'How the restored conversation appears in the sidebar; leave empty to keep the archived title.',
        titleKeep: '(keep the archived title)',
        unpackHint: 'Files already in the target are skipped unless you tick the box below.',
        forceLabel: 'Overwrite files that already exist',
        startUnpack: 'Start unpacking',
        extracting: 'Extracting',
        restoringSession: 'Restoring the conversation',
        unpackDone: 'Unpack finished',
        unpackPlanning: 'Looking for recent archives…',
        title: 'Pack this conversation and its workspace',
        planning: 'Measuring the workspace…',
        dialogTitle: 'Pack this conversation and its workspace',
        savingTo: 'Saved to',
        pickFolder: 'Save location (editable)',
        needPath: 'Enter a save path',
        badPath: 'A path cannot contain < > " | ? *',
        defaultPath: 'Use default',
        pathHint: 'Edit the full path above; missing folders are created, and the file name ends with .zip.',
        folders: 'Folders to pack',
        rootFiles: 'Root files',
        total: 'Total',
        engine: 'Engine',
        free: 'Free space',
        cancel: 'Cancel',
        confirm: 'Start packing',
        running: 'Packing…',
        elapsed: 'elapsed',
        runningHint: 'A large workspace can take minutes; the result is also written into the transcript.',
        scanning: 'Scanning ·',
        writing: 'Writing archive',
        done: 'Pack finished',
        failed: 'Pack failed',
        close: 'Close',
        noSession: 'Open a session first',
        noFolders: '(no sub-folders to pack)',
        stillRunning: 'The connection dropped, but the Host may still be packing; the transcript will show the result.',
        files: 'files',
      }

    // The dialog paints its own opaque surface, so it uses fixed colours with a
    // guaranteed contrast ratio instead of theme tokens whose values are unknown.
    const FONT_MONO = 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace'
    const LINE = '#e5e7eb'
    const LABEL = '#111827'
    const MUTED = '#4b5563'
    const BRAND = '#1d4ed8'
    const SURFACE = '#ffffff'

    /** Bytes as a short human string. */
    function size(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return `${value} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let scaled = value / 1024
      let unit = 0
      while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024
        unit += 1
      }
      return `${scaled >= 100 ? Math.round(scaled) : scaled.toFixed(1)} ${units[unit]}`
    }

    function clock(ms) {
      const total = Math.max(0, Math.round(ms / 1000))
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    }

    /* ------------------------------------------------------------------ store */

    const CLOSED = { phase: 'closed', mode: 'pack', plan: null, unpack: null, message: '', startedAt: 0, sessionId: undefined, progress: null, destination: '' }
    const store = { state: CLOSED, listeners: new Set() }

    function publish(patch) {
      store.state = { ...store.state, ...patch }
      for (const listener of [...store.listeners]) listener(store.state)
    }

    function useDialog() {
      const [state, setState] = React.useState(store.state)
      React.useEffect(() => {
        const listener = next => setState(next)
        store.listeners.add(listener)
        listener(store.state)
        return () => { store.listeners.delete(listener) }
      }, [])
      return state
    }

    /* ------------------------------------------------------------- transport */

    /** Read the Client-side commands remote, tolerating either service shape. */
    function commandsRemote(ctx) {
      try {
        const direct = ctx && ctx.remote && ctx.remote.commands
        if (direct && typeof direct.execute === 'function') return direct
      } catch {
        // undeclared or not ready yet
      }
      return undefined
    }

    /** The Client-side workspace-files remote, used to read the plan/progress files. */
    function filesRemote(ctx) {
      try {
        const direct = ctx && ctx.remote && ctx.remote.workspaceFiles
        if (direct && typeof direct.read === 'function') return direct
      } catch {
        // undeclared or not ready yet
      }
      return undefined
    }

    /** Read and parse one JSON file the Host wrote outside the workspace. */
    async function readJsonFile(ctx, sessionId, file) {
      const files = filesRemote(ctx)
      if (files === undefined) throw new Error('workspace files remote unavailable')
      const controller = new AbortController()
      let collected = ''
      let offset = 0
      for (let page = 0; page < 20; page += 1) {
        // The page length is the Host's own cap, so no `limit` travels.
        const result = await files.read(sessionId, file, { offset }, controller.signal)
        if (!result || result.ok !== true) {
          const reason = result && result.error
            ? `${result.error.code}: ${result.error.message}`
            : 'read refused'
          throw new Error(`无法读取 ${file}（${reason}）`)
        }
        // Remote calls answer with a result envelope; the page itself is `value`.
        const body = result.value ?? result
        if (typeof body.text !== 'string') throw new Error(`读取 ${file} 没有返回文本`)
        collected += body.text
        if (body.eof === true || body.lines === 0) break
        offset = (body.offset ?? offset) + body.lines
      }
      try {
        return JSON.parse(collected)
      } catch {
        throw new Error(`${file} 不是有效的 JSON：${collected.slice(0, 120)}`)
      }
    }

    /** Run one slash command and return its outcome. */
    async function runCommand(ctx, sessionId, line) {
      const commands = commandsRemote(ctx)
      if (commands === undefined) throw new Error('commands remote unavailable')
      const result = await commands.execute(sessionId, line, [])
      if (!result || result.ok !== true) {
        const reason = result && result.error ? `${result.error.code}: ${result.error.message}` : 'command refused'
        throw new Error(reason)
      }
      const outcome = result.value && result.value.result
      if (!outcome) throw new Error(`unknown command: ${line}`)
      if (outcome.kind === 'error') throw new Error(outcome.text)
      return String(outcome.text ?? '')
    }

    /** Quote a path for the command line the Host tokenizes. */
    function quoted(value) {
      return `"${String(value).replace(/"/gu, '')}"`
    }

    /** Ensure a typed destination ends in `.zip`. */
    /** Last path segment, for `C:\a\b.zip` → `b.zip`. */
    function basenameOf(value) {
      const text = String(value ?? '')
      const cut = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'))
      return cut >= 0 ? text.slice(cut + 1) : text
    }

    /**
     * Turn what the user typed into the archive path that will be written.
     * A trailing separator means "save inside this folder", so the generated
     * file name is appended rather than a `.zip` suffix.
     */
    function normalizeDestination(value, plan) {
      const text = String(value ?? '').trim()
      if (text === '') return ''
      const fromPlan = plan && typeof plan.destination === 'string' ? basenameOf(plan.destination) : ''
      const fallback = fromPlan === '' || fromPlan === '.' ? 'dsh-handoff.zip' : fromPlan
      if (/[\\/]$/u.test(text)) return `${text}${fallback}`
      return /\.zip$/iu.test(text) ? text : `${text}.zip`
    }

    /** Why a typed destination is unusable, or `undefined` when it is fine. */
    function pathProblem(value) {
      const text = String(value ?? '').trim()
      if (text === '') return T.needPath
      if (/[<>"|?*]/u.test(text)) return T.badPath
      return undefined
    }

    let pollTimer = 0
    let polling = false

    function stopProgress() {
      if (pollTimer !== 0) {
        clearInterval(pollTimer)
        pollTimer = 0
      }
      polling = false
    }

    /**
     * Watch the Host's progress file while a pack runs. Polling a file keeps the
     * transcript clean: no extra commands, no log rows.
     */
    function startProgress(ctx, sessionId, file) {
      stopProgress()
      if (typeof file !== 'string' || file === '') return
      polling = true
      let misses = 0
      let ticks = 0
      pollTimer = setInterval(async () => {
        if (!polling) return
        ticks += 1
        try {
          const progress = await readJsonFile(ctx, sessionId, file)
          if (!polling) return
          misses = 0
          // The Host writes the outcome here too. When the command call itself
          // failed (page reconnect, gateway restart), the pack may still have
          // finished — trust the file over the broken call.
          if (progress.phase === 'done') {
            stopProgress()
            const archive = typeof progress.archive === 'string' ? progress.archive : ''
            const label = store.state.mode === 'unpack' ? T.unpackDone : T.done
            publish({
              phase: 'done',
              progress,
              message: archive === '' ? label : `${label}：${archive}`,
            })
            return
          }
          publish({ progress })
        } catch {
          // The file appears once the Host starts writing, so a few misses are
          // normal. After that, stop pretending we know the phase.
          misses += 1
          if (polling && misses === 3) publish({ progress: { phase: 'unknown', done: 0, total: null } })
        }
        // Give up watching a failed call after about a minute.
        if (polling && store.state.phase === 'error' && ticks > 75) stopProgress()
      }, 800)
    }

    /* -------------------------------------------------------------- actions */

    async function open(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      publish({ phase: 'planning', plan: null, message: '', startedAt: Date.now(), sessionId })
      try {
        const text = await runCommand(ctx, sessionId, '/handoff-plan')
        const marker = /@@plan-file:[ \t]*(.+?)[ \t]*$/mu.exec(text)
        let plan
        if (marker === null) {
          plan = JSON.parse(text)
        } else {
          try {
            plan = await readJsonFile(ctx, sessionId, marker[1].trim())
          } catch {
            // Some builds may refuse file reads outside the workspace; ask the
            // Host to answer inline instead of failing the whole dialog.
            plan = JSON.parse(await runCommand(ctx, sessionId, '/handoff-plan --inline'))
          }
        }
        publish({ phase: 'confirm', plan, message: '', progress: null, destination: plan.destination ?? '' })
      } catch (error) {
        publish({ phase: 'error', message: error?.message ?? String(error) })
      }
    }

    async function confirm(ctx) {
      const { sessionId, plan } = store.state
      if (plan === null || typeof sessionId !== 'string') return
      const destination = normalizeDestination(store.state.destination, plan)
      if (pathProblem(store.state.destination) !== undefined) return
      publish({ phase: 'running', message: '', startedAt: Date.now(), progress: { phase: 'scan', done: 0, total: null }, destination })
      startProgress(ctx, sessionId, plan.progressFile)
      try {
        const line = `/handoff-pack --file ${quoted(destination)}`
        const text = await runCommand(ctx, sessionId, line)
        publish({ phase: 'done', message: text })
        stopProgress()
      } catch (error) {
        // The call failed, but the Host may still be packing. Keep watching the
        // progress file so a finished archive is still reported.
        publish({
          phase: 'error',
          message: `${error?.message ?? String(error)}\n${T.stillRunning}`,
        })
      }
    }

    function close() {
      stopProgress()
      publish({ ...CLOSED })
    }

    /** Change one field of the unpack form. */
    function patchUnpack(patch) {
      const current = store.state.unpack
      if (current === null) return
      publish({ unpack: { ...current, ...patch } })
    }

    /** Open the dialog in unpack mode with the Host's recent-archive list. */
    async function openUnpack(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      publish({ ...CLOSED, phase: 'planning', mode: 'unpack', startedAt: Date.now(), sessionId })
      try {
        const text = await runCommand(ctx, sessionId, '/handoff-unpack-plan')
        const marker = /@@unpack-plan-file:[ \t]*(.+?)[ \t]*$/mu.exec(text)
        let plan
        if (marker === null) {
          plan = JSON.parse(text)
        } else {
          try {
            plan = await readJsonFile(ctx, sessionId, marker[1].trim())
          } catch {
            plan = JSON.parse(await runCommand(ctx, sessionId, '/handoff-unpack-plan --inline'))
          }
        }
        publish({
          phase: 'confirm',
          unpack: {
            archive: typeof plan.archive === 'string' ? plan.archive : '',
            target: typeof plan.target === 'string' ? plan.target : '',
            title: typeof plan.title === 'string' ? plan.title : '',
            force: false,
            recents: Array.isArray(plan.recents) ? plan.recents : [],
            progressFile: typeof plan.progressFile === 'string' ? plan.progressFile : '',
          },
          message: '',
          progress: null,
        })
      } catch (error) {
        publish({ phase: 'error', message: error?.message ?? String(error) })
      }
    }

    /** Run the restore described by the unpack form. */
    async function confirmUnpack(ctx) {
      const { sessionId, unpack } = store.state
      if (unpack === null || typeof sessionId !== 'string') return
      const archive = String(unpack.archive ?? '').trim()
      const target = String(unpack.target ?? '').trim()
      if (archive === '' || target === '') return
      publish({ phase: 'running', message: '', startedAt: Date.now(), progress: { phase: 'extract', done: 0, total: null } })
      startProgress(ctx, sessionId, unpack.progressFile)
      try {
        const title = String(unpack.title ?? '').trim()
        const line = `/handoff-unpack ${quoted(archive)} ${quoted(target)}${unpack.force === true ? ' --force' : ''}${title === '' ? '' : ` --title ${quoted(title)}`}`
        const text = await runCommand(ctx, sessionId, line)
        publish({ phase: 'done', message: text })
        stopProgress()
      } catch (error) {
        publish({ phase: 'error', message: `${error?.message ?? String(error)}\n${T.stillRunning}` })
      }
    }

    /* ---------------------------------------------------------------- icons */

    function PackIcon({ spinning, size: pixels = 13 }) {
      if (spinning) {
        return h('svg', {
          width: pixels, height: pixels, viewBox: '0 0 16 16', 'aria-hidden': true,
          style: { display: 'block', flex: 'none', animation: 'dsh-handoff-spin 900ms linear infinite' },
        },
        h('circle', {
          cx: 8, cy: 8, r: 5.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
          strokeLinecap: 'round', strokeDasharray: '26 10',
        }))
      }
      return h('svg', {
        width: pixels, height: pixels, viewBox: '0 0 16 16', 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.35,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block', flex: 'none' },
      },
      h('path', { d: 'M2 3.6h12v2.9H2z' }),
      h('path', { d: 'M2.9 6.5h10.2v5.3a1.4 1.4 0 0 1-1.4 1.4H4.3a1.4 1.4 0 0 1-1.4-1.4z' }),
      h('path', { d: 'M8 12.2V8.7' }),
      h('path', { d: 'M6.4 10.3 8 8.7l1.6 1.6' }))
    }

    function UnpackIcon({ spinning, size: pixels = 13 }) {
      if (spinning) {
        return h('svg', {
          width: pixels, height: pixels, viewBox: '0 0 16 16', 'aria-hidden': true,
          style: { display: 'block', flex: 'none', animation: 'dsh-handoff-spin 900ms linear infinite' },
        },
        h('circle', {
          cx: 8, cy: 8, r: 5.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
          strokeLinecap: 'round', strokeDasharray: '26 10',
        }))
      }
      return h('svg', {
        width: pixels, height: pixels, viewBox: '0 0 16 16', 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.35,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block', flex: 'none' },
      },
      h('path', { d: 'M2 3.6h12v2.9H2z' }),
      h('path', { d: 'M2.9 6.5h10.2v5.3a1.4 1.4 0 0 1-1.4 1.4H4.3a1.4 1.4 0 0 1-1.4-1.4z' }),
      h('path', { d: 'M8 8.2v4.4' }),
      h('path', { d: 'M6.4 11.1 8 12.7l1.6-1.6' }))
    }

    /* --------------------------------------------------------------- button */

    /** Shared shell for the two header actions: same size, colour and hover. */
    function SeatButton({ title, label, active, disabled, spinning, icon: Icon, onClick }) {
      const [hover, setHover] = React.useState(false)
      return h('button', {
        type: 'button',
        title: disabled ? T.noSession : title,
        'aria-label': title,
        disabled,
        onClick,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: 26,
          padding: '0 8px',
          margin: 0,
          border: '1px solid transparent',
          borderRadius: 6,
          background: hover && !disabled ? 'rgba(15, 23, 42, 0.06)' : 'transparent',
          color: active ? BRAND : '#4b5563',
          font: 'inherit',
          fontSize: 12,
          lineHeight: 1,
          whiteSpace: 'nowrap',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.5 : 1,
          flex: 'none',
        },
      }, h(Icon, { spinning }), h('span', null, label))
    }

    function PackButton({ ctx, sessionId }) {
      const state = useDialog()
      const busy = state.phase === 'planning' || state.phase === 'running'
      return h(SeatButton, {
        title: T.title,
        label: T.label,
        active: busy || (state.mode === 'pack' && (state.phase === 'confirm' || state.phase === 'error' || state.phase === 'done')),
        disabled: typeof sessionId !== 'string' || sessionId === '',
        spinning: busy && state.mode === 'pack',
        icon: PackIcon,
        onClick: () => open(ctx, sessionId),
      })
    }

    function UnpackButton({ ctx, sessionId }) {
      const state = useDialog()
      const busy = state.phase === 'planning' || state.phase === 'running'
      return h(SeatButton, {
        title: T.unpackTitle,
        label: T.unpackLabel,
        active: busy || (state.mode === 'unpack' && (state.phase === 'confirm' || state.phase === 'error' || state.phase === 'done')),
        disabled: typeof sessionId !== 'string' || sessionId === '',
        spinning: busy && state.mode === 'unpack',
        icon: UnpackIcon,
        onClick: () => openUnpack(ctx, sessionId),
      })
    }

    /* --------------------------------------------------------------- dialog */

    const styles = {
      backdrop: {
        position: 'fixed', inset: 0, zIndex: 80, pointerEvents: 'auto',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
        background: 'rgba(17, 24, 39, 0.52)',
      },
      card: {
        width: 'min(580px, 94vw)', maxHeight: '82vh', display: 'flex', flexDirection: 'column',
        background: SURFACE, color: LABEL, borderRadius: 12, overflow: 'hidden',
        boxShadow: '0 18px 48px rgba(15, 23, 42, 0.28)',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
        fontSize: 13, lineHeight: 1.5,
      },
      header: {
        padding: '14px 18px', fontSize: 14, fontWeight: 600,
        borderBottom: `1px solid ${LINE}`, display: 'flex', alignItems: 'center', gap: 8,
      },
      body: { padding: '14px 18px', fontSize: 13, display: 'flex', flexDirection: 'column', gap: 12, overflow: 'auto' },
      footer: {
        padding: '12px 18px', borderTop: `1px solid ${LINE}`,
        display: 'flex', justifyContent: 'flex-end', gap: 8, alignItems: 'center',
      },
      caption: { fontSize: 12, color: MUTED, marginBottom: 4 },
      mono: { fontFamily: FONT_MONO, fontSize: 12, wordBreak: 'break-all', lineHeight: 1.5 },
      list: { border: `1px solid ${LINE}`, borderRadius: 8, padding: '6px 10px', maxHeight: 190, overflow: 'auto' },
      row: { display: 'flex', justifyContent: 'space-between', gap: 16, padding: '3px 0', fontSize: 12 },
      rowName: { fontFamily: FONT_MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      rowMeta: { color: MUTED, whiteSpace: 'nowrap', flex: 'none' },
      track: { height: 6, borderRadius: 3, background: '#e5e7eb', overflow: 'hidden' },
      fill: { height: '100%', width: '36%', borderRadius: 3, background: BRAND, animation: 'dsh-handoff-slide 1.15s ease-in-out infinite' },
      primary: {
        height: 32, padding: '0 16px', borderRadius: 7, border: 'none', background: BRAND,
        color: '#ffffff', font: 'inherit', fontSize: 13, fontWeight: 600, cursor: 'pointer',
      },
      primaryOff: {
        height: 32, padding: '0 16px', borderRadius: 7, border: '1px solid #e0e7ff', background: '#eef2ff',
        color: '#4338ca', font: 'inherit', fontSize: 13, cursor: 'not-allowed',
      },
      ghost: {
        height: 32, padding: '0 16px', borderRadius: 7, border: '1px solid #94a3b8',
        background: '#ffffff', color: LABEL, font: 'inherit', fontSize: 13, cursor: 'pointer',
      },
      meta: { display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 12, color: MUTED },
      input: {
        width: '100%', boxSizing: 'border-box', height: 32, padding: '0 8px',
        border: '1px solid #cbd5e1', borderRadius: 6, background: '#ffffff', color: LABEL,
        fontFamily: FONT_MONO, fontSize: 12, outline: 'none',
      },
      chips: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 },
      chip: {
        height: 24, padding: '0 10px', borderRadius: 12, border: '1px solid #cbd5e1',
        background: '#f8fafc', color: '#1f2937', font: 'inherit', fontSize: 12, cursor: 'pointer',
      },
      hint: { fontSize: 12, color: MUTED, marginTop: 4 },
      warn: { fontSize: 12, color: '#b42318', marginTop: 4 },
      pathBox: {
        fontFamily: FONT_MONO, fontSize: 12, wordBreak: 'break-all', lineHeight: 1.5,
        background: '#f1f5f9', padding: '6px 8px', borderRadius: 6, color: LABEL,
      },
      error: { color: '#b42318', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      ok: { color: '#027a48', fontSize: 13, fontWeight: 600 },
    }

    function FolderList({ plan }) {
      const folders = Array.isArray(plan.folders) ? plan.folders : []
      if (folders.length === 0) {
        return h('div', { style: { ...styles.list, color: MUTED, fontSize: 12 } }, T.noFolders)
      }
      return h('div', { style: styles.list },
        folders.map(folder => h('div', { key: folder.path, style: styles.row },
          h('span', { style: styles.rowName, title: folder.path }, `${folder.path}/`),
          h('span', { style: styles.rowMeta }, `${folder.files} ${T.files} · ${size(folder.bytes)}`))),
        plan.rootFiles > 0
          ? h('div', { key: '__root', style: { ...styles.row, borderTop: `1px solid ${LINE}`, marginTop: 4, paddingTop: 6 } },
            h('span', { style: { ...styles.rowName, color: MUTED } }, T.rootFiles),
            h('span', { style: styles.rowMeta }, `${plan.rootFiles} ${T.files}`))
          : null)
    }

    /** Determinate when the Host reports a percentage, indeterminate otherwise. */
    function ProgressBar({ percent }) {
      const determinate = typeof percent === 'number' && Number.isFinite(percent)
      const value = determinate ? Math.max(0, Math.min(100, Math.round(percent))) : undefined
      return h('div', {
        style: styles.track,
        role: 'progressbar',
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': value,
        'aria-valuetext': determinate ? `${value}%` : T.running,
      }, h('div', {
        style: determinate
          ? { ...styles.fill, width: `${value}%`, transition: 'width 600ms linear', animation: 'none' }
          : styles.fill,
      }))
    }

    function Elapsed({ startedAt }) {
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [])
      return h('span', { style: { ...styles.meta, fontFamily: FONT_MONO } }, `${T.elapsed} ${clock(now - startedAt)}`)
    }

    function Dialog({ ctx }) {
      const state = useDialog()
      if (state.phase === 'closed') return null
      const plan = state.plan
      const unpack = state.unpack
      const isUnpack = state.mode === 'unpack'
      const busy = state.phase === 'planning' || state.phase === 'running'

      const body = []
      if (state.phase === 'planning') {
        body.push(h('div', { key: 'p', style: styles.caption }, isUnpack ? T.unpackPlanning : T.planning))
      }
      if (isUnpack && unpack !== null && (state.phase === 'confirm' || state.phase === 'running')) {
        const archiveText = String(unpack.archive ?? '').trim()
        const targetText = String(unpack.target ?? '').trim()
        body.push(h('div', { key: 'archive' },
          h('div', { style: styles.caption }, T.archiveLabel),
          state.phase === 'confirm'
            ? h('input', {
              type: 'text',
              value: unpack.archive,
              spellCheck: false,
              'aria-label': T.archiveLabel,
              onChange: event => patchUnpack({ archive: (event && event.target && event.target.value) ?? '' }),
              style: styles.input,
            })
            : h('div', { style: styles.pathBox }, archiveText)))
        if (state.phase === 'confirm' && Array.isArray(unpack.recents) && unpack.recents.length > 0) {
          body.push(h('div', { key: 'recents' },
            h('div', { style: styles.caption }, `${T.recentsLabel}（${unpack.recents.length}）`),
            h('div', { style: styles.list },
              unpack.recents.map(item => h('button', {
                key: item.archive,
                type: 'button',
                title: item.archive,
                onClick: () => patchUnpack({ archive: item.archive, title: typeof item.title === 'string' ? item.title : '' }),
                style: {
                  display: 'flex', justifyContent: 'space-between', gap: 12, width: '100%',
                  padding: '4px 6px', border: 'none', borderRadius: 4, cursor: 'pointer',
                  background: item.archive === unpack.archive ? '#eff6ff' : 'transparent',
                  font: 'inherit', textAlign: 'left', color: LABEL,
                },
              },
              h('span', { style: styles.rowName }, item.name),
              h('span', { style: styles.rowMeta }, `${size(item.size)} · ${new Date(item.modifiedAt).toLocaleDateString()}`))))))
        }
        body.push(h('div', { key: 'target' },
          h('div', { style: styles.caption }, T.targetLabel),
          state.phase === 'confirm'
            ? h('input', {
              type: 'text',
              value: unpack.target,
              spellCheck: false,
              'aria-label': T.targetLabel,
              onChange: event => patchUnpack({ target: (event && event.target && event.target.value) ?? '' }),
              style: styles.input,
            })
            : h('div', { style: styles.pathBox }, targetText),
          state.phase === 'confirm' ? h('div', { style: styles.hint }, T.unpackHint) : null))
        body.push(h('div', { key: 'title' },
          h('div', { style: styles.caption }, T.titleLabel),
          state.phase === 'confirm'
            ? h('input', {
              type: 'text',
              value: unpack.title,
              spellCheck: false,
              'aria-label': T.titleLabel,
              placeholder: T.titleLabel,
              onChange: event => patchUnpack({ title: (event && event.target && event.target.value) ?? '' }),
              style: { ...styles.input, fontFamily: 'inherit' },
            })
            : h('div', { style: { ...styles.mono, color: LABEL } }, String(unpack.title ?? '').trim() === '' ? T.titleKeep : String(unpack.title).trim()),
          state.phase === 'confirm' ? h('div', { style: styles.hint }, T.titleHint) : null))
        if (state.phase === 'confirm') {
          body.push(h('label', {
            key: 'force',
            style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: LABEL, cursor: 'pointer' },
          },
          h('input', {
            type: 'checkbox',
            checked: unpack.force === true,
            onChange: event => patchUnpack({ force: (event && event.target && event.target.checked) === true }),
          }),
          T.forceLabel))
        }
      }
      if (!isUnpack && plan && (state.phase === 'confirm' || state.phase === 'running')) {
        const problem = pathProblem(state.destination)
        body.push(h('div', { key: 'dest' },
          h('div', { style: styles.caption }, state.phase === 'confirm' ? T.pickFolder : T.savingTo),
          state.phase === 'confirm'
            ? h('input', {
              type: 'text',
              value: state.destination,
              spellCheck: false,
              'aria-label': T.pickFolder,
              title: T.pathHint,
              onChange: event => publish({ destination: (event && event.target && event.target.value) ?? '' }),
              style: styles.input,
            })
            : h('div', { style: styles.pathBox }, normalizeDestination(state.destination, plan) || plan.destination),
          state.phase === 'confirm'
            ? h('div', { style: styles.chips },
              h('button', {
                key: 'default',
                type: 'button',
                style: styles.chip,
                onClick: () => publish({ destination: plan.destination ?? '' }),
              }, T.defaultPath))
            : null,
          state.phase === 'confirm'
            ? (problem === undefined
              ? h('div', { style: styles.hint }, T.pathHint)
              : h('div', { style: styles.warn }, problem))
            : null))
        body.push(h('div', { key: 'folders' },
          h('div', { style: styles.caption }, `${T.folders}（${(plan.folders ?? []).length}）`),
          h(FolderList, { plan })))
        body.push(h('div', { key: 'meta', style: styles.meta },
          h('span', null, `${T.total}：${plan.totals?.files ?? 0} ${T.files} · ${size(plan.totals?.bytes)}`),
          h('span', null, `${T.engine}：${plan.engine}（${plan.level}）`),
          plan.freeBytes === null || plan.freeBytes === undefined
            ? null
            : h('span', null, `${T.free}：${size(plan.freeBytes)}`)))
      }
      if (state.phase === 'running') {
        const progress = state.progress ?? {}
        const compress = progress.phase === 'compress'
        const extract = progress.phase === 'extract'
        const restoring = progress.phase === 'session'
        const unknown = progress.phase === 'unknown'
        // Extraction reports files placed against a known total, so it can be a
        // real percentage too; the scan and session phases cannot.
        const percent = compress && typeof progress.percent === 'number'
          ? progress.percent
          : extract && typeof progress.total === 'number' && progress.total > 0
            ? Math.min(99, Math.round(((progress.done ?? 0) / progress.total) * 100))
            : undefined
        const label = unknown
          ? T.running
          : restoring
            ? T.restoringSession
            : extract
              ? (typeof progress.total === 'number'
                ? `${T.extracting} ${progress.done ?? 0} / ${progress.total}`
                : T.extracting)
              : compress
                ? (typeof percent === 'number' ? `${T.writing} ${percent}%` : T.writing)
                : `${T.scanning} ${progress.done ?? 0} ${T.files}`
        body.push(h('div', { key: 'progress', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 } },
            h('span', { style: { fontSize: 12, color: LABEL } }, label),
            h(Elapsed, { startedAt: state.startedAt })),
          h(ProgressBar, { percent }),
          compress && typeof progress.done === 'number' && typeof progress.total === 'number'
            ? h('div', { style: { fontSize: 12, color: MUTED, fontFamily: FONT_MONO } }, `${size(progress.done)} / ${size(progress.total)}`)
            : null,
          h('div', { style: { fontSize: 12, color: MUTED } }, T.runningHint)))
      }
      if (state.phase === 'done') {
        body.push(h('div', { key: 'ok', style: styles.ok }, T.done))
        if (plan) {
          body.push(h('div', { key: 'dest2' },
            h('div', { style: styles.caption }, T.savingTo),
            h('div', { style: styles.pathBox }, normalizeDestination(state.destination, plan) || plan.destination)))
        }
        if (state.message) body.push(h('div', { key: 'msg', style: { ...styles.mono, color: MUTED } }, state.message))
      }
      if (state.phase === 'error') {
        body.push(h('div', { key: 'err', style: { ...styles.error, fontWeight: 600 } }, T.failed))
        if (state.message) body.push(h('div', { key: 'errmsg', style: styles.error }, state.message))
      }

      const footer = []
      if (state.phase === 'confirm' && isUnpack) {
        const blocked = String(unpack?.archive ?? '').trim() === '' || String(unpack?.target ?? '').trim() === ''
        footer.push(h('button', { key: 'cancel', type: 'button', style: styles.ghost, onClick: close }, T.cancel))
        footer.push(h('button', {
          key: 'ok',
          type: 'button',
          disabled: blocked,
          style: blocked ? styles.primaryOff : styles.primary,
          onClick: () => confirmUnpack(ctx),
        }, T.startUnpack))
      } else if (state.phase === 'confirm') {
        const blocked = pathProblem(state.destination) !== undefined
        footer.push(h('button', { key: 'cancel', type: 'button', style: styles.ghost, onClick: close }, T.cancel))
        footer.push(h('button', {
          key: 'ok',
          type: 'button',
          disabled: blocked,
          style: blocked ? styles.primaryOff : styles.primary,
          onClick: () => confirm(ctx),
        }, T.confirm))
      } else if (state.phase === 'done' || state.phase === 'error') {
        footer.push(h('button', { key: 'close', type: 'button', style: styles.primary, onClick: close }, T.close))
      } else {
        footer.push(h('span', { key: 'wait', style: { fontSize: 12, color: MUTED } }, busy ? T.runningHint : ''))
      }

      return h('div', { style: styles.backdrop, role: 'dialog', 'aria-modal': 'true', 'aria-label': isUnpack ? T.unpackTitle : T.dialogTitle },
        h('div', { style: styles.card },
          h('div', { style: styles.header },
            h(isUnpack ? UnpackIcon : PackIcon, { spinning: busy, size: 15 }),
            isUnpack ? T.unpackTitle : T.dialogTitle),
          h('div', { style: styles.body }, body),
          h('div', { style: styles.footer }, footer)))
    }

    return {
      inject: ['slots', 'remote', 'remote.commands', 'remote.workspaceFiles'],
      apply(ctx) {
        if (typeof document !== 'undefined' && document.head) {
          const keyframes = document.createElement('style')
          keyframes.setAttribute('data-dsh-handoff', '')
          keyframes.textContent = '@keyframes dsh-handoff-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}'
            + '@keyframes dsh-handoff-slide{0%{margin-left:-36%}100%{margin-left:100%}}'
          document.head.appendChild(keyframes)
          if (typeof ctx.effect === 'function') ctx.effect(() => () => { keyframes.remove() })
        }

        const Button = props => h(PackButton, { ctx, sessionId: props && props.sessionId })
        const Unpack = props => h(UnpackButton, { ctx, sessionId: props && props.sessionId })
        ctx.slots.inject('conversation.session.header.actions', () => {
          const disposePack = ctx.slots.register({
            name: 'conversation.session.header.actions',
            id: 'handoff',
            order: 0,
            label: () => T.title,
          }, Button)
          const disposeUnpack = ctx.slots.register({
            name: 'conversation.session.header.actions',
            id: 'handoff-unpack',
            order: 1,
            label: () => T.unpackTitle,
          }, Unpack)
          return () => {
            disposePack()
            disposeUnpack()
          }
        })

        const Overlay = () => h(Dialog, { ctx })
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'handoff.dialog',
          order: 50,
          label: () => T.dialogTitle,
        }, Overlay))
      },
    }
  },
})
