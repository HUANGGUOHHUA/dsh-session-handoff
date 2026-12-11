/**
 * Filesystem path decisions that used to live inside the host plugin. They are
 * separate because both are easy to get wrong and cheap to test: creating a
 * directory without touching a drive root, and reading what the user typed in
 * the save-location field.
 * @module dsh-session-handoff/paths
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'

/**
 * Create a directory unless it already exists. A drive root must never be
 * mkdir'd: Windows answers EPERM for `mkdir F:\`.
 * @param {string} target - directory path.
 * @returns {Promise<string>} the resolved directory.
 */
export async function ensureDir(target) {
  const resolved = path.resolve(target)
  try {
    const info = await fsp.stat(resolved)
    if (info.isDirectory()) return resolved
  } catch {
    // missing: create it below
  }
  await fsp.mkdir(resolved, { recursive: true })
  return resolved
}

/**
 * Turn a typed destination into an absolute archive path. A trailing separator,
 * or an existing directory, means "save inside this folder".
 * @param {string} value - what the user typed.
 * @param {{ workspaceRoot: string, defaultName: string }} options - resolution context.
 * @returns {Promise<string|undefined>} absolute archive path, or undefined for empty input.
 */
export async function resolveArchivePath(value, options) {
  const text = String(value ?? '').trim()
  if (text === '') return undefined
  const folderHint = /[\\/]$/u.test(text)
  const resolved = path.isAbsolute(text)
    ? path.resolve(text)
    : path.resolve(options.workspaceRoot, text)
  if (folderHint) return path.join(resolved, options.defaultName)
  if (/\.zip$/iu.test(resolved)) return resolved
  let isDirectory = false
  try {
    isDirectory = (await fsp.stat(resolved)).isDirectory()
  } catch {
    isDirectory = false
  }
  return isDirectory ? path.join(resolved, options.defaultName) : `${resolved}.zip`
}
