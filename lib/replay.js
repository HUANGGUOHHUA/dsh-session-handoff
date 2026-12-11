/**
 * Replay an archived conversation into seed events for a brand-new Session.
 *
 * The shape follows the shipped DeepSeek-export importer: contiguous `seq`s,
 * non-decreasing `time`s, and turns closed by `step/end` + `turn/end`. Tool
 * calls are dropped on purpose — their results carry absolute paths from the
 * old machine, so they would read as facts about a directory that no longer
 * exists. The dialogue itself survives.
 * @module dsh-session-handoff/replay
 */

let counter = 0

/** Short unique id for a message that the archive did not provide. */
function nextId(prefix) {
  counter += 1
  return `${prefix}-${counter}-${Math.random().toString(36).slice(2, 8)}`
}

/** Keep only renderable text blocks; attachments and tool blocks are dropped. */
function textBlocks(content) {
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    if (block.text.trim() === '') continue
    blocks.push({ type: 'text', text: block.text })
  }
  return blocks
}

/** The source kind of a stored user message, tolerating both stored shapes. */
function sourceKind(payload) {
  const source = payload?.source
  if (typeof source === 'string') return source
  return source && typeof source === 'object' ? source.kind : undefined
}

/**
 * Collect user prompts and their replies, in order.
 * @param {ReadonlyArray<object>} events - stored session events.
 * @returns {Array<{ user: object, replies: object[] }>} one entry per user turn.
 */
export function collectTurns(events) {
  const turns = []
  for (const event of events) {
    const payload = event?.data ?? {}
    if (event?.type === 'user/message') {
      const kind = sourceKind(payload)
      if (kind !== undefined && kind !== 'user' && kind !== 'prompt') continue
      const content = textBlocks(payload.content)
      if (content.length === 0) continue
      turns.push({ user: { ...payload, content }, replies: [] })
      continue
    }
    if (event?.type !== 'assistant/message') continue
    const message = payload.message
    if (message === null || typeof message !== 'object') continue
    if (turns.length === 0) continue
    const content = textBlocks(message.content)
    if (content.length === 0) continue
    turns[turns.length - 1].replies.push({ ...message, content })
  }
  return turns
}

/**
 * Build seed events for a new Session from an archived event log.
 * @param {{ events: ReadonlyArray<object>, title?: string|null, startedAt?: number }} input -
 *   archived events plus the title and creation time the new Session should claim.
 * @returns {Array<object>} seed events in the order a Session log expects.
 */
export function buildReplayEvents(input) {
  const startedAt = Number.isFinite(input.startedAt) ? input.startedAt : Date.now()
  const turns = collectTurns(input.events ?? [])
  const output = []
  let time = startedAt

  const push = (type, data, extra) => {
    output.push({ type, data, seq: output.length, time, ...(extra ?? {}) })
    time += 1
    return output[output.length - 1]
  }

  if (turns.length === 0) return output

  if (typeof input.title === 'string' && input.title.trim() !== '') {
    push('session/title', { title: input.title.trim(), messageSeqs: [], source: { kind: 'user' } })
  }

  turns.forEach((entry, index) => {
    const turn = index + 1
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    if (turn === 1) {
      // An empty system head holds surface node 0 so a resumed Agent can replace
      // it with the real prompt instead of appending a system message.
      push('system/message', {
        turn,
        step: 1,
        message: {
          id: nextId('system'),
          role: 'system',
          content: [],
          source: { kind: 'system-prompt' },
        },
      }, { surfaceOp: 'append' })
    }
    push('user/message', {
      ...entry.user,
      id: typeof entry.user.id === 'string' ? entry.user.id : nextId('user'),
    }, { surfaceOp: 'append' })

    let step = 1
    entry.replies.forEach((reply, replyIndex) => {
      if (replyIndex > 0) {
        push('step/end', { turn, step })
        step += 1
        push('step/start', { turn, step })
      }
      push('assistant/message', {
        turn,
        step,
        message: { ...reply, id: typeof reply.id === 'string' ? reply.id : nextId('assistant') },
        stream: [],
      }, { surfaceOp: 'append' })
    })
    push('step/end', { turn, step })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  })

  return output
}
