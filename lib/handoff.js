/**
 * Portable DSH handoff packing: a dependency-free ZIP writer/reader plus the
 * workspace walker, transcript renderer and archive assembly used by the Host
 * plugin. Nothing here touches DSH APIs, so it can be exercised with plain Node.
 * @module dsh-session-handoff/handoff
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

const FORMAT = 'dsh-session-handoff'
const FORMAT_VERSION = 1

/** ZIP general-purpose flag bit 11: entry names are UTF-8. */
const FLAG_UTF8 = 0x0800
const LOC = 0x04034b50
const CEN = 0x02014b50
const EOCD = 0x06054b50

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let value = i
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1
    table[i] = value >>> 0
  }
  return table
})()

/**
 * Compute the ZIP CRC-32 of one buffer.
 * @param {Buffer} input - bytes to checksum.
 * @returns {number} unsigned 32-bit checksum.
 */
function crc32(input) {
  let value = 0xFFFFFFFF
  for (let index = 0; index < input.length; index += 1) {
    value = CRC_TABLE[(value ^ input[index]) & 0xFF] ^ (value >>> 8)
  }
  return (value ^ 0xFFFFFFFF) >>> 0
}

/**
 * Convert a timestamp into the MS-DOS date and time pair a ZIP entry stores.
 * @param {Date|number|undefined} when - moment to encode.
 * @returns {{ time: number, date: number }} packed DOS fields.
 */
function dosDateTime(when) {
  const date = when instanceof Date ? when : new Date(when ?? Date.now())
  const year = Math.min(2107, Math.max(1980, date.getFullYear()))
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/**
 * Build a ZIP archive in memory.
 * @param {Array<{ name: string, data: Buffer, mtime?: number|Date }>} entries - files to store.
 * @param {{ level?: number }} [options] - deflate level; 0 stores without compression.
 * @returns {Buffer} the complete archive.
 */
export function createZip(entries, options = {}) {
  if (entries.length > 0xFFFF) throw new Error(`too many archive entries (${entries.length}); the ZIP limit is 65535`)
  const level = options.level ?? 6
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = entry.data
    const deflated = level > 0 ? deflateRawSync(data, { level }) : data
    const useDeflate = level > 0 && deflated.length < data.length
    const body = useDeflate ? deflated : data
    const method = useDeflate ? 8 : 0
    const { time, date } = dosDateTime(entry.mtime)
    const checksum = crc32(data)
    if (offset > 0xFFFFFFFF) throw new Error('archive exceeds the 4 GiB ZIP limit')

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOC, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, body)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(CEN, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(FLAG_UTF8, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt16LE(time, 12)
    header.writeUInt16LE(date, 14)
    header.writeUInt32LE(checksum, 16)
    header.writeUInt32LE(body.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0o644 << 16, 38)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)

    offset += local.length + name.length + body.length
  }

  const centralSize = central.reduce((total, chunk) => total + chunk.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(EOCD, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...chunks, ...central, end])
}

/**
 * Read every entry of a ZIP archive created by {@link createZip} (or any
 * store/deflate archive without data descriptors).
 * @param {Buffer} archive - complete archive bytes.
 * @returns {Array<{ name: string, data: Buffer }>} decompressed entries in central-directory order.
 */
/**
 * Read the Info-ZIP Unicode Path extra field (0x7075) that archivers such as
 * 7-Zip add when a file name cannot be represented in the legacy code page.
 * @param {Buffer} extra - extra-field bytes.
 * @param {Buffer} rawName - the legacy name bytes the field refers to.
 * @returns {string|null} the UTF-8 name, when the field is valid for that name.
 */
function unicodePathName(extra, rawName) {
  let cursor = 0
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor)
    const size = extra.readUInt16LE(cursor + 2)
    if (cursor + 4 + size > extra.length) break
    if (id === 0x7075 && size >= 6) {
      const version = extra[cursor + 4]
      const expected = extra.readUInt32LE(cursor + 5)
      if (version === 1 && expected === crc32(rawName)) {
        return extra.subarray(cursor + 9, cursor + 4 + size).toString('utf8')
      }
    }
    cursor += 4 + size
  }
  return null
}

