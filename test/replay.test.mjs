import assert from 'node:assert/strict'
import { buildReplayEvents, collectTurns } from '../lib/replay.js'

const archived = [
  { type: 'session', seq: 0, data: { cwd: 'D:\\old' } },
  { type: 'session/title', seq: 1, data: { title: '旧标题', messageSeqs: [], source: { kind: 'user' } } },
  { type: 'turn/start', seq: 2, data: { turn: 1 } },
  { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我改一下这个脚本' }] } },
  { type: 'user/message', seq: 4, data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '系统提醒，不该进入新会话' }] } },
  { type: 'assistant/message', seq: 5, data: { turn: 1, step: 1, message: { id: 'a-1', role: 'assistant', content: [{ type: 'reasoning', text: '内心戏' }, { type: 'text', text: '好的，我先看脚本' }, { type: 'tool-call', id: 'c1', name: 'fs_read', arguments: '{}' }] }, stream: [] } },
  { type: 'tool/call', seq: 6, data: { turn: 1, step: 1, callId: 'c1', name: 'fs_read', arguments: '{"path":"D:\\\\old\\\\x.py"}' } },
  { type: 'tool/result', seq: 7, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'print(1)' }] } } },
  { type: 'assistant/message', seq: 8, data: { turn: 1, step: 1, message: { id: 'a-2', role: 'assistant', content: [{ type: 'text', text: '改好了' }] }, stream: [] } },
  { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 10, data: { turn: 2 } },
  { type: 'user/message', seq: 11, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '谢谢' }] } },
  { type: 'turn/end', seq: 12, data: { turn: 2, reason: { kind: 'completed' } } },
]

const turns = collectTurns(archived)
assert.equal(turns.length, 2, 'only real user prompts start a turn')
assert.equal(turns[0].user.content[0].text, '帮我改一下这个脚本')
assert.equal(turns[0].replies.length, 2, 'two assistant messages collected')
assert.equal(turns[0].replies[0].content.length, 1, 'reasoning and tool blocks dropped')
assert.equal(turns[1].replies.length, 0, 'unanswered turn is still recorded')
console.log('ok   collectTurns keeps prompts and replies, drops injected context')

const replay = buildReplayEvents({ events: archived, title: '旧标题', startedAt: 1700000000000 })
assert.ok(replay.length > 0)
assert.equal(replay[0].type, 'session/title')
assert.equal(replay[0].data.title, '旧标题')

// Contiguous seqs and non-decreasing times are what a Session log requires.
replay.forEach((event, index) => {
  assert.equal(event.seq, index, `seq ${index} must be contiguous`)
  if (index > 0) assert.ok(event.time >= replay[index - 1].time, 'time must not go backwards')
  assert.equal(typeof event.type, 'string')
  assert.equal(typeof event.data, 'object')
})

const kinds = replay.map(event => event.type)
assert.equal(kinds.filter(type => type === 'turn/start').length, 2)
assert.equal(kinds.filter(type => type === 'turn/end').length, 2)
assert.equal(kinds.filter(type => type === 'system/message').length, 1, 'one empty system head for turn 1')
assert.ok(!kinds.includes('tool/call'), 'tool calls must not be replayed')
assert.ok(!kinds.includes('tool/result'), 'tool results must not be replayed')

// Every turn is structurally closed: start … end, each step closed too.
for (let turn = 1; turn <= 2; turn += 1) {
  const start = replay.findIndex(event => event.type === 'turn/start' && event.data.turn === turn)
  const end = replay.findIndex(event => event.type === 'turn/end' && event.data.turn === turn)
  assert.ok(start >= 0 && end > start, `turn ${turn} must open before it closes`)
  const steps = replay.slice(start, end + 1).filter(event => event.type === 'step/start')
  const closed = replay.slice(start, end + 1).filter(event => event.type === 'step/end')
  assert.equal(steps.length, closed.length, `turn ${turn} steps must be closed`)
}

const contents = replay
  .filter(event => event.type === 'user/message' || event.type === 'assistant/message')
  .flatMap(event => (event.type === 'user/message' ? event.data.content : event.data.message.content))
  .map(block => block.text)
assert.deepEqual(contents.slice(0, 4), ['帮我改一下这个脚本', '好的，我先看脚本', '改好了', '谢谢'])
assert.ok(!contents.some(text => text.includes('系统提醒')), 'injected context must stay out')
assert.ok(!contents.some(text => text.includes('内心戏')), 'reasoning must stay out')
console.log('ok   replay events are structurally valid and carry only the dialogue')

const empty = buildReplayEvents({ events: [{ type: 'session', data: {} }] })
assert.deepEqual(empty, [], 'nothing to replay when there is no dialogue')
console.log('ok   an archive without dialogue replays to nothing')

console.log('\nALL PASS')
