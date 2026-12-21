// @vitest-environment node
/** #1477 3b-3a (L5 A): the signed relay result — the frozen vector of docs/design/1477-relay-result.md §4, and how a body is read. */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  readRelayResult, relayResultCanonical, RELAY_RESULT_AUD_HEADER, RELAY_RESULT_MAX_BYTES, RELAY_RESULT_SIG_HEADER, RELAY_RESULT_TS_HEADER,
  signRelayResult, verifyRelayResult,
} from '../../src/relay-result.ts'

// The frozen vector (spec §4): Ed25519 signatures are deterministic, so every value is fixed.
const SEED = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'
const PRIVATE = createPrivateKey({ key: Buffer.from('302e020100300506032b657004220420' + SEED, 'hex'), format: 'der', type: 'pkcs8' })
const PUBLIC = 'MCowBQYDK2VwAyEAA6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg='
const BODY = '[A2A receipt] task t-relay-vector-1 done\n{"outcome":"completed","disposition":"result"}\nThe report is attached.\n'
const AUD = 'https://host-a.example.invalid'
const TS = 1766275200000
const SHA = 'y7llfJbf9754hBwzwONSr3oSD_YeTrgp4GFFBApN6BY'
const CANONICAL = '["a2a-relay-result/1","https://host-a.example.invalid","t-relay-vector-1","completed","result","y7llfJbf9754hBwzwONSr3oSD_YeTrgp4GFFBApN6BY",1766275200000]'
const SIG = 'wDmd3OzhF3TiujOzJllsZXVFwW676uOb9Ymlr+sCU+DSimzqQbwwcANQ8cCHeuVlqsG/fVXoKXrNhS+0d1EICg=='

const bytes = (text: string) => Buffer.from(text, 'utf8')
const headersOf = (h: Readonly<Record<string, string>>) => (name: string) => h[name]
const vectorHeaders = { [RELAY_RESULT_TS_HEADER]: String(TS), [RELAY_RESULT_AUD_HEADER]: AUD, [RELAY_RESULT_SIG_HEADER]: SIG }

describe('#1477 3b-3a the relay result', () => {
  it('reproduces the frozen vector: key, digest, signed text and signature', () => {
    expect(createPublicKey(PRIVATE).export({ format: 'der', type: 'spki' }).toString('base64')).toBe(PUBLIC)
    expect(signRelayResult(bytes(BODY), AUD, PRIVATE, TS)).toEqual({ ok: true, headers: vectorHeaders })
    const read = readRelayResult(bytes(BODY), headersOf(vectorHeaders))
    expect(read).toEqual({ ok: true, signature: SIG, fields: { audience: AUD, taskId: 't-relay-vector-1', outcome: 'completed', disposition: 'result', bodySha256: SHA, ts: TS }, text: BODY })
    if (!read.ok) return
    expect(relayResultCanonical(read.fields)).toBe(CANONICAL)
    expect(verifyRelayResult(read.fields, read.signature, PUBLIC)).toBe(true)
  })

  it('the signature no longer holds when one body byte, the time, the audience or the key differs', () => {
    const changed = [
      readRelayResult(bytes(BODY.replace('attached', 'attachEd')), headersOf(vectorHeaders)),
      readRelayResult(bytes(BODY), headersOf({ ...vectorHeaders, [RELAY_RESULT_TS_HEADER]: String(TS + 1) })),
      readRelayResult(bytes(BODY), headersOf({ ...vectorHeaders, [RELAY_RESULT_AUD_HEADER]: 'https://host-c.example.invalid' })),
    ]
    for (const read of changed) {
      expect(read.ok).toBe(true)
      if (read.ok) expect(verifyRelayResult(read.fields, read.signature, PUBLIC)).toBe(false)
    }
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const read = readRelayResult(bytes(BODY), headersOf(vectorHeaders))
    if (read.ok) expect(verifyRelayResult(read.fields, read.signature, other)).toBe(false)
  })

  it('an absent outcome or disposition is signed as null; a receipt that only marks a task is not a result', () => {
    const attention = '[A2A receipt] task t-2 needs a decision\n{"disposition":"attention"}\n'
    const signed = signRelayResult(bytes(attention), AUD, PRIVATE, TS)
    expect(signed.ok).toBe(true)
    const read = signed.ok ? readRelayResult(bytes(attention), headersOf(signed.headers)) : signed
    expect(read).toMatchObject({ ok: true, fields: { taskId: 't-2', outcome: null, disposition: 'attention' } })
    if (read.ok) {
      expect(relayResultCanonical(read.fields)).toContain(',"t-2",null,"attention",')
      expect(verifyRelayResult(read.fields, read.signature, PUBLIC)).toBe(true)
    }
    expect(readRelayResult(bytes('[A2A receipt] task t-3 done'), headersOf(vectorHeaders))).toMatchObject({ ok: true, fields: { outcome: null, disposition: null } })
    for (const marking of [
      '[A2A receipt] task t-4 got it\n{"disposition":"acknowledged"}\n',
      '[A2A receipt] task t-4 halfway\n{"disposition":"progress","progress":{"done":1,"total":2}}\n',
      '[A2A receipt] task t-4 which one?\n{"disposition":"attention","question":{"id":"q1","text":"Which one?"}}\n',
    ]) {
      expect(readRelayResult(bytes(marking), headersOf(vectorHeaders))).toEqual({ ok: false, reason: 'not-a-result' })
      expect(signRelayResult(bytes(marking), AUD, PRIVATE, TS)).toEqual({ ok: false, reason: 'not-a-result' })
    }
  })

  it('refuses headers and bodies it cannot read', () => {
    for (const h of [
      { ...vectorHeaders, [RELAY_RESULT_TS_HEADER]: '0' },
      { ...vectorHeaders, [RELAY_RESULT_TS_HEADER]: '01766275200000' },
      { ...vectorHeaders, [RELAY_RESULT_TS_HEADER]: '9007199254740993' },
      { ...vectorHeaders, [RELAY_RESULT_AUD_HEADER]: AUD + '/' },
      { ...vectorHeaders, [RELAY_RESULT_AUD_HEADER]: '' },
      { ...vectorHeaders, [RELAY_RESULT_AUD_HEADER]: 'ftp://host-a.example.invalid' },
      { ...vectorHeaders, [RELAY_RESULT_SIG_HEADER]: SIG.slice(4) },
      { [RELAY_RESULT_TS_HEADER]: String(TS), [RELAY_RESULT_AUD_HEADER]: AUD },
    ]) expect(readRelayResult(bytes(BODY), headersOf(h))).toEqual({ ok: false, reason: 'input' })
    for (const body of [
      Buffer.alloc(0),
      Buffer.concat([bytes('[A2A receipt] task t-7 done '), Buffer.from([0xff])]),
      // #1583 review B1: read exactly, a leading BOM stays in the text, so the body is no receipt.
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes(BODY)]),
      bytes('not a receipt'),
      bytes('[A2A receipt] task t)5 done'),
      bytes('[A2A receipt] task t-6 done\n' + 'x'.repeat(RELAY_RESULT_MAX_BYTES)),
    ]) expect(readRelayResult(body, headersOf(vectorHeaders))).toEqual({ ok: false, reason: 'input' })
    expect(signRelayResult(bytes(BODY), AUD + '/', PRIVATE, TS)).toEqual({ ok: false, reason: 'input' })
    expect(signRelayResult(bytes(BODY), '', PRIVATE, TS)).toEqual({ ok: false, reason: 'input' })
    expect(signRelayResult(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes(BODY)]), AUD, PRIVATE, TS)).toEqual({ ok: false, reason: 'input' })
  })
})
