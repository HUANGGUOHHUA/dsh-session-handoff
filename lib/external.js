/**
 * External archiver backend: delegate the bulk transfer to 7-Zip instead of the
 * in-memory writer, so a whole multi-gigabyte workspace can be packed without
 * loading it into memory or hitting the ZIP writer's size ceilings.
 * @module dsh-session-handoff/external
 */

import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Zip levels 7-Zip accepts, mapped from a friendly 0–9 scale. */
export const LEVELS = { store: 0, fast: 1, normal: 5, max: 9 }

const WINDOWS_CANDIDATES = [
  path.join(process.env.ProgramW6432 ?? 'C:\\Program Files', '7-Zip', '7z.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', '7-Zip', '7z.exe'),
  '7z.exe',
  '7z',
]

let cachedPath

/** Locate a usable 7-Zip executable, remembering the answer for this process. */
export async function findSevenZip() {
  if (cachedPath !== undefined) return cachedPath
  const candidates = [process.env.DSH_HANDOFF_7Z, ...WINDOWS_CANDIDATES].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (path.isAbsolute(candidate)) await fsp.access(candidate)
      const result = await run(candidate, ['-h'], { quiet: true })
      if (result.code === 0 || result.code === 1 || /7-Zip/u.test(`${result.stdout}${result.stderr}`)) {
        cachedPath = candidate
        return cachedPath
      }
    } catch {
      // try the next candidate
    }
  }
  cachedPath = null
  return null
}

/** Run one child process and collect its output. */
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })
    const stdout = []
    const stderr = []
    let settled = false
    const timer = options.timeoutMs
      ? setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        reject(new Error(`${path.basename(command)} timed out after ${options.timeoutMs} ms`))
      }, options.timeoutMs)
      : undefined
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      const out = Buffer.concat(stdout).toString('utf8')
      const err = Buffer.concat(stderr).toString('utf8')
      if (code !== 0 && options.allowFailure !== true) {
        reject(new Error(`${path.basename(command)} exited with ${code}${err.trim() ? `: ${lastLines(err, 6)}` : ''}`))
        return
      }
      resolve({ code, stdout: out, stderr: err })
    })
  })
}

/** Keep only the last few lines of a noisy tool message. */
function lastLines(text, count) {
  const lines = text.trim().split(/\r?\n/u).filter(line => line.trim() !== '')
  return lines.slice(-count).join(' | ')
}

/**
 * Free bytes on the volume that holds a path.
 * @param {string} target - any existing path on the volume.
 * @returns {Promise<number|null>} available bytes, or `null` when unsupported.
 */
export async function freeBytes(target) {
  let probe = path.resolve(target)
  for (;;) {
    try {
      const stats = await fsp.statfs(probe)
      return Number(stats.bavail) * Number(stats.bsize)
    } catch {
      const parent = path.dirname(probe)
      if (parent === probe) return null
      probe = parent
    }
  }
}

/**
 * Create the directory link that lets 7-Zip store a tree under `workspace/`.
 * A Windows junction needs no elevation and can be removed without touching the
 * target it points at.
 */
async function linkDirectory(linkPath, targetPath) {
  if (process.platform === 'win32') {
    const result = await run('cmd.exe', ['/d', '/c', 'mklink', '/J', linkPath, targetPath], { allowFailure: true })
    if (result.code !== 0) throw new Error(`无法创建目录联接：${lastLines(result.stderr || result.stdout, 3)}`)
    return 'junction'
  }
  await fsp.symlink(targetPath, linkPath, 'dir')
  return 'symlink'
}

/** Remove the link itself, never the tree it points at. */
async function unlinkDirectory(linkPath, kind) {
  if (kind === 'junction' && process.platform === 'win32') {
    await run('cmd.exe', ['/d', '/c', 'rmdir', linkPath], { allowFailure: true })
    return
  }
  try {
    await fsp.unlink(linkPath)
  } catch {
    // already gone
  }
}

/** Turn excluded directory names into 7-Zip exclude switches. */
function excludeSwitches(excludeDirs) {
  return (excludeDirs ?? []).flatMap(name => [`-xr!${name}`])
}