export function readZip(archive) {
  let end = -1
  const floor = Math.max(0, archive.length - 22 - 0xFFFF)
  for (let cursor = archive.length - 22; cursor >= floor; cursor -= 1) {
    if (archive.readUInt32LE(cursor) === EOCD) {
      end = cursor
      break
    }
  }
  if (end < 0) throw new Error('not a ZIP archive: no end-of-central-directory record')
  const count = archive.readUInt16LE(end + 10)
  let cursor = archive.readUInt32LE(end + 16)
  const entries = []
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(cursor) !== CEN) throw new Error('corrupt ZIP: bad central-directory entry')
    const method = archive.readUInt16LE(cursor + 10)
    const checksum = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const rawName = archive.subarray(cursor + 46, cursor + 46 + nameLength)
    const centralExtra = archive.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength)
    cursor += 46 + nameLength + extraLength + commentLength
    let name = unicodePathName(centralExtra, rawName) ?? rawName.toString('utf8')
    name = name.replace(/\\/gu, '/')
    if (name.endsWith('/')) continue

    if (archive.readUInt32LE(localOffset) !== LOC) throw new Error(`corrupt ZIP: bad local header for ${name}`)
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const localExtra = archive.subarray(localOffset + 30 + localNameLength, localOffset + 30 + localNameLength + localExtraLength)
    if (name === rawName.toString('utf8')) {
      const fromLocal = unicodePathName(localExtra, rawName)
      if (fromLocal !== null) name = fromLocal.replace(/\\/gu, '/')
    }
    const start = localOffset + 30 + localNameLength + localExtraLength
    const body = archive.subarray(start, start + compressedSize)
    const data = method === 0 ? Buffer.from(body) : method === 8 ? inflateRawSync(body) : undefined
    if (data === undefined) throw new Error(`unsupported ZIP compression method ${method} for ${name}`)
    const actual = crc32(data)
    if (actual !== checksum) throw new Error(`checksum mismatch for ${name}`)
    entries.push({ name, data })
  }
  return entries
}

/** Directories that never travel: build output and dependency caches are reproducible. */
export const DEFAULT_EXCLUDE_DIRS = [
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache', '.vite',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.gradle', '.idea', 'coverage', '.nyc_output', '.yarn', '.pnpm-store',
]

/** Limits and traversal policy for one pack. */
export const DEFAULT_PACK_OPTIONS = Object.freeze({
  excludeDirs: DEFAULT_EXCLUDE_DIRS,
  maxFiles: 5000,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxReferencedFiles: 200,
  maxReferencedFileBytes: 8 * 1024 * 1024,
  maxReferencedTotalBytes: 64 * 1024 * 1024,
  includeGit: false,
  followSymlinks: false,
})

/**
 * Turn an absolute workspace path into the directory name DSH uses inside its
 * session store (`~/.dsh/sessions/<name>/<sessionId>/`).
 * @param {string} absolutePath - workspace directory.
 * @returns {string} mangled store directory name.
 */
export function mangleWorkspaceDir(absolutePath) {
  let encoded = ''
  for (const character of absolutePath) {
    if (character === '\\' || character === '/') encoded += '-'
    else if (character === ':') continue
    else if (/^[A-Za-z0-9._-]$/u.test(character)) encoded += character
    else encoded += `~${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return `--${encoded}--`
}

function toPosix(relative) {
  return relative.split(path.sep).join('/')
}

/**
 * Walk a workspace and read every portable file into memory.
 * @param {string} root - absolute workspace directory.
 * @param {object} [options] - {@link DEFAULT_PACK_OPTIONS} overrides.
 * @returns {Promise<{ files: Array<{ relative: string, data: Buffer, size: number, mtime: number }>, skipped: Array<{ relative: string, reason: string }>, totalBytes: number, truncated: boolean }>}
 *   readable files, per-path skip reasons, and the summed size.
 */
export async function collectWorkspace(root, options = {}) {
  const settings = { ...DEFAULT_PACK_OPTIONS, ...options }
  const excluded = new Set(
    (settings.includeGit ? settings.excludeDirs.filter(name => name !== '.git') : settings.excludeDirs)
      .map(name => name.toLowerCase()),
  )
  const files = []
  const skipped = []
  let totalBytes = 0
  let truncated = false

  const walk = async (directory, prefix) => {
    if (truncated) return
    let entries
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true })
    } catch (error) {
      skipped.push({ relative: prefix || '.', reason: `unreadable: ${error.code ?? error.message}` })
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (truncated) return
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isSymbolicLink()) {
        skipped.push({ relative, reason: 'symbolic link' })
        continue
      }
      if (entry.isDirectory()) {
        if (excluded.has(entry.name.toLowerCase())) {
          skipped.push({ relative: `${relative}/`, reason: 'excluded directory' })
          continue
        }
        await walk(path.join(directory, entry.name), relative)
        continue
      }
      if (!entry.isFile()) {
        skipped.push({ relative, reason: 'not a regular file' })
        continue
      }
      if (files.length >= settings.maxFiles) {
        truncated = true
        skipped.push({ relative: prefix || '.', reason: `已打包 ${files.length} 个文件后达到文件数上限，剩余内容未遍历` })
        return
      }
      const absolute = path.join(directory, entry.name)
      let info
      try {
        info = await fsp.stat(absolute)
      } catch (error) {
        skipped.push({ relative, reason: `unreadable: ${error.code ?? error.message}` })
        continue
      }
      if (info.size > settings.maxFileBytes) {
        skipped.push({ relative, reason: `single file larger than ${settings.maxFileBytes} bytes` })
        continue
      }
      if (totalBytes + info.size > settings.maxTotalBytes) {
        truncated = true
        skipped.push({ relative: prefix || '.', reason: `已打包 ${totalBytes} 字节后达到总量上限，剩余内容未遍历` })
        return
      }
      let data
      try {
        data = await fsp.readFile(absolute)
      } catch (error) {
        skipped.push({ relative, reason: `unreadable: ${error.code ?? error.message}` })
        continue
      }
      totalBytes += data.length
      files.push({ relative, data, size: data.length, mtime: info.mtimeMs })
    }
  }

  await walk(root, '')
  return { files, skipped, totalBytes, truncated }
}

const PATH_PATTERN = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?]+|\/(?:[^\s"'`<>|*?/]+\/)+[^\s"'`<>|*?/]+)/gu

/** Tool-output spills, dependency trees and private store directories are never worth carrying. */
const NOISE_PATH = /(^|[\\/])(dsh-spill-[^\\/]+|node_modules|\.git|__pycache__)([\\/]|$)/iu

/** Archives this plugin produced are outputs, not inputs. */
const OWN_ARCHIVE = /dsh-handoff-[^\\/]*\.zip$/iu

function stringsIn(node, sink, depth = 0) {
  if (depth > 8 || node === null || node === undefined) return
  if (typeof node === 'string') {
    sink.push(node)
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) stringsIn(item, sink, depth + 1)
    return
  }
  if (typeof node === 'object') {
    for (const value of Object.values(node)) stringsIn(value, sink, depth + 1)
  }
}

