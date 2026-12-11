import assert from 'node:assert/strict'
import { unpackRoute } from '../index.js'

/**
 * Which engine opens an archive. This decides two things a user feels: whether
 * restoring needs 7-Zip installed on the new machine, and how much memory the
 * process takes. It is pure, so the whole table is cheap to pin down.
 */

const MB = 1024 * 1024
const LARGE = 512
const HUGE = 1536

// Small archives never need an external tool.
assert.equal(unpackRoute(1 * MB, true), 'internal')
assert.equal(unpackRoute(1 * MB, false), 'internal')
assert.equal(unpackRoute(LARGE * MB, true), 'internal', 'exactly 512 MB still fits the built-in reader')
assert.equal(unpackRoute(LARGE * MB, false), 'internal')
console.log('ok   small archives use the built-in reader with or without 7-Zip')

// 512 MB – 1.5 GB: prefer 7-Zip, but a machine without it can still restore.
assert.equal(unpackRoute(LARGE * MB + 1, true), 'seven')
assert.equal(unpackRoute(600 * MB, true), 'seven')
assert.equal(unpackRoute(600 * MB, false), 'internal', 'no 7-Zip still restores a 600 MB pack')
assert.equal(unpackRoute(HUGE * MB, false), 'internal', 'exactly 1.5 GB is still attempted')
console.log('ok   mid-size packs fall back to the built-in reader when 7-Zip is missing')

// Beyond 1.5 GB only 7-Zip can open it without risking the process.
assert.equal(unpackRoute(HUGE * MB + 1, true), 'seven-required')
assert.equal(unpackRoute(HUGE * MB + 1, false), 'seven-required')
assert.equal(unpackRoute(24 * 1024 * MB, false), 'seven-required')
console.log('ok   very large packs require 7-Zip')

console.log('\nALL PASS')
