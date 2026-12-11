/**
 * Host half of 「对话与工作区打包」: packs the current conversation, its
 * workspace and every file the conversation referenced into one portable ZIP,
 * and restores such a ZIP on another machine.
 *
 * Small trees are packed by the built-in ZIP writer. When the workspace is big
 * (or 7-Zip is present) the bulk transfer is delegated to 7-Zip, so a whole
 * multi-gigabyte tree never has to fit in memory.
 * @module dsh-session-handoff
 */

import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_EXCLUDE_DIRS, DEFAULT_PACK_OPTIONS, buildHandoffArchive, buildMetadata,
  defaultOutputDir, formatBytes, handoffDocText, mangleWorkspaceDir,
  restoreHandoffArchive, restoreSessionLog, slug, stamp,
} from './lib/handoff.js'
import {
  LEVELS, createArchiveWithSevenZip, extractArchiveWithSevenZip, findSevenZip, freeBytes, listArchive,
} from './lib/external.js'
import { summarizeWorkspace } from './lib/plan.js'
import { ensureDir, resolveArchivePath } from './lib/paths.js'
import { buildReplayEvents } from './lib/replay.js'

export const name = 'dsh-session-handoff'

/** Services this plugin cannot work without. */
export const inject = ['commands', 'tools', 'sessionPersistence', 'workspaceRegistry']

const PLUGIN_VERSION = '1.1.0'

function warn(ctx, message) {
  const text = `[dsh-session-handoff] ${message}`
  try {
    const logger = ctx && ctx.logger
    if (logger && typeof logger.warn === 'function') {
      logger.warn(text)
      return
    }
  } catch {
    // logging is optional; an undeclared logger must not turn a warning into a throw
  }
  console.warn(text)
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join('\n')
  if (typeof node === 'object') {
    if (node.type === 'text' || node.type === 'output_text') return node.text ?? ''
    if (Array.isArray(node.content)) return textOf(node.content)
    if (Array.isArray(node.message?.content)) return textOf(node.message.content)
  }
  return ''
}

/** Derive a short human title: the recorded Session title, else the first real user prompt. */
function titleFrom(events) {
  let recorded
  for (const event of events) {
    if (event?.type !== 'session/title') continue
    const candidate = event.data?.title
    if (typeof candidate === 'string' && candidate.trim() !== '') recorded = candidate.trim()
  }
  if (recorded !== undefined) return recorded
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    const kind = typeof source === 'string' ? source : source?.kind
    if (kind !== undefined && kind !== 'user' && kind !== 'prompt') continue
    const text = textOf(event.data?.content).replace(/\s+/gu, ' ').trim()
    if (text !== '') return text.length > 40 ? `${text.slice(0, 40)}…` : text
  }
  return undefined
}