/** Stored events wrap their payload in `data`; accept both shapes. */
function payloadOf(event) {
  if (event && typeof event === 'object' && 'data' in event && event.data !== null && typeof event.data === 'object') {
    return event.data
  }
  return event ?? {}
}

/** The human-facing title recorded by the Session title events, when present. */
export function titleOf(events) {
  let title
  for (const event of events) {
    if (event?.type !== 'session/title') continue
    const candidate = payloadOf(event).title
    if (typeof candidate === 'string' && candidate.trim() !== '') title = candidate.trim()
  }
  return title
}

/**
 * Find files the conversation touched but the workspace does not contain:
 * absolute paths that appear in tool arguments, tool results and user text.
 * @param {ReadonlyArray<object>} events - session events.
 * @param {{ workspaceRoot: string, excludeRoots?: string[], maxFiles?: number, maxBytes?: number }} options -
 *   workspace to exclude and limits.
 * @returns {Promise<{ files: Array<{ relative: string, source: string, data: Buffer, size: number }>, truncated: boolean }>}
 *   the discovered files and whether a limit cut the scan short.
 */
async function collectReferencedFiles(events, options) {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const excludeRoots = (options.excludeRoots ?? []).map(root => path.resolve(root))
  const maxFiles = options.maxFiles ?? DEFAULT_PACK_OPTIONS.maxReferencedFiles
  const maxBytes = options.maxBytes ?? DEFAULT_PACK_OPTIONS.maxReferencedFileBytes
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_PACK_OPTIONS.maxReferencedTotalBytes
  const isInside = (candidate, root) => {
    const relative = path.relative(root, candidate)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  }

  const seen = new Set()
  const found = []
  let foundBytes = 0
  let truncated = false
  for (const event of events) {
    if (truncated) break
    if (event?.type !== 'tool/call' && event?.type !== 'tool/result' && event?.type !== 'user/message') continue
    const payload = payloadOf(event)
    const strings = []
    stringsIn(payload.arguments, strings)
    stringsIn(payload.message, strings)
    stringsIn(payload.content, strings)
    for (const text of strings) {
      if (truncated) break
      for (const match of text.matchAll(PATH_PATTERN)) {
        if (truncated) break
        let candidate = match[0].replace(/[.,;:)\]}]+$/u, '')
        if (candidate.length < 4 || candidate.length > 400) continue
        const absolute = path.resolve(candidate)
        const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute
        if (seen.has(key)) continue
        seen.add(key)
        if (isInside(absolute, workspaceRoot)) continue
        if (excludeRoots.some(root => isInside(absolute, root))) continue
        if (NOISE_PATH.test(absolute) || OWN_ARCHIVE.test(absolute)) continue
        let info
        try {
          info = await fsp.stat(absolute)
        } catch {
          continue
        }
        if (!info.isFile() || info.size === 0 || info.size > maxBytes) continue
        // Files are kept in memory until the archive is written, so the total matters more
        // than any single file: 200 x 8 MiB would be 1.6 GiB of RAM and archive.
        if (foundBytes + info.size > maxTotalBytes) {
          truncated = true
          break
        }
        let data
        try {
          data = await fsp.readFile(absolute)
        } catch {
          continue
        }
        found.push({ absolute, source: event.type, data, size: data.length })
        foundBytes += data.length
        if (found.length >= maxFiles) break
      }
      if (found.length >= maxFiles) break
    }
    if (found.length >= maxFiles) break
  }

  const used = new Set()
  const files = found.map((entry) => {
    let relative = entry.absolute.replace(/^[A-Za-z]:/u, '').split(/[\\/]+/u).filter(Boolean).join('/')
    while (used.has(relative)) relative = `_${relative}`
    used.add(relative)
    return { relative: `referenced/${relative}`, source: entry.source, data: entry.data, size: entry.size }
  })
  return { files, truncated }
}