/**
 * Pack a staging directory plus a working tree into one ZIP with 7-Zip.
 * @param {object} input - pack inputs.
 * @param {Map<string, Buffer>} input.files - files to write into the staging directory, keyed by relative POSIX path.
 * @param {string} input.workspaceRoot - tree stored as the archive's `workspace/` folder.
 * @param {string} input.outFile - archive to create.
 * @param {object} [input.options] - `level`, `excludeDirs`, `excludesFiles`.
 * @returns {Promise<{ bytes: number, staging: string }>} archive size and the staging directory used.
 */
export async function createArchiveWithSevenZip(input) {
  const sevenZip = await findSevenZip()
  if (sevenZip === null) throw new Error('未找到 7-Zip')
  const staging = await fsp.mkdtemp(path.join(process.env.DSH_HANDOFF_STAGING ?? os.tmpdir(), 'dsh-handoff-'))
  let linkKind
  try {
    for (const [relative, data] of input.files) {
      const destination = path.join(staging, ...relative.split('/'))
      await fsp.mkdir(path.dirname(destination), { recursive: true })
      await fsp.writeFile(destination, data)
    }
    const workspaceLink = path.join(staging, 'workspace')
    linkKind = await linkDirectory(workspaceLink, path.resolve(input.workspaceRoot))

    const level = input.options?.level ?? LEVELS.fast
    const args = [
      'a',
      '-tzip',
      `-mx=${level}`,
      '-y',
      '-bso0',
      '-bsp0',
      '-bse1',
      '-sccUTF-8',
      ...excludeSwitches(input.options?.excludeDirs),
      ...(input.options?.excludeFiles ?? []).map(name => `-x!${name}`),
      path.resolve(input.outFile),
      '*',
    ]
    await run(sevenZip, args, { cwd: staging })
    const info = await fsp.stat(input.outFile)
    if (info.size === 0) throw new Error('7-Zip 生成的压缩包为空')
    return { bytes: info.size, staging }
  } finally {
    const workspaceLink = path.join(staging, 'workspace')
    if (linkKind) await unlinkDirectory(workspaceLink, linkKind)
    // Never recurse while a directory link could still point at the user's tree.
    let stillLinked = false
    try {
      const entry = await fsp.lstat(workspaceLink)
      stillLinked = entry.isSymbolicLink() || entry.isDirectory()
    } catch {
      stillLinked = false
    }
    if (!stillLinked) await fsp.rm(staging, { recursive: true, force: true })
  }
}

/**
 * List archive entry names, normalised to POSIX separators.
 * @param {string} archive - archive path.
 * @returns {Promise<string[]>} entry names in archive order.
 */
export async function listArchive(archive) {
  const sevenZip = await findSevenZip()
  if (sevenZip === null) throw new Error('未找到 7-Zip')
  const result = await run(sevenZip, ['l', '-ba', '-slt', '-sccUTF-8', archive], { timeoutMs: 300_000 })
  const names = []
  for (const line of result.stdout.split(/\r?\n/u)) {
    const match = /^Path = (.*)$/u.exec(line)
    if (match) names.push(match[1].replace(/\\/gu, '/').replace(/\/+$/u, ''))
  }
  return names
}

/**
 * Extract archive members with 7-Zip.
 * @param {object} input - extract inputs.
 * @param {string} input.archive - archive path.
 * @param {string} input.targetDir - directory that receives the members.
 * @param {string[]} [input.members] - member filters; all members when omitted.
 * @returns {Promise<number>} number of extracted files reported by the tool.
 */
export async function extractArchiveWithSevenZip(input) {
  const sevenZip = await findSevenZip()
  if (sevenZip === null) throw new Error('未找到 7-Zip')
  await fsp.mkdir(input.targetDir, { recursive: true })
  const args = [
    'x',
    '-y',
    '-bsp0',
    '-sccUTF-8',
    `-o${path.resolve(input.targetDir)}`,
    path.resolve(input.archive),
    ...(input.members ?? []),
  ]
  const result = await run(sevenZip, args, { allowFailure: true, timeoutMs: 3_600_000 })
  // 7-Zip: 0 = success, 1 = warnings (locked or skipped files) which are still usable.
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(`解压失败（退出码 ${result.code}）：${lastLines(result.stderr || result.stdout, 6)}`)
  }
  return countFiles(input.targetDir)
}

/** Count regular files under a directory, used to report restore results. */
async function countFiles(root) {
  let total = 0
  const walk = async (directory) => {
    let entries
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(path.join(directory, entry.name))
      else if (entry.isFile()) total += 1
    }
  }
  await walk(root)
  return total
}

