/**
 * One walk that answers "what would this pack contain, per top-level folder",
 * so the confirmation dialog can list folder paths and sizes without shipping
 * a per-file manifest to the browser.
 * @module dsh-session-handoff/plan
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { DEFAULT_PACK_OPTIONS } from './handoff.js'

/**
 * Summarise a workspace by its top-level entries.
 * @param {string} root - absolute workspace directory.
 * @param {object} [options] - {@link DEFAULT_PACK_OPTIONS} overrides.
 * @returns {Promise<{ folders: Array<{ path: string, files: number, bytes: number }>, rootFiles: number, rootBytes: number, totals: { files: number, bytes: number }, skipped: Array<{ relative: string, reason: string }> }>}
 *   per-folder counts, root-level file totals and the grand totals.
 */
export async function summarizeWorkspace(root, options = {}, onProgress) {
  const settings = { ...DEFAULT_PACK_OPTIONS, ...options }
  const excluded = new Set(
    (settings.includeGit ? settings.excludeDirs.filter(name => name !== '.git') : settings.excludeDirs)
      .map(name => name.toLowerCase()),
  )
  const skipped = []
  const folders = []
  let rootFiles = 0
  let rootBytes = 0
  const seen = { files: 0, bytes: 0 }

  const walk = async (directory, prefix, tally) => {
    let entries
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true })
    } catch (error) {
      skipped.push({ relative: prefix || '.', reason: `unreadable: ${error.code ?? error.message}` })
      return
    }
    for (const entry of entries) {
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
        await walk(path.join(directory, entry.name), relative, tally)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await fsp.stat(path.join(directory, entry.name))
        tally.files += 1
        tally.bytes += info.size
        seen.files += 1
        seen.bytes += info.size
        if (typeof onProgress === 'function' && seen.files % 500 === 0) onProgress({ files: seen.files, bytes: seen.bytes })
      } catch (error) {
        skipped.push({ relative, reason: `unreadable: ${error.code ?? error.message}` })
      }
    }
  }

  let topLevel = []
  try {
    topLevel = await fsp.readdir(root, { withFileTypes: true })
  } catch (error) {
    throw new Error(`无法读取工作区 ${root}：${error.code ?? error.message}`)
  }

  topLevel.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of topLevel) {
    if (entry.isSymbolicLink()) {
      skipped.push({ relative: entry.name, reason: 'symbolic link' })
      continue
    }
    if (entry.isFile()) {
      try {
        const info = await fsp.stat(path.join(root, entry.name))
        rootFiles += 1
        rootBytes += info.size
      } catch (error) {
        skipped.push({ relative: entry.name, reason: `unreadable: ${error.code ?? error.message}` })
      }
      continue
    }
    if (!entry.isDirectory()) continue
    if (excluded.has(entry.name.toLowerCase())) {
      skipped.push({ relative: `${entry.name}/`, reason: 'excluded directory' })
      continue
    }
    const tally = { files: 0, bytes: 0 }
    await walk(path.join(root, entry.name), entry.name, tally)
    folders.push({ path: entry.name, files: tally.files, bytes: tally.bytes })
  }

  const totals = {
    files: folders.reduce((sum, folder) => sum + folder.files, rootFiles),
    bytes: folders.reduce((sum, folder) => sum + folder.bytes, rootBytes),
  }
  if (typeof onProgress === 'function') onProgress({ files: seen.files, bytes: seen.bytes })
  return { folders, rootFiles, rootBytes, totals, skipped }
}