function truncate(text, limit) {
  if (typeof text !== 'string') return ''
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…（已截断，原长 ${text.length} 字符）`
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

/**
 * Render a readable Markdown transcript from stored session events.
 * @param {ReadonlyArray<object>} events - session events.
 * @param {{ sessionId: string, cwd?: string, createdAt?: number, title?: string }} meta - session identity.
 * @returns {string} Markdown document.
 */
export function renderTranscript(events, meta) {
  const lines = [
    `# 对话转录 · ${meta.title ?? meta.sessionId}`,
    '',
    `- 会话 ID：\`${meta.sessionId}\``,
    `- 工作目录：\`${meta.cwd ?? '（未知）'}\``,
    meta.createdAt ? `- 创建时间：${new Date(meta.createdAt).toISOString()}` : '',
    `- 事件总数：${events.length}`,
    '',
    '> 这份转录由 DSH 插件「对话与工作区打包」生成，便于在另一台电脑上快速了解上下文。',
    '> 逐字记录见本包内 `session/` 下的原始日志。',
    '',
    '---',
    '',
  ].filter(line => line !== '')

  let injected = 0
  for (const event of events) {
    const payload = payloadOf(event)
    if (event?.type === 'user/message') {
      const source = payload.source
      const kind = typeof source === 'string' ? source : source?.kind
      const text = textOf(payload.content).trim()
      if (text === '') continue
      if (kind !== undefined && kind !== 'user' && kind !== 'prompt') {
        injected += 1
        continue
      }
      lines.push('## 用户', '', truncate(text, 8000), '')
      continue
    }
    if (event?.type === 'assistant/message') {
      const text = textOf(payload.message?.content ?? payload.content).trim()
      if (text === '') continue
      lines.push('## 助手', '', truncate(text, 12000), '')
      continue
    }
    if (event?.type === 'tool/call') {
      const args = String(payload.arguments ?? '')
      lines.push(`- **工具调用** \`${payload.name ?? '未知'}\`：\`${truncate(args, 600).replace(/\n/gu, ' ')}\``)
      continue
    }
    if (event?.type === 'tool/result') {
      const text = textOf(payload.message?.content ?? payload.content).trim()
      if (text !== '') lines.push(`  - 结果：${truncate(text, 1200).replace(/\n/gu, '\n    ')}`)
      continue
    }
  }

  if (injected > 0) lines.push('', '---', '', `（另有 ${injected} 条注入的上下文、系统提醒与技能内容，已略去。）`)
  return `${lines.join('\n').trimEnd()}\n`
}

function readmeFor(manifest) {
  const session = manifest.session
  const workspace = manifest.workspace
  return `# 在另一台电脑上恢复这个工作区

这个压缩包由 DSH 插件「对话与工作区打包」生成，包含一次对话的全部文件与上下文。

- 对话：\`${session.id}\`${session.title ? `（${session.title}）` : ''}
- 原工作目录：\`${workspace.path}\`
- 导出时间：${manifest.createdAt}
- 工作区文件：${workspace.fileCount} 个，共 ${formatBytes(workspace.totalBytes)}
- 关联文件（工作区之外、对话里引用过的）：${manifest.referenced.count} 个

## 一、自动恢复（推荐，需要在装有 DSH 的电脑上）

在 DSH 对话里执行：

\`\`\`
/handoff-unpack <这个压缩包的完整路径>
\`\`\`

可加第二个参数指定恢复目录：

\`\`\`
/handoff-unpack D:\\备份\\handoff.zip E:\\projects\\my-project
\`\`\`

恢复后到目标目录里打开新的 DSH 对话，先读 \`HANDOFF.md\`，就能接上原来的上下文。

## 二、手动恢复

1. 解压后把 \`workspace/\` 里的内容放到目标目录；
2. \`referenced/\` 是原对话里用过、但不在工作区里的文件，按需放回原位置；
3. \`conversation/transcript.md\` 是完整对话转录，可直接阅读；
4. \`session/\` 里是原始会话日志（DSH 内部格式），若要还原对话历史，见 \`manifest.json\` 里的 \`session.storeRelativePath\`。

> 说明：会话日志是 DSH 的追加式存储，只有目标工作目录与 \`${workspace.path}\` 完全一致时，
> 自动恢复才会把日志写回 DSH 的会话库；重启 DSH（或新开一个会话）后，这次对话会重新出现在历史列表里。
`
}