/** Split a command tail into arguments, honouring single and double quotes. */
function tokenize(input) {
  const tokens = []
  let current = ''
  let quote = ''
  let started = false
  for (const character of String(input ?? '')) {
    if (quote !== '') {
      if (character === quote) quote = ''
      else current += character
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      started = true
      continue
    }
    if (/\s/u.test(character)) {
      if (started || current !== '') {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += character
  }
  if (started || current !== '') tokens.push(current)
  return tokens
}

/** Read one stored session: header, events and where its log lives on disk. */
async function readSession(ctx, sessionId) {
  const persistence = ctx.sessionPersistence
  const snapshot = await persistence.stat(sessionId)
  const header = snapshot.header ?? {}
  let events = []
  let handle
  try {
    handle = await persistence.open(sessionId, 'read')
    const result = await handle.read()
    events = Array.isArray(result?.events) ? [...result.events] : []
  } catch (error) {
    warn(ctx, `读取会话事件失败：${error?.message ?? error}`)
  } finally {
    try {
      await handle?.close?.()
    } catch {
      // a closed handle needs no further cleanup
    }
  }
  const locationPath = snapshot.location?.path
  const storeRelativePath = typeof locationPath === 'string' && locationPath !== ''
    ? path.relative(sessionsRootFrom(locationPath), locationPath)
    : undefined
  return {
    id: sessionId,
    title: titleFrom(events),
    cwd: header.cwd,
    createdAt: header.createdAt,
    eventCount: snapshot.eventCount ?? events.length,
    locationPath,
    storeRelativePath,
    events,
  }
}

/** Where plan and progress hand-off files live for the Client to read. */
function stateDir() {
  const override = process.env.DSH_HANDOFF_STATE_DIR
  if (typeof override === 'string' && override !== '') return path.resolve(override)
  return path.join(os.tmpdir(), 'dsh-handoff-state')
}

/**
 * Write JSON so a reader never sees a half-written file.
 * @param {string} file - destination path.
 * @param {unknown} value - serialisable payload.
 */
async function writeJsonAtomic(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  await fsp.writeFile(temporary, JSON.stringify(value, undefined, 1), 'utf8')
  await fsp.rename(temporary, file)
}



/** Plan and progress files are only useful while a pack runs; older ones are debris. */
const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Delete plan/progress files older than a week. Best effort on plugin start. */
async function pruneStateDir() {
  const directory = stateDir()
  let entries
  try {
    entries = await fsp.readdir(directory)
  } catch {
    return 0
  }
  const cutoff = Date.now() - STATE_MAX_AGE_MS
  let removed = 0
  for (const name of entries) {
    if (!/^(?:plan|progress|unpack-plan)-.+\.json\.[0-9a-f-]+\.tmp$/u.test(name) && !/^(?:plan|progress|unpack-plan)-.+\.json$/u.test(name)) continue
    const file = path.join(directory, name)
    try {
      const info = await fsp.stat(file)
      if (info.mtimeMs < cutoff) {
        await fsp.rm(file, { force: true })
        removed += 1
      }
    } catch {
      // already gone
    }
  }
  return removed
}

/**
 * Describe what the unpack dialog can offer: archives this Host packed recently
 * (still present on disk) and a sensible default target for the newest one.
 * @param {string} sessionId - Session asking for the dialog.
 * @returns {Promise<{ plan: object, planFile: string }>} the payload and where it was written.
 */
export async function unpackPlan(sessionId) {
  const directory = stateDir()
  const recents = []
  const seen = new Set()
  let entries = []
  try {
    entries = await fsp.readdir(directory)
  } catch {
    entries = []
  }
  for (const name of entries) {
    if (!/^progress-.+\.json$/u.test(name)) continue
    let progress
    try {
      progress = JSON.parse(await fsp.readFile(path.join(directory, name), 'utf8'))
    } catch {
      continue
    }
    if (progress.phase !== 'done' || typeof progress.archive !== 'string') continue
    const key = progress.archive.toLowerCase()
    if (seen.has(key)) continue
    let info
    try {
      info = await fsp.stat(progress.archive)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    seen.add(key)
    // The title the pack recorded, else the file name without its boilerplate.
    const stem = path.basename(progress.archive, path.extname(progress.archive))
    const fromStem = stem.replace(/^dsh-handoff-/u, '').replace(/-\d{8}-\d{6}$/u, '')
    const title = typeof progress.title === 'string' && progress.title.trim() !== '' ? progress.title.trim() : fromStem
    recents.push({
      archive: progress.archive,
      name: path.basename(progress.archive),
      size: info.size,
      modifiedAt: info.mtimeMs,
      title,
    })
  }
  recents.sort((left, right) => right.modifiedAt - left.modifiedAt)
  const top = recents.slice(0, 10)
  const newest = top[0]
  let target
  if (newest === undefined) {
    target = path.join(await defaultOutputDir(), 'handoff-restore')
  } else {
    target = path.join(path.dirname(newest.archive), `handoff-${slug(newest.title, 30)}`)
  }
  const plan = {
    recents: top,
    archive: newest === undefined ? '' : newest.archive,
    target,
    title: newest === undefined ? '' : newest.title,
    progressFile: progressFileFor(sessionId),
  }
  const planFile = unpackPlanFileFor(sessionId)
  await writeJsonAtomic(planFile, plan)
  return { plan, planFile }
}

/** Read the plan this Session produced, when it is still there. */
async function readPlan(sessionId) {
  try {
    return JSON.parse(await fsp.readFile(planFileFor(sessionId), 'utf8'))
  } catch {
    return null
  }
}

/** Plan hand-off file for one Session. */
function planFileFor(sessionId) {
  return path.join(stateDir(), `plan-${sessionId}.json`)
}

/** Unpack-dialog hand-off file for one Session. */
function unpackPlanFileFor(sessionId) {
  return path.join(stateDir(), `unpack-plan-${sessionId}.json`)
}

/** Progress hand-off file for one Session. */
function progressFileFor(sessionId) {
  return path.join(stateDir(), `progress-${sessionId}.json`)
}

/** The session store root (`…/.dsh/sessions`) that owns a known session log. */
function sessionsRootFrom(locationPath) {
  if (typeof locationPath === 'string' && locationPath !== '') {
    return path.resolve(locationPath, '..', '..', '..')
  }
  return path.join(os.homedir(), '.dsh', 'sessions')
}

async function sessionsRootFor(ctx, sessionId) {
  try {
    const snapshot = await ctx.sessionPersistence.stat(sessionId)
    return sessionsRootFrom(snapshot.location?.path)
  } catch {
    return sessionsRootFrom(undefined)
  }
}

/** Which directories a pack leaves out. */
function excludesFor(options) {
  if (options.all === true) return []
  return DEFAULT_EXCLUDE_DIRS.filter(name => name !== '.git' || options.includeGit !== true)
}

/**
 * Pick an output directory that can actually hold the archive. The user's
 * Downloads folder wins when it fits; otherwise the roomiest drive gets a
 * dedicated `dsh-handoff` folder so a drive root is never littered.
 */
/**
 * Pick an output directory. The user's familiar folders win when they hold the
 * archive; otherwise the drive with the most room takes it. Only drives that
 * already exist are probed — a letter walk costs seconds when a device is cold.
 * @param {string|undefined} explicit - a directory the user chose.
 * @param {number} neededBytes - size the archive is expected to take.
 * @param {{ workspaceRoot?: string, create?: boolean }} [options] - context; `create` false only previews.
 * @returns {Promise<string>} the chosen directory.
 */
async function chooseOutputDir(explicit, neededBytes, options = {}) {
  const create = options.create !== false
  if (explicit) {
    const resolved = path.resolve(explicit)
    const free = await freeBytes(resolved)
    if (free !== null && neededBytes > 0 && free < neededBytes) {
      throw new Error(`输出目录所在磁盘只剩 ${formatBytes(free)}，装不下约 ${formatBytes(neededBytes)} 的压缩包；请用 --out 指向空间更大的磁盘`)
    }
    if (create) await ensureDir(resolved)
    return resolved
  }
  const home = os.homedir()
  const candidates = [
    { dir: path.join(home, 'Downloads'), create: false },
    { dir: path.join(home, 'Desktop'), create: false },
    { dir: home, create: false },
  ]
  if (process.platform === 'win32') {
    const roots = new Set(['C:\\'])
    for (const source of [options.workspaceRoot, os.tmpdir(), home]) {
      if (typeof source === 'string' && source !== '') roots.add(path.parse(path.resolve(source)).root)
    }
    for (const root of roots) candidates.push({ dir: path.join(root, 'dsh-handoff'), create: true })
  }
  const seen = new Set()
  const usable = []
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate.dir)
    const key = resolved.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const parent = candidate.create ? path.dirname(resolved) : resolved
    try {
      const info = await fsp.stat(parent)
      if (!info.isDirectory()) continue
      if (!candidate.create) {
        const self = await fsp.stat(resolved).catch(() => null)
        if (self === null || !self.isDirectory()) continue
      }
    } catch {
      continue
    }
    usable.push({ dir: resolved, create: candidate.create, preferred: !candidate.create, free: await freeBytes(resolved) })
  }
  if (usable.length === 0) return process.cwd()
  const headroom = neededBytes * 1.25
  const fits = entry => entry.free !== null && entry.free >= headroom
  // A familiar folder wins when it holds the archive; otherwise the drive with
  // the most room takes it, so a nearly full data drive is never squeezed.
  const chosen = usable.find(entry => entry.preferred && fits(entry))
    ?? usable.slice().sort((left, right) => (right.free ?? 0) - (left.free ?? 0)).find(fits)
    ?? usable.slice().sort((left, right) => (right.free ?? 0) - (left.free ?? 0))[0]
  if (create) await ensureDir(chosen.dir)
  return chosen.dir
}

/** Pack one session plus its workspace into a ZIP on disk. */
async function packSession(ctx, options) {
  const sessionId = options.sessionId
  if (!sessionId) throw new Error('没有可打包的对话：这个操作需要在对话里由 Agent 触发')
  const session = await readSession(ctx, sessionId)
  const workspaceRoot = path.resolve(options.workspaceRoot ?? session.cwd ?? process.cwd())
  const sessionsRoot = sessionsRootFrom(session.locationPath)
  const excludes = excludesFor(options)
  const progressFile = progressFileFor(sessionId)
  let lastWrite = 0
  const report = async (snapshot) => {
    const now = Date.now()
    const final = snapshot.phase === 'done' || snapshot.phase === 'error'
    if (!final && now - lastWrite < 400) return
    lastWrite = now
    try {
      await writeJsonAtomic(progressFile, { ...snapshot, updatedAt: now })
    } catch {
      // progress is best-effort: a failed write must never fail the pack
    }
  }
  // The confirmation dialog already walked the tree. Reuse that measurement when
  // it still describes this exact pack, instead of making the user wait twice.
  const planned = await readPlan(sessionId)
  const planMatches = planned !== null
    && typeof planned.workspace === 'string'
    && path.resolve(planned.workspace) === workspaceRoot
    && (planned.all === true) === (options.all === true)
    && (planned.includeGit === true) === (options.includeGit === true)
    && planned.totals !== undefined
    && Number.isFinite(planned.totals.files)
    && Number.isFinite(planned.totals.bytes)

  let stats
  let measuredFrom = 'scan'
  if (planMatches) {
    stats = { fileCount: planned.totals.files, totalBytes: planned.totals.bytes, skipped: [] }
    measuredFrom = 'plan'
  } else {
    await report({ phase: 'scan', done: 0, total: null, text: '统计工作区' })
    const walkSummary = await summarizeWorkspace(
      workspaceRoot,
      { excludeDirs: excludes, includeGit: options.includeGit === true },
      ({ files }) => { void report({ phase: 'scan', done: files, total: null, text: '统计工作区' }) },
    )
    stats = { fileCount: walkSummary.totals.files, totalBytes: walkSummary.totals.bytes, skipped: walkSummary.skipped }
  }

  // A destination the user typed in the dialog wins; otherwise pick a folder
  // that actually fits. Either way the parent directory is created if missing.
  const defaultName = `dsh-handoff-${slug(session.title ?? path.basename(workspaceRoot))}-${stamp()}.zip`
  let archivePath
  let outDir
  if (options.file) {
    archivePath = await resolveArchivePath(options.file, { workspaceRoot, defaultName })
    outDir = path.dirname(archivePath)
    // `ensureDir` skips an existing folder, so a drive root is never mkdir'd.
    await ensureDir(outDir)
    const free = await freeBytes(outDir)
    const needed = stats.totalBytes * 1.02 + 32 * 1024 * 1024
    if (free !== null && needed > 0 && free < needed) {
      throw new Error(`所选文件夹所在磁盘只剩 ${formatBytes(free)}，装不下约 ${formatBytes(needed)} 的压缩包；请换一个磁盘上的文件夹`)
    }
  } else {
    outDir = await chooseOutputDir(options.out, stats.totalBytes * 1.02 + 32 * 1024 * 1024, { workspaceRoot })
    archivePath = path.join(outDir, defaultName)
  }

  // Media-heavy trees gain nothing from re-compression, so very large packs store as-is.
  const level = options.level ?? (stats.totalBytes > 8 * 1024 * 1024 * 1024 ? 'store' : 'fast')
  const sevenZip = await findSevenZip()
  let bytes
  let manifest
  let warnings = []
  if (sevenZip !== null) {
    const metadata = await buildMetadata({
      workspaceRoot,
      session,
      options: { includeGit: options.includeGit === true },
      pluginVersion: PLUGIN_VERSION,
      excludeRoots: [sessionsRoot, os.tmpdir(), process.env.TMP, process.env.TEMP, path.join(os.homedir(), '.dsh')].filter(Boolean),
      workspaceStats: { fileCount: stats.fileCount, totalBytes: stats.totalBytes, truncated: false, skipped: stats.skipped, measuredFrom },
      archiver: '7-Zip',
    })
    // The archive also carries the transcript, manifest and raw session log, so the
    // expected size is the workspace plus those metadata bytes.
    const metadataBytes = [...metadata.files.values()].reduce((sum, buffer) => sum + buffer.length, 0)
    const expectedBytes = stats.totalBytes + metadataBytes
    await report({ phase: 'compress', done: 0, total: expectedBytes, percent: 0, text: '写入压缩包', archive: archivePath, title: session.title })
    const ticker = setInterval(async () => {
      try {
        const info = await fsp.stat(archivePath)
        const percent = expectedBytes > 0 ? Math.min(99, Math.round((info.size / expectedBytes) * 100)) : null
        await report({ phase: 'compress', done: info.size, total: expectedBytes, percent, text: '写入压缩包', archive: archivePath, title: session.title })
      } catch {
        // the archive does not exist yet
      }
    }, 700)
    let packed
    try {
      packed = await createArchiveWithSevenZip({
      files: metadata.files,
      workspaceRoot,
      outFile: archivePath,
      options: {
        level: LEVELS[level],
        excludeDirs: excludes,
        excludeFiles: [path.basename(archivePath)],
      },
    })
    } finally {
      clearInterval(ticker)
    }
    bytes = packed.bytes
    manifest = metadata.manifest
    warnings = metadata.warnings
  } else {
    const built = await buildHandoffArchive({
      workspaceRoot,
      session,
      options: { ...DEFAULT_PACK_OPTIONS, excludeDirs: excludes, includeGit: options.includeGit === true },
      pluginVersion: PLUGIN_VERSION,
      excludeRoots: [sessionsRoot, os.tmpdir(), process.env.TMP, process.env.TEMP, path.join(os.homedir(), '.dsh')].filter(Boolean),
    })
    await fsp.writeFile(archivePath, built.buffer)
    bytes = built.buffer.length
    manifest = built.manifest
    warnings = built.warnings
    warnings.push('未找到 7-Zip，已用内置打包（受单项大小与 4 GB 上限限制）')
  }

  await report({ phase: 'done', done: bytes, total: bytes, percent: 100, text: '完成', archive: archivePath, title: session.title })

  const left = await freeBytes(outDir)
  if (left !== null && left < 2 * 1024 * 1024 * 1024) warnings.push(`输出磁盘只剩 ${formatBytes(left)}`)

  const summary = [
    `已打包：${archivePath}`,
    `工作区 ${manifest.workspace.fileCount} 个文件（${formatBytes(manifest.workspace.totalBytes)}）`,
    `对话事件 ${manifest.session.eventCount} 条`,
    `关联文件 ${manifest.referenced.count} 个`,
    `压缩包 ${formatBytes(bytes)}`,
    `打包引擎 ${manifest.generator.archiver}（${level}）`,
  ].join('；')
  return { archivePath, summary, manifest, warnings, bytes }
}

/**
 * Describe a pack before it runs: where the archive will land, which top-level
 * folders it contains, and how big each one is. Used by the confirmation dialog.
 * @returns {Promise<{ plan: object }>} the plan the Client renders.
 */
async function planSession(ctx, options) {
  const sessionId = options.sessionId
  if (!sessionId) throw new Error('没有可打包的对话：这个操作需要在对话里由 Agent 触发')
  const session = await readSession(ctx, sessionId)
  const workspaceRoot = path.resolve(options.workspaceRoot ?? session.cwd ?? process.cwd())
  const excludes = excludesFor(options)
  const walk = await summarizeWorkspace(workspaceRoot, { excludeDirs: excludes, includeGit: options.includeGit === true })
  const level = options.level ?? (walk.totals.bytes > 8 * 1024 * 1024 * 1024 ? 'store' : 'fast')
  const sevenZip = await findSevenZip()
  const defaultName = `dsh-handoff-${slug(session.title ?? path.basename(workspaceRoot))}-${stamp()}.zip`
  // Preview only: nothing is created until the user confirms.
  const outDir = await chooseOutputDir(options.out, walk.totals.bytes * 1.02 + 32 * 1024 * 1024, { workspaceRoot, create: false })
  const archivePath = options.file
    ? await resolveArchivePath(options.file, { workspaceRoot, defaultName })
    : path.join(outDir, defaultName)
  const plan = {
    destination: archivePath,
    workspace: workspaceRoot,
    title: session.title ?? null,
    engine: sevenZip === null ? 'built-in' : '7-Zip',
    level,
    folders: walk.folders,
    rootFiles: walk.rootFiles,
    totals: walk.totals,
    freeBytes: await freeBytes(outDir),
    includeGit: options.includeGit === true,
    all: options.all === true,
    progressFile: progressFileFor(sessionId),
  }
  const planFile = planFileFor(sessionId)
  await writeJsonAtomic(planFile, plan)
  return { plan, planFile }
}

/**
 * Bring the archived conversation back as a brand-new Session under a chosen
 * folder. This is what makes a restore usable on another machine: the raw log
 * copy only works when the absolute path is identical, while a replayed Session
 * carries the dialogue into whatever directory the user picked.
 * @param {object} ctx - plugin context.
 * @param {string} targetDir - restored workspace directory.
 * @returns {Promise<{ imported: boolean, id?: string, turns?: number, workspaceCreated?: boolean, reason?: string }>}
 *   what happened, including the new Session id.
 */
/**
 * @param {object} ctx - plugin context.
 * @param {string} targetDir - restored workspace directory.
 * @param {{ title?: string }} [options] - optional name for the restored Session.
 * @returns {Promise<{ imported: boolean, id?: string, turns?: number, title?: string, workspaceCreated?: boolean, reason?: string }>}
 */
export async function importArchivedConversation(ctx, targetDir, options = {}) {
  const source = path.join(targetDir, '.dsh-handoff', 'conversation', 'session.json')
  let archive
  try {
    archive = JSON.parse(await fsp.readFile(source, 'utf8'))
  } catch {
    return { imported: false, reason: '存档里没有结构化对话数据' }
  }
  const requested = typeof options.title === 'string' ? options.title.trim() : ''
  const title = requested !== '' ? requested : archive.title
  const events = buildReplayEvents({
    events: Array.isArray(archive.events) ? archive.events : [],
    title,
    startedAt: Number(archive.createdAt) || Date.now(),
  })
  const turns = events.filter(event => event.type === 'user/message').length
  if (turns === 0) return { imported: false, reason: '存档里的对话没有可还原的提问' }

  const id = `session-${randomUUID()}`
  // The format version must be the one this DSH accepts. Take it from the
  // Session that asked for the restore instead of hardcoding it, so the plugin
  // keeps working across DSH upgrades that change the log format.
  let version = 4
  try {
    if (typeof options.sessionId === 'string') {
      const snapshot = await ctx.sessionPersistence.stat(options.sessionId)
      const stored = snapshot?.header?.version
      if (typeof stored === 'number' && Number.isFinite(stored)) version = stored
    }
  } catch {
    // no stored header to copy: keep the documented fallback
  }
  const header = {
    version,
    id,
    createdAt: Date.now(),
    cwd: targetDir,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  }

  const persistence = ctx.sessionPersistence
  const handle = await persistence.create(header)
  try {
    await handle.append(events)
    await handle.flush?.()
  } finally {
    await handle.close?.()
  }

  // Attach so the Session shows up in the sidebar for that folder. A workspace
  // is created when the restored folder is not registered yet.
  let workspaceCreated = false
  try {
    const registry = ctx.workspaceRegistry
    const wanted = path.resolve(targetDir).toLowerCase()
    let workspace = registry.list().find(entry => path.resolve(entry.path).toLowerCase() === wanted)
    if (workspace === undefined) {
      workspace = await registry.create(targetDir)
      workspaceCreated = true
    }
    await workspace.attachSession(id)
  } catch (error) {
    return { imported: true, id, turns, title, workspaceCreated, reason: `会话已写入，但加入工作区失败：${error?.message ?? String(error)}` }
  }
  return { imported: true, id, turns, title, workspaceCreated }
}

/**
 * Move every child of one directory into another. Existing files are left alone
 * unless `overwrite` is set, so a restore into a folder that already holds work
 * cannot destroy it. Same-volume renames keep this cheap.
 * @param {string} sourceDir - directory whose children move.
 * @param {string} targetDir - destination directory.
 * @param {boolean} overwrite - replace files that already exist.
 * @param {{ written: number, skipped: number }} tally - running counters.
 */
async function mergeInto(sourceDir, targetDir, overwrite, tally) {
  const entries = await fsp.readdir(sourceDir, { withFileTypes: true })
  for (const entry of entries) {
    const from = path.join(sourceDir, entry.name)
    const to = path.join(targetDir, entry.name)
    const taken = await pathExists(to)
    if (entry.isDirectory()) {
      if (taken) {
        const info = await fsp.stat(to).catch(() => null)
        if (info === null || !info.isDirectory()) {
          if (!overwrite) {
            tally.skipped += 1
            continue
          }
          await fsp.rm(to, { recursive: true, force: true })
        }
      }
      await fsp.mkdir(to, { recursive: true })
      await mergeInto(from, to, overwrite, tally)
      continue
    }
    if (taken) {
      if (!overwrite) {
        tally.skipped += 1
        continue
      }
      await fsp.rm(to, { recursive: true, force: true })
    }
    await fsp.rename(from, to)
    tally.written += 1
  }
}

/**
 * Restore an archive too large for the built-in reader by delegating to 7-Zip.
 * @param {{ archivePath: string, targetDir: string, sessionsRoot: string, overwrite?: boolean }} input -
 *   archive, destination and session store root.
 * @returns {Promise<{ manifest: object, targetDir: string, written: number, skipped: number, referenced: number, handoffDoc: string, sessionLog: string|null }>}
 */
export async function unpackWithSevenZip({ archivePath, targetDir, sessionsRoot, overwrite }) {
  if (await findSevenZip() === null) {
    throw new Error('这个压缩包超过内置解压上限（4 GB / ZIP64），需要安装 7-Zip 才能恢复；也可以直接用资源管理器解压压缩包里的 workspace/ 目录')
  }
  const names = await listArchive(archivePath)
  if (!names.includes('manifest.json')) throw new Error('这不是本插件的打包文件：缺少 manifest.json')

  await fsp.mkdir(targetDir, { recursive: true })
  const staging = await fsp.mkdtemp(path.join(path.dirname(targetDir), '.dsh-handoff-extract-'))
  try {
    await extractArchiveWithSevenZip({ archive: archivePath, targetDir: staging })
    const manifest = JSON.parse(await fsp.readFile(path.join(staging, 'manifest.json'), 'utf8'))
    if (manifest.format !== 'dsh-session-handoff') throw new Error(`格式不匹配：${String(manifest.format)}`)

    const hidden = path.join(targetDir, '.dsh-handoff')
    await fsp.mkdir(hidden, { recursive: true })
    for (const name of ['manifest.json', 'README.md', 'conversation', 'session']) {
      const from = path.join(staging, name)
      if (!(await pathExists(from))) continue
      const to = path.join(hidden, name)
      await fsp.rm(to, { recursive: true, force: true })
      await fsp.rename(from, to)
    }

    const tally = { written: 0, skipped: 0 }
    const referencedFrom = path.join(staging, 'referenced')
    let referenced = 0
    if (await pathExists(referencedFrom)) {
      const referencedTo = path.join(targetDir, 'referenced-files')
      const referencedTally = { written: 0, skipped: 0 }
      await fsp.mkdir(referencedTo, { recursive: true })
      await mergeInto(referencedFrom, referencedTo, overwrite === true, referencedTally)
      referenced = referencedTally.written
      tally.skipped += referencedTally.skipped
    }

    const workspaceFrom = path.join(staging, 'workspace')
    if (await pathExists(workspaceFrom)) {
      await mergeInto(workspaceFrom, targetDir, overwrite === true, tally)
    }

    const handoffDoc = path.join(targetDir, 'HANDOFF.md')
    await fsp.writeFile(handoffDoc, handoffDocText(manifest, tally.written, referenced > 0))

    let sessionLog = null
    const sessionFrom = path.join(hidden, 'session')
    if (manifest.workspace?.path && path.resolve(manifest.workspace.path) === targetDir && await pathExists(sessionFrom)) {
      const logDir = path.join(sessionFrom, manifest.session?.id ?? '')
      if (await pathExists(logDir)) {
        const destinationDir = path.join(sessionsRoot, mangleWorkspaceDir(targetDir), manifest.session?.id ?? 'session')
        await fsp.mkdir(destinationDir, { recursive: true })
        await fsp.cp(logDir, destinationDir, { recursive: true })
        sessionLog = destinationDir
      }
    }

    return { manifest, targetDir, written: tally.written, skipped: tally.skipped, referenced, handoffDoc, sessionLog }
  } finally {
    await fsp.rm(staging, { recursive: true, force: true })
  }
}

async function pathExists(target) {
  try {
    await fsp.stat(target)
    return true
  } catch {
    return false
  }
}


/** Beyond this size the archive is never read into memory on purpose. */
const LARGE_ARCHIVE_BYTES = 512 * 1024 * 1024

/** Beyond this size only 7-Zip can open it without risking the process. */
const HUGE_ARCHIVE_BYTES = 1536 * 1024 * 1024

/**
 * Decide how to open an archive.
 * - small: the built-in reader, with 7-Zip as an error fallback;
 * - 512 MB – 1.5 GB: 7-Zip when installed, otherwise the built-in reader (it fits
 *   in one buffer, so a machine without 7-Zip can still restore);
 * - beyond that: 7-Zip only.
 * @param {number} size - archive size in bytes.
 * @param {boolean} hasSevenZip - whether 7-Zip is available.
 * @returns {'internal'|'seven'|'seven-required'} the chosen engine.
 */
export function unpackRoute(size, hasSevenZip) {
  if (size > HUGE_ARCHIVE_BYTES) return 'seven-required'
  if (size > LARGE_ARCHIVE_BYTES) return hasSevenZip ? 'seven' : 'internal'
  return 'internal'
}

/** Restore a ZIP produced by {@link packSession}, whichever engine wrote it. */
async function unpackBundle(ctx, options) {
  const report = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  const archivePath = path.resolve(options.archivePath)
  const info = await fsp.stat(archivePath)
  const overwrite = options.force === true
  const sessionsRoot = await sessionsRootFor(ctx, options.sessionId)
  const targetDir = options.targetDir
    ? path.resolve(options.targetDir)
    : path.join(await defaultOutputDir(), `handoff-${slug(path.basename(archivePath, path.extname(archivePath)))}`)

  const restoreInternal = async () => {
    const buffer = await fsp.readFile(archivePath)
    const restored = await restoreHandoffArchive({
      archive: buffer,
      targetDir,
      overwrite,
      onProgress: ({ done, total }) => report({ phase: 'extract', done, total, text: '解压中' }),
    })
    let log
    try {
      log = await restoreSessionLog({ archive: buffer, manifest: restored.manifest, sessionsRoot, targetDir })
    } catch (error) {
      log = { restored: false, reason: error?.message ?? String(error) }
    }
    return {
      manifest: restored.manifest,
      targetDir,
      written: restored.written.length,
      skipped: restored.skipped.length,
      referenced: restored.referenced.length,
      handoffDoc: restored.handoffDoc,
      sessionLog: log.restored ? log.path : null,
      sessionReason: log.restored ? null : log.reason,
      engine: 'built-in',
      warnings: [],
    }
  }

  const restoreWithSevenZip = async () => {
    const viaSevenZip = await unpackWithSevenZip({ archivePath, targetDir, sessionsRoot, overwrite })
    return {
      ...viaSevenZip,
      sessionReason: viaSevenZip.sessionLog ? null : '目标目录与原始工作目录不同，或包内没有会话日志',
      engine: '7-Zip',
      warnings: [],
    }
  }

  let external
  report({ phase: 'extract', done: 0, total: null, text: '解压中' })
  const route = unpackRoute(info.size, await findSevenZip() !== null)
  if (route === 'seven-required') {
    throw new Error(`压缩包 ${formatBytes(info.size)} 超过内置解压上限，需要先安装 7-Zip 才能恢复；也可以直接用资源管理器解压包里的 workspace/ 目录`)
  }
  if (route === 'seven') {
    external = await restoreWithSevenZip()
  } else {
    try {
      external = await restoreInternal()
      if (info.size > LARGE_ARCHIVE_BYTES) {
        // A big archive read into memory: say so, the process peaked high.
        external.warnings.push(`未安装 7-Zip，已用内置解压（约占用 ${formatBytes(info.size)} 内存）`)
      }
    } catch (error) {
      // Small archives fall back to 7-Zip; nothing else can rescue this read.
      if (route === 'internal' && await findSevenZip() !== null) external = await restoreWithSevenZip()
      else throw error
    }
  }

  // Same absolute path → the original Session log is authoritative. Any other
  // folder → replay the dialogue as a new Session there, so the conversation
  // comes along regardless of where the files land.
  report({ phase: 'session', done: 0, total: null, text: '还原会话' })
  let imported = { imported: false, reason: external.sessionReason ?? '未尝试' }
  if (external.sessionLog === null) {
    try {
      imported = await importArchivedConversation(ctx, external.targetDir, { title: options.title, sessionId: options.sessionId })
    } catch (error) {
      imported = { imported: false, reason: error?.message ?? String(error) }
    }
  }

  const summary = [
    `已恢复到：${external.targetDir}`,
    `工作区文件 ${external.written} 个${external.skipped > 0 ? `（跳过已存在的 ${external.skipped} 个，要覆盖请加 --force）` : ''}`,
    `关联文件 ${external.referenced} 个`,
    external.sessionLog
      ? `原会话日志已写回会话库（重启 DSH 后出现在历史列表）：${external.sessionLog}`
      : imported.imported
        ? `对话已还原为新会话 ${imported.id}（${imported.turns} 轮${imported.workspaceCreated ? '，并已注册为工作区' : ''}）：在侧栏打开 ${external.targetDir} 即可看到`
        : `对话未还原（${imported.reason ?? '原因未知'}）`,
    `说明文档：${external.handoffDoc}`,
    ...external.warnings,
  ].join('；')
  report({ phase: 'done', text: '完成', archive: external.targetDir })
  return { ...external, summary, sessionRestored: external.sessionLog !== null, importedSession: imported.id ?? null }
}

function packUsage() {
  return '用法：/handoff-pack [--out <输出目录>] [--file <完整压缩包路径>] [--workspace <要打包的目录>] [--all] [--include-git] [--level fast|normal|max|store]'
}

function unpackUsage() {
  return '用法：/handoff-unpack <压缩包路径> [目标目录] [--force] [--title <对话名称>]'
}

/** Parse the flags shared by the command and the tool. */
function parsePackArgs(tokens, usage) {
  const options = { includeGit: false, all: false }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--out' || token === '-o') {
      options.out = tokens[index + 1]
      index += 1
      continue
    }
    if (token === '--file' || token === '-f') {
      options.file = tokens[index + 1]
      index += 1
      continue
    }
    if (token === '--workspace' || token === '-w') {
      options.workspace = tokens[index + 1]
      index += 1
      continue
    }
    if (token === '--level') {
      options.level = tokens[index + 1]
      index += 1
      continue
    }
    if (token === '--include-git') {
      options.includeGit = true
      continue
    }
    if (token === '--all') {
      options.all = true
      continue
    }
    if (token === '--inline') {
      options.inline = true
      continue
    }
    if (token.startsWith('--file=')) {
      options.file = token.slice('--file='.length)
      continue
    }
    if (token.startsWith('--out=')) {
      options.out = token.slice('--out='.length)
      continue
    }
    if (token.startsWith('--workspace=')) {
      options.workspace = token.slice('--workspace='.length)
      continue
    }
    if (token.startsWith('--level=')) {
      options.level = token.slice('--level='.length)
      continue
    }
    return { error: `无法识别的参数：${token}\n${usage()}` }
  }
  if (options.level !== undefined && LEVELS[options.level] === undefined) {
    return { error: `--level 只能是 ${Object.keys(LEVELS).join(' / ')}` }
  }
  return { options }
}

