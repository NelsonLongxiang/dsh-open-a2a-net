import { describe, expect, it } from 'vitest'
import { projectTranscriptProvenance } from '../../src/session-transcript.ts'

/** A host session-log line, shaped exactly as dsh-session persists it: { type, seq, time, data }. */
const line = (type: string, data: unknown, time?: number): string => JSON.stringify({ type, ...(time !== undefined ? { time } : {}), data })

const log = (...rows: string[]): string => rows.join('\n')

describe('#931 R1a transcript provenance projection', () => {
  it('keeps the raw source kind and never reads it as owner or member', () => {
    const turns = projectTranscriptProvenance(log(
      line('turn/start', { turn: 3 }, 1),
      line('user/message', { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, 2),
      line('assistant/message', { turn: 3, message: { content: [{ type: 'text', text: 'hi' }] } }, 3),
      line('turn/end', { turn: 3, reason: { kind: 'completed' } }, 4),
    ))
    expect(turns).toHaveLength(1)
    expect(turns[0]!.turn).toBe(3)
    expect(turns[0]!.lines.map(l => [l.role, l.origin.kind])).toEqual([['user', 'user'], ['assistant', 'model']])
  })

  it('marks a user line with no source as unknown instead of guessing', () => {
    const turns = projectTranscriptProvenance(log(
      line('user/message', { content: [{ type: 'text', text: 'legacy line without source' }] }, 1),
    ))
    expect(turns[0]!.turn).toBeNull()
    expect(turns[0]!.lines[0]!.origin).toEqual({ kind: 'unknown' })
  })

  it('attributes a tool failure to the call it answers, and only that call', () => {
    const turns = projectTranscriptProvenance(log(
      line('turn/start', { turn: 1 }, 1),
      line('tool/call', { turn: 1, step: 0, callId: 'c1', name: 'bash', arguments: '{}' }, 2),
      line('tool/call', { turn: 1, step: 0, callId: 'c2', name: 'read', arguments: '{}' }, 3),
      line('tool/result', { turn: 1, step: 0, message: { toolCallId: 'c1', isError: true }, error: { name: 'Error', code: 'ENOENT' } }, 4),
      line('tool/result', { turn: 1, step: 0, message: { toolCallId: 'c2', isError: false } }, 5),
    ))
    expect(turns[0]!.toolCalls).toEqual([
      { callId: 'c1', name: 'bash', error: { code: 'ENOENT' } },
      { callId: 'c2', name: 'read' },
    ])
  })

  it('does not invent an error for a result whose call was never recorded', () => {
    const turns = projectTranscriptProvenance(log(
      line('turn/start', { turn: 2 }, 1),
      line('tool/result', { turn: 2, step: 0, message: { toolCallId: 'missing', isError: true }, error: { name: 'Error', code: 'EFAIL' } }, 2),
    ))
    expect(turns).toHaveLength(0)
  })

  it('drops a tool result that is not flagged as an error, even if it carries an error object', () => {
    const turns = projectTranscriptProvenance(log(
      line('turn/start', { turn: 4 }, 1),
      line('tool/call', { turn: 4, step: 0, callId: 'c9', name: 'bash', arguments: '{}' }, 2),
      line('tool/result', { turn: 4, step: 0, message: { toolCallId: 'c9' }, error: { name: 'Error', code: 'SHOULD-NOT-COUNT' } }, 3),
    ))
    expect(turns[0]!.toolCalls).toEqual([{ callId: 'c9', name: 'bash' }])
  })

  it('splits lines into the turns the log opens, and leaves the turn null when none was opened', () => {
    const turns = projectTranscriptProvenance(log(
      line('user/message', { content: [{ type: 'text', text: 'before any turn' }], source: { kind: 'schedule' } }, 1),
      line('turn/start', { turn: 7 }, 2),
      line('user/message', { content: [{ type: 'text', text: 'inside' }], source: { kind: 'user' } }, 3),
    ))
    expect(turns.map(t => t.turn)).toEqual([null, 7])
    expect(turns[0]!.lines[0]!.origin.kind).toBe('schedule')
    expect(turns[1]!.lines[0]!.text).toBe('inside')
  })

  it('skips a torn or foreign line and keeps what surrounds it', () => {
    const turns = projectTranscriptProvenance(log(
      line('turn/start', { turn: 2 }, 1),
      '{"type":"user/mess',
      'null',
      line('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: 'still read' }] } }, 2),
    ))
    expect(turns.map(t => t.lines.map(l => l.text))).toEqual([['still read']])
  })
})