/**
 * Format a byte count for humans.
 * @param {number} bytes - size in bytes.
 * @returns {string} human readable size.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/**
 * Build the complete handoff archive.
 * @param {object} input - everything one pack needs.
 * @param {string} input.workspaceRoot - absolute workspace directory.
 * @param {{ id: string, title?: string, cwd?: string, createdAt?: number, locationPath?: string, storeRelativePath?: string, events?: ReadonlyArray<object> }} input.session - session identity and (when readable) its events.
 * @param {object} [input.options] - {@link DEFAULT_PACK_OPTIONS} overrides.
 * @param {string} [input.pluginVersion] - version of the packing plugin.
 * @param {string[]} [input.excludeRoots] - paths never worth copying (session store, temp).
 * @returns {Promise<{ buffer: Buffer, manifest: object, manifestJson: string, transcript: string, skipped: Array<{ relative: string, reason: string }>, warnings: string[] }>}
 *   archive bytes and the accounting behind them.
 */

/**
 * Build every file of the archive that is not workspace content: manifest,
 * restore instructions, transcript, structured events and the raw session log.
 * @param {object} input - metadata inputs.
 * @param {string} input.workspaceRoot - absolute workspace directory.
 * @param {object} input.session - session identity, events and log location.
 * @param {object} [input.options] - pack options.
 * @param {string} [input.pluginVersion] - packing plugin version.
 * @param {string[]} [input.excludeRoots] - paths whose files are never referenced content.
 * @param {{ fileCount: number, totalBytes: number, truncated?: boolean, skipped?: Array }} input.workspaceStats -
 *   measured workspace totals.
 * @param {string|null} [input.archiver] - archiver used for workspace content.
 * @returns {Promise<{ files: Map<string, Buffer>, manifest: object, manifestJson: string, transcript: string, warnings: string[], skipped: Array }>}
 *   metadata files keyed by archive path, plus the manifest describing the pack.
 */
export async function buildMetadata(input) {
  const settings = { ...DEFAULT_PACK_OPTIONS, ...(input.options ?? {}) }
  const warnings = []
  const stats = input.workspaceStats ?? { fileCount: 0, totalBytes: 0, truncated: false, skipped: [] }
  if (stats.truncated) {
    warnings.push(`工作区超过内置写入上限，只打包了 ${stats.fileCount} 个文件（${formatBytes(stats.totalBytes)}）；用 7-Zip 模式或 --workspace 指定更小的目录`)
  }

  const events = input.session.events ?? []
  const discovered = events.length === 0
    ? { files: [], truncated: false }
    : await collectReferencedFiles(events, {
      workspaceRoot: input.workspaceRoot,
      excludeRoots: input.excludeRoots ?? [],
      maxFiles: settings.maxReferencedFiles,
      maxBytes: settings.maxReferencedFileBytes,
      maxTotalBytes: settings.maxReferencedTotalBytes,
    })
  const referenced = discovered.files
  if (discovered.truncated) {
    warnings.push(`对话引用的外部文件超过 ${formatBytes(settings.maxReferencedTotalBytes)} 上限，只收集了 ${referenced.length} 个`)
  }

  const files = new Map()
  for (const file of referenced) files.set(file.relative, file.data)

  let rawLogName
  if (input.session.locationPath) {
    try {
      const raw = await fsp.readFile(input.session.locationPath)
      rawLogName = `session/${input.session.id}/${path.basename(input.session.locationPath)}`
      files.set(rawLogName, raw)
    } catch (error) {
      warnings.push(`无法读取会话原始日志：${error.code ?? error.message}`)
    }
  } else {
    warnings.push('未能定位会话原始日志，包内只有转录文本')
  }

  const title = input.session.title ?? titleOf(events)
  const transcript = events.length === 0
    ? `# 对话转录 · ${title ?? input.session.id}\n\n（本次未能读取会话事件，仅打包了工作区文件。）\n`
    : renderTranscript(events, {
      sessionId: input.session.id,
      cwd: input.session.cwd,
      createdAt: input.session.createdAt,
      title,
    })
  files.set('conversation/transcript.md', Buffer.from(transcript, 'utf8'))
  files.set('conversation/session.json', Buffer.from(JSON.stringify({
    id: input.session.id,
    title,
    cwd: input.session.cwd,
    createdAt: input.session.createdAt,
    eventCount: events.length,
    events,
  }, undefined, 2), 'utf8'))

  const manifest = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    generator: {
      plugin: 'dsh-session-handoff',
      pluginVersion: input.pluginVersion ?? input.dshVersion ?? null,
      archiver: input.archiver ?? 'built-in',
      node: process.version,
      platform: process.platform,
    },
    session: {
      id: input.session.id,
      title: title ?? null,
      cwd: input.session.cwd ?? null,
      createdAt: input.session.createdAt ?? null,
      eventCount: events.length,
      rawLog: rawLogName ?? null,
      storeRelativePath: input.session.storeRelativePath ?? null,
    },
    workspace: {
      path: input.workspaceRoot,
      storeDirectory: mangleWorkspaceDir(input.workspaceRoot),
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
      truncated: stats.truncated === true,
      measuredFrom: stats.measuredFrom ?? 'scan',
      includeGit: settings.includeGit === true,
    },
    referenced: {
      count: referenced.length,
      files: referenced.map(file => ({
        name: file.relative,
        source: file.source,
        size: file.size,
        sha256: createHash('sha256').update(file.data).digest('hex').slice(0, 16),
      })),
    },
    skipped: (stats.skipped ?? []).slice(0, 200),
    warnings,
  }
  const manifestJson = `${JSON.stringify(manifest, undefined, 2)}\n`
  files.set('manifest.json', Buffer.from(manifestJson, 'utf8'))
  files.set('README.md', Buffer.from(readmeFor(manifest), 'utf8'))

  return { files, manifest, manifestJson, transcript, warnings, skipped: stats.skipped ?? [] }
}