export function apply(ctx) {
  const track = (dispose) => {
    if (typeof dispose !== 'function') return undefined
    if (typeof ctx.effect === 'function') return ctx.effect(() => dispose)
    return dispose
  }

  // Housekeeping only: a failure here must never stop the plugin from loading.
  void pruneStateDir().catch(() => {})

  track(ctx.commands.register({
    name: 'handoff-plan',
    description: '预览打包结果：保存位置、将打包的文件夹与体积（确认对话框的数据来源）',
    recordInput: false,
    handler: async (invocation) => {
      const parsed = parsePackArgs(tokenize(invocation.rawInput ?? ''), packUsage)
      if (parsed.error) return { kind: 'error', text: parsed.error }
      try {
        const result = await planSession(ctx, { ...parsed.options, sessionId: invocation.agent?.id })
        const plan = result.plan
        // The Client reads the full plan from the file: the transcript keeps only
        // a one-line summary plus the marker it needs to resolve that file.
        // `--inline` is the degraded path for a Client that cannot read files.
        if (parsed.options.inline === true) return { kind: 'success', text: JSON.stringify(plan) }
        const text = `打包预览：${plan.folders.length} 个文件夹 / ${plan.totals.files} 个文件 / ${formatBytes(plan.totals.bytes)}\n@@plan-file: ${result.planFile}`
        return { kind: 'success', text }
      } catch (error) {
        return { kind: 'error', text: `无法生成打包计划：${error?.message ?? String(error)}` }
      }
    },
  }))

  track(ctx.commands.register({
    name: 'handoff-pack',
    description: '打包当前对话、工作区和对话引用到的文件，生成可带到另一台电脑的 ZIP（大工作区交给 7-Zip）',
    recordInput: false,
    handler: async (invocation) => {
      const parsed = parsePackArgs(tokenize(invocation.rawInput ?? ''), packUsage)
      if (parsed.error) return { kind: 'error', text: parsed.error }
      try {
        const result = await packSession(ctx, {
          ...parsed.options,
          sessionId: invocation.agent?.id,
        })
        const warning = result.warnings.length > 0 ? `\n注意：${result.warnings.join('；')}` : ''
        return { kind: 'success', text: `${result.summary}${warning}` }
      } catch (error) {
        return { kind: 'error', text: `打包失败：${error?.message ?? String(error)}` }
      }
    },
  }))

  track(ctx.commands.register({
    name: 'handoff-unpack-plan',
    description: '解压对话框的数据来源：最近打包的压缩包列表与默认目标目录（不写任何用户文件）',
    recordInput: false,
    handler: async (invocation) => {
      const sessionId = invocation.agent?.id
      if (!sessionId) return { kind: 'error', text: '没有可用的会话' }
      try {
        const result = await unpackPlan(sessionId)
        if ((invocation.rawInput ?? '').includes('--inline')) return { kind: 'success', text: JSON.stringify(result.plan) }
        return {
          kind: 'success',
          text: `解压预览：最近 ${result.plan.recents.length} 个可用的压缩包\n@@unpack-plan-file: ${result.planFile}`,
        }
      } catch (error) {
        return { kind: 'error', text: `无法生成解压预览：${error?.message ?? String(error)}` }
      }
    },
  }))

  track(ctx.commands.register({
    name: 'handoff-unpack',
    description: '恢复另一个 DSH 导出的对话与工作区压缩包',
    recordInput: false,
    handler: async (invocation) => {
      const tokens = tokenize(invocation.rawInput ?? '')
      if (tokens.length === 0) return { kind: 'error', text: unpackUsage() }
      const args = []
      let force = false
      let title
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]
        if (token === '--force') {
          force = true
          continue
        }
        if (token === '--title') {
          title = tokens[index + 1]
          index += 1
          continue
        }
        if (token.startsWith('--title=')) {
          title = token.slice('--title='.length)
          continue
        }
        args.push(token)
      }
      const [archivePath, targetDir] = args
      if (archivePath === undefined) return { kind: 'error', text: unpackUsage() }
      const sessionId = invocation.agent?.id
      const progressFile = progressFileFor(sessionId)
      let lastProgress = 0
      const report = async (snapshot) => {
        const now = Date.now()
        const final = snapshot.phase === 'done' || snapshot.phase === 'error'
        if (!final && now - lastProgress < 400) return
        lastProgress = now
        try {
          await writeJsonAtomic(progressFile, { ...snapshot, updatedAt: now })
        } catch {
          // progress is best effort
        }
      }
      try {
        const result = await unpackBundle(ctx, {
          archivePath,
          targetDir,
          force,
          title,
          sessionId,
          onProgress: snapshot => { void report(snapshot) },
        })
        return { kind: 'success', text: result.summary }
      } catch (error) {
        return { kind: 'error', text: `恢复失败：${error?.message ?? String(error)}` }
      }
    },
  }))

  try {
    track(ctx.tools.register({
      name: 'handoff_pack',
      description: '把当前对话、工作区以及对话里引用到的外部文件打包成一个 ZIP，用于在另一台电脑上继续这项工作。'
        + '大工作区交给 7-Zip 全量打包；返回压缩包路径与统计信息。恢复请在新机器上运行 /handoff-unpack。',
      parameters: {
        type: 'object',
        properties: {
          out: { type: 'string', description: '输出目录，默认选一个装得下的磁盘（优先下载目录）。' },
          file: { type: 'string', description: '完整压缩包路径；给出时优先于 out，父目录不存在会自动创建。' },
          workspace: { type: 'string', description: '要打包的目录，默认当前会话的工作目录。' },
          includeGit: { type: 'boolean', description: '是否一并打包 .git 目录（默认不打包）。' },
          all: { type: 'boolean', description: '不排除任何目录（含 node_modules、构建产物）。' },
          level: { type: 'string', description: '压缩强度：store / fast / normal / max，默认 fast。' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            archivePath: { type: 'string' },
            fileCount: { type: 'number' },
            referencedCount: { type: 'number' },
            eventCount: { type: 'number' },
            bytes: { type: 'number' },
            archiver: { type: 'string' },
            summary: { type: 'string' },
          },
          required: ['archivePath', 'summary'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '已打包') }],
      },
      execute: async (args, exec) => {
        const input = (args ?? {})
        const result = await packSession(ctx, {
          sessionId: exec?.agent?.id,
          workspaceRoot: typeof input.workspace === 'string' ? input.workspace : undefined,
          out: typeof input.out === 'string' ? input.out : undefined,
          file: typeof input.file === 'string' ? input.file : undefined,
          includeGit: input.includeGit === true,
          all: input.all === true,
          level: typeof input.level === 'string' ? input.level : undefined,
        })
        return {
          archivePath: result.archivePath,
          fileCount: result.manifest.workspace.fileCount,
          referencedCount: result.manifest.referenced.count,
          eventCount: result.manifest.session.eventCount,
          bytes: result.bytes,
          archiver: result.manifest.generator.archiver,
          summary: result.summary,
        }
      },
    }))
  } catch (error) {
    warn(ctx, `工具注册失败：${error?.message ?? error}`)
  }

  try {
    track(ctx.tools.register({
      name: 'handoff_plan',
      description: '预览打包：返回保存位置、将打包的顶层文件夹与体积、压缩引擎与目标磁盘剩余空间（不写任何文件）。',
      parameters: {
        type: 'object',
        properties: {
          out: { type: 'string', description: '输出目录。' },
          workspace: { type: 'string', description: '要打包的目录，默认当前会话的工作目录。' },
          includeGit: { type: 'boolean', description: '是否一并打包 .git。' },
          all: { type: 'boolean', description: '不排除任何目录。' },
          level: { type: 'string', description: 'store / fast / normal / max。' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            destination: { type: 'string' },
            folderCount: { type: 'number' },
            fileCount: { type: 'number' },
            bytes: { type: 'number' },
            engine: { type: 'string' },
            summary: { type: 'string' },
          },
          required: ['destination', 'summary'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '计划已生成') }],
      },
      execute: async (args, exec) => {
        const input = (args ?? {})
        const result = await planSession(ctx, {
          sessionId: exec?.agent?.id,
          workspaceRoot: typeof input.workspace === 'string' ? input.workspace : undefined,
          out: typeof input.out === 'string' ? input.out : undefined,
          includeGit: input.includeGit === true,
          all: input.all === true,
          level: typeof input.level === 'string' ? input.level : undefined,
        })
        const plan = result.plan
        return {
          destination: plan.destination,
          folderCount: plan.folders.length,
          fileCount: plan.totals.files,
          bytes: plan.totals.bytes,
          engine: plan.engine,
          summary: `将保存到：${plan.destination}；${plan.folders.length} 个文件夹 / ${plan.totals.files} 个文件 / ${formatBytes(plan.totals.bytes)}；引擎 ${plan.engine}（${plan.level}）`,
        }
      },
    }))
  } catch (error) {
    warn(ctx, `计划工具注册失败：${error?.message ?? error}`)
  }

  try {
    track(ctx.tools.register({
      name: 'handoff_unpack',
      description: '恢复另一个 DSH 导出的对话与工作区压缩包：工作区文件解到目标目录，写出 HANDOFF.md，并把对话还原成一个新会话挂到该目录的工作区。',
      parameters: {
        type: 'object',
        properties: {
          archive: { type: 'string', description: '压缩包的完整路径。' },
          target: { type: 'string', description: '恢复到的目录，默认下载目录下的 handoff-<名字>。' },
          force: { type: 'boolean', description: '覆盖目标目录里已存在的同名文件（默认不覆盖，跳过并报告）。' },
          title: { type: 'string', description: '还原出来的对话在侧栏显示的名字；默认沿用存档里的标题。' },
        },
        required: ['archive'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            targetDir: { type: 'string' },
            fileCount: { type: 'number' },
            sessionRestored: { type: 'boolean' },
            summary: { type: 'string' },
          },
          required: ['targetDir', 'summary'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '已恢复') }],
      },
      execute: async (args, exec) => {
        const input = (args ?? {})
        const result = await unpackBundle(ctx, {
          archivePath: input.archive,
          targetDir: typeof input.target === 'string' ? input.target : undefined,
          force: input.force === true,
          title: typeof input.title === 'string' ? input.title : undefined,
          sessionId: exec?.agent?.id,
        })
        return {
          targetDir: result.targetDir,
          fileCount: result.manifest.workspace?.fileCount ?? 0,
          sessionRestored: result.sessionRestored,
          summary: result.summary,
        }
      },
    }))
  } catch (error) {
    warn(ctx, `恢复工具注册失败：${error?.message ?? error}`)
  }
}

export const version = PLUGIN_VERSION
export { packUsage, unpackUsage }