/**
 * Build the complete handoff archive in memory with the built-in ZIP writer.
 * Bounded by {@link DEFAULT_PACK_OPTIONS}; use the 7-Zip builder for big trees.
 * @param {object} input - everything one pack needs.
 * @param {string} input.workspaceRoot - absolute workspace directory.
 * @param {object} input.session - session identity, events and log location.
 * @param {object} [input.options] - {@link DEFAULT_PACK_OPTIONS} overrides.
 * @param {string} [input.pluginVersion] - packing plugin version.
 * @param {string[]} [input.excludeRoots] - paths never copied as referenced content.
 * @returns {Promise<{ buffer: Buffer, manifest: object, manifestJson: string, transcript: string, skipped: Array, warnings: string[] }>}
 *   archive bytes and the accounting behind them.
 */
export async function buildHandoffArchive(input) {
  const settings = { ...DEFAULT_PACK_OPTIONS, ...(input.options ?? {}) }
  const workspace = await collectWorkspace(input.workspaceRoot, settings)
  const metadata = await buildMetadata({
    ...input,
    options: settings,
    archiver: 'built-in',
    workspaceStats: {
      fileCount: workspace.files.length,
      totalBytes: workspace.totalBytes,
      truncated: workspace.truncated,
      skipped: workspace.skipped,
    },
  })
  const entries = workspace.files.map(file => ({
    name: `workspace/${file.relative}`,
    data: file.data,
    mtime: file.mtime,
  }))
  for (const [name, data] of metadata.files) entries.push({ name, data })
  return {
    buffer: createZip(entries),
    manifest: metadata.manifest,
    manifestJson: metadata.manifestJson,
    transcript: metadata.transcript,
    skipped: workspace.skipped,
    warnings: metadata.warnings,
  }
}

/**
 * Reject archive entry names that could escape the extraction root.
 * @param {string} name - entry name from the archive.
 * @returns {string} the same name in POSIX form.
 */
function safeEntryName(name) {
  const normalized = name.replace(/\\/gu, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) throw new Error(`拒绝绝对路径条目：${name}`)
  const parts = normalized.split('/')
  if (parts.some(part => part === '..')) throw new Error(`拒绝越界路径条目：${name}`)
  return normalized
}

/** Whether a path exists at all. */
async function exists(target) {
  try {
    await fsp.access(target)
    return true
  } catch {
    return false
  }
}

/**
 * Build the writer used by a restore. Two jobs, both about not damaging the
 * machine the archive lands on:
 *  - never replace a file the user already has, unless `overwrite` is set;
 *  - never follow a directory link (junction) that leaves the destination.
 * A lexical `path.relative` check cannot see a junction sitting inside the
 * destination, so the nearest existing ancestor is resolved for real.
 * @param {string} base - destination root.
 * @param {boolean} overwrite - replace existing files when true.
 * @returns {Promise<(relative: string, data: Buffer) => Promise<'written'|'skipped'>>} the writer.
 */
async function createWriter(base, overwrite) {
  await fsp.mkdir(base, { recursive: true })
  const baseReal = await fsp.realpath(base)
  const insideCache = new Map()

  const staysInside = async (directory) => {
    if (insideCache.has(directory)) return insideCache.get(directory)
    let probe = directory
    for (;;) {
      try {
        const info = await fsp.stat(probe)
        if (info.isDirectory()) break
      } catch {
        // not there: walk up to the nearest existing ancestor
      }
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    let real
    try {
      real = await fsp.realpath(probe)
    } catch {
      real = baseReal
    }
    const inside = real === baseReal || !path.relative(baseReal, real).startsWith('..')
    insideCache.set(directory, inside)
    return inside
  }

  return async (relative, data) => {
    const destination = path.join(base, ...relative.split('/'))
    const insideBase = path.relative(base, destination)
    if (insideBase.startsWith('..') || path.isAbsolute(insideBase)) throw new Error(`拒绝越界写入：${relative}`)
    if (overwrite === false && await exists(destination)) return 'skipped'
    const parent = path.dirname(destination)
    if (!(await staysInside(parent))) throw new Error(`拒绝写入目录联接之外：${relative}`)
    await fsp.mkdir(parent, { recursive: true })
    await fsp.writeFile(destination, data)
    return 'written'
  }
}

/**
 * Restore a handoff archive into a directory.
/**
 * The single source of the HANDOFF.md text, used by both restore engines.
 * @param {object} manifest - archive manifest.
 * @param {number} restoredCount - how many workspace files landed.
 * @param {boolean} hasReferenced - whether related files came along.
 * @returns {string} Markdown body.
 */
export function handoffDocText(manifest, restoredCount, hasReferenced) {
  return [
    '# 交接说明（由 DSH 对话与工作区打包插件生成）',
    '',
    `- 原会话：\`${manifest.session?.id ?? '未知'}\`${manifest.session?.title ? `（${manifest.session.title}）` : ''}`,
    `- 原工作目录：\`${manifest.workspace?.path ?? '未知'}\``,
    `- 打包时间：${manifest.createdAt}`,
    `- 已恢复文件：${restoredCount} 个`,
    '',
    '继续工作的建议：',
    '',
    '1. 先读完这份说明，再读 `.dsh-handoff/conversation/transcript.md`（完整对话转录）与 `.dsh-handoff/conversation/session.json`（结构化对话事件）。',
    '2. 工作区文件已按原相对路径就位。',
    hasReferenced
      ? '3. 工作区之外的关联文件在 `referenced-files/` 里，按需放回原位。'
      : '3. 这次对话没有引用工作区之外的文件，所以没有 `referenced-files/`。',
    '4. 原始会话日志在 `.dsh-handoff/session/` 下，仅作存档。',
    '',
  ].join('\n')
}

/**
 * Restore a handoff archive into a directory.
 * @param {object} input - restore inputs.
 * @param {Buffer} input.archive - archive bytes.
 * @param {string} input.targetDir - directory that receives `workspace/` contents.
 * @param {string} [input.referencedDir] - directory that receives `referenced/` contents.
 * @param {boolean} [input.overwrite] - replace existing files; off unless explicitly true.
 * @param {(progress: { done: number, total: number }) => void} [input.onProgress] - extraction progress.
 * @returns {Promise<{ manifest: object, written: string[], skipped: string[], referenced: string[], handoffDoc: string }>} restore accounting.
 */
export async function restoreHandoffArchive(input) {
  const targetDir = path.resolve(input.targetDir)
  const referencedDir = path.resolve(input.referencedDir ?? path.join(targetDir, 'referenced-files'))
  const overwrite = input.overwrite === true
  const entries = readZip(input.archive)
  const manifestEntry = entries.find(entry => entry.name === 'manifest.json')
  if (!manifestEntry) throw new Error('这不是本插件的打包文件：缺少 manifest.json')
  let manifest
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  } catch (error) {
    throw new Error(`manifest.json 无法解析：${error.message}`)
  }
  if (manifest.format !== FORMAT) throw new Error(`格式不匹配：${String(manifest.format)}`)

  const written = []
  const skipped = []
  const referenced = []
  const others = new Map()
  const fileEntries = entries.filter(entry => {
    const normalized = entry.name.replace(/\\/gu, '/')
    return normalized.startsWith('workspace/') || normalized.startsWith('referenced/')
  }).length
  let placed = 0
  const targetWriter = await createWriter(targetDir, overwrite)
  const referencedWriter = await createWriter(referencedDir, overwrite)

  for (const entry of entries) {
    const name = safeEntryName(entry.name)
    if (name === 'manifest.json' || name === 'README.md') {
      others.set(name, entry.data)
      continue
    }
    if (name === 'conversation/transcript.md' || name === 'conversation/session.json') {
      others.set(name, entry.data)
      continue
    }
    if (name.startsWith('session/')) {
      others.set(name, entry.data)
      continue
    }
    const isWorkspace = name.startsWith('workspace/')
    const isReferenced = name.startsWith('referenced/')
    if (!isWorkspace && !isReferenced) continue
    const relative = isWorkspace ? name.slice('workspace/'.length) : name.slice('referenced/'.length)
    const outcome = await (isWorkspace ? targetWriter : referencedWriter)(relative, entry.data)
    if (outcome === 'skipped') {
      skipped.push(relative)
      continue
    }
    if (isWorkspace) written.push(relative)
    else referenced.push(relative)
    placed += 1
    if (typeof input.onProgress === 'function' && placed % 200 === 0) input.onProgress({ done: placed, total: fileEntries })
  }

  if (typeof input.onProgress === 'function') input.onProgress({ done: placed, total: fileEntries })

  // The bookkeeping under `.dsh-handoff/` always reflects this restore, so it is
  // rewritten even when workspace files were skipped.
  const handoffDoc = path.join(targetDir, 'HANDOFF.md')
  await fsp.mkdir(path.join(targetDir, '.dsh-handoff'), { recursive: true })
  await fsp.writeFile(handoffDoc, handoffDocText(manifest, written.length, referenced.length > 0))
  for (const [name, data] of others) {
    const destination = path.join(targetDir, '.dsh-handoff', ...name.split('/'))
    await fsp.mkdir(path.dirname(destination), { recursive: true })
    await fsp.writeFile(destination, data)
  }

  return { manifest, written, skipped, referenced, handoffDoc }
}

/**
 * Write a session log back into a DSH session store so the conversation
 * reappears under its original workspace path.
 * @param {object} input - restore inputs.
 * @param {Buffer} input.archive - archive bytes.
 * @param {object} input.manifest - parsed manifest of that archive.
 * @param {string} input.sessionsRoot - the session store root, for example `~/.dsh/sessions`.
 * @param {string} input.targetDir - restored workspace directory.
 * @returns {Promise<{ restored: boolean, path?: string, reason?: string }>} the outcome and its cause.
 */
export async function restoreSessionLog(input) {
  const original = input.manifest?.workspace?.path
  if (!original) return { restored: false, reason: 'manifest 里没有记录原工作目录' }
  if (path.resolve(original) !== path.resolve(input.targetDir)) {
    return { restored: false, reason: `目标目录与原始工作目录不同（原：${original}），已跳过会话历史恢复` }
  }
  const sessionId = input.manifest?.session?.id
  if (!sessionId) return { restored: false, reason: 'manifest 里没有会话 ID' }
  const entries = readZip(input.archive).filter(entry => entry.name.startsWith('session/'))
  if (entries.length === 0) return { restored: false, reason: '包内没有原始会话日志' }
  const storeDirectory = mangleWorkspaceDir(input.targetDir)
  const destinationDir = path.join(input.sessionsRoot, storeDirectory, sessionId)
  await fsp.mkdir(destinationDir, { recursive: true })
  const written = []
  for (const entry of entries) {
    const relative = safeEntryName(entry.name).slice('session/'.length).split('/').slice(1).join('/')
    if (relative === '') continue
    const destination = path.join(destinationDir, ...relative.split('/'))
    await fsp.writeFile(destination, entry.data)
    written.push(destination)
  }
  if (written.length === 0) return { restored: false, reason: '会话日志文件名为空' }
  return { restored: true, path: destinationDir }
}

/**
 * Choose a default output directory for a new archive.
 * @returns {Promise<string>} an existing writable directory.
 */
export async function defaultOutputDir() {
  const candidates = [
    process.env.DSH_HANDOFF_DIR,
    path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', 'Downloads'),
    path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', 'Desktop'),
    process.env.USERPROFILE ?? process.env.HOME ?? process.cwd(),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      const info = await fsp.stat(candidate)
      if (info.isDirectory()) return candidate
    } catch {
      // try the next candidate
    }
  }
  return process.cwd()
}

/**
 * Build a filesystem-safe slug for an archive name.
 * @param {string} value - raw text such as a workspace folder name.
 * @param {number} [limit] - maximum length.
 * @returns {string} slug.
 */
export function slug(value, limit = 32) {
  const cleaned = String(value ?? '')
    .replace(/[\\/:*?"<>|\s]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return (cleaned === '' ? 'workspace' : cleaned).slice(0, limit)
}

/**
 * Current timestamp in the compact form used by archive names.
 * @param {Date} [now] - moment to format.
 * @returns {string} `YYYYMMDD-HHmmss`.
 */
export function stamp(now = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}
