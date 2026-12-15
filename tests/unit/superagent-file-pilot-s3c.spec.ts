// @vitest-environment node
/**
 * #909 Slice 3c (S3c) — `file` domain `s3-core` actions (`file/fetch`, `file/grants`, `file/revoke`)
 * on the progressive-disclosure dispatcher: closed-manifest enrollment (excluding `s5-high-risk` `file/send`),
 * parameter schema parity with `src/tools/files.ts`, role & owner-block parity, manifest `peerContent` marking
 * (`file/fetch` remote-capable vs `grants`/`revoke` local), and real `BlobStore` same-source execution.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BlobStore, formatFileRef, formatLocalFileRef } from '../../src/blob-store.ts'
import {
  enrollFilePilot, FILE_ACTION_HELP, FILE_PILOT_ACTIONS, fileCapabilityId, type FilePilotKey,
} from '../../src/superagent/host/file-dispatch.ts'
import { roleToolRefusal, type Role } from '../../src/superagent/host/role-tools.ts'
import type { RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST } from '../../src/superagent/host/tool-manifest.ts'
import { createFileTools } from '../../src/tools/files.ts'

type Call = { capability: string; args: Record<string, unknown>; agent: unknown }
const KEYS = FILE_PILOT_ACTIONS.map(([d, a]) => `${d}/${a}` as FilePilotKey)

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(results: Partial<Record<FilePilotKey, Record<string, unknown>>> = {}, missing: FilePilotKey[] = []) {
  const calls: Call[] = []
  const tools = new Map<string, RegisteredLegacyTool>()
  for (const key of KEYS) {
    if (missing.includes(key)) continue
    const [d, a] = key.split('/') as [string, string]
    const id = fileCapabilityId(d, a)
    tools.set(id, {
      execute: async (args, exec) => {
        calls.push({ capability: id, args, agent: exec.agent })
        return results[key] ?? { ok: true, key }
      },
    })
  }
  const dispatcher = new A2aToolDispatcher()
  const enrolled = enrollFilePilot(dispatcher, id => tools.get(id))
  return { dispatcher, calls, enrolled }
}

const ctx = (role: Role | undefined, id = 'session-x', extra: Partial<DispatchCallerContext> = {}): DispatchCallerContext => ({
  authenticated: true, role, executorSession: id, authoritySession: id, agent: { id }, ...extra,
})

describe('#909 S3c manifest and enrollment', () => {
  it('enrolls only the three s3-core file actions and excludes s5-high-risk file/send', () => {
    for (const [d, a] of FILE_PILOT_ACTIONS) {
      expect(A2A_TOOL_MANIFEST.find(e => e.domain === d && e.action === a)?.wave, `${d}/${a}`).toBe('s3-core')
    }
    expect(A2A_TOOL_MANIFEST.find(e => e.domain === 'file' && e.action === 'send')?.wave).toBe('s5-high-risk')
    expect(KEYS).not.toContain('file/send')
    expect(() => fileCapabilityId('file', 'send')).toThrow()
    expect(() => fileCapabilityId('file', 'bogus')).toThrow()
    const { enrolled, dispatcher } = setup()
    expect(enrolled).toEqual(KEYS)
    expect(dispatcher.enrolledCapabilityIds()).toEqual(FILE_PILOT_ACTIONS.map(([d, a]) => fileCapabilityId(d, a)).sort())
  })

  it('a missing non-final action does not truncate enrollment of the ones after it', () => {
    const { enrolled } = setup({}, ['file/grants'])
    const rest = KEYS.filter(key => key !== 'file/grants')
    expect(enrolled).toEqual(rest)
    expect(rest.length).toBe(KEYS.length - 1)
    expect(rest.at(-1)).toBe(KEYS.at(-1))
  })

  it('each action help mirrors the exact parameters and required fields of src/tools/files.ts and stays within budgets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-s3c-schema-'))
    dirs.push(dir)
    const legacy = new Map<string, { properties?: Record<string, unknown>; required?: string[] }>()
    const reg = {
      tools: {
        register: (t: { name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } }) => {
          legacy.set(t.name, t.parameters ?? {})
        },
      },
    }
    const bundle = createFileTools({
      ctx: reg as never,
      config: { team: 'alpha', peers: [], linkKeys: {} } as never,
      blobStore: new BlobStore(join(dir, 'blobs')),
      ownCardUrl: () => 'http://127.0.0.1:3080',
      peerFetch: globalThis.fetch,
      originClaimHeaders: () => ({}),
      a2aJoinGateRefusal: () => {},
      sessionTeamOf: () => 'alpha/11111111',
      canvasMembersOf: () => [],
      routeTrunk: async () => ({ ok: true }),
    })
    bundle.registerFileFetch()
    bundle.registerFileGrants()
    bundle.registerFileRevoke()

    for (const key of KEYS) {
      const [d, a] = key.split('/') as [string, string]
      const params = legacy.get(fileCapabilityId(d, a))
      expect(params, key).toBeDefined()
      const help = FILE_ACTION_HELP[key]
      const helpKeys = Object.keys((help.paramsSchema as { properties: Record<string, unknown> }).properties)
      expect(Object.keys(params!.properties ?? {}).sort(), key).toEqual(helpKeys.sort())
      expect([...(params!.required ?? [])].sort(), key).toEqual([...help.requiredParams].sort())
      expect(JSON.stringify(help).length, key).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
    }
  })
})

describe('#909 S3c role parity, owner blocks, and manifest peerContent', () => {
  it.each([
    'member', 'observer', 'router', 'builder', 'assistant', undefined,
  ] as const)('role %s matches legacy roleToolRefusal for every file action', async role => {
    const { dispatcher, calls } = setup()
    const expected = FILE_PILOT_ACTIONS
      .filter(([d, a]) => role === undefined || roleToolRefusal(role, fileCapabilityId(d, a)) === undefined)
      .map(([d, a]) => `${d}/${a}`)
      .sort()
    const help = await dispatcher.dispatch(ctx(role), { domain: 'file', action: 'help' })
    const seen = help.ok && help.kind === 'help'
      ? ((help.value as { actions?: Array<{ action: string }> }).actions ?? []).map(a => `file/${a.action}`).sort()
      : []
    expect(seen).toEqual(expected)

    for (const [d, a] of FILE_PILOT_ACTIONS) {
      const key = `${d}/${a}` as FilePilotKey
      const params = FILE_ACTION_HELP[key].example ?? {}
      const outcome = await dispatcher.dispatch(ctx(role), { domain: d, action: a, params })
      if (expected.includes(key)) {
        expect(outcome.ok, `${String(role)} ${key}`).toBe(true)
      } else {
        expect(outcome, `${String(role)} ${key}`).toMatchObject({ ok: false, code: 'unauthorized' })
      }
    }
    expect(calls.length).toBe(expected.length)
  })

  it('enforces owner blocks per capability and keeps file/fetch marked as peerContent=true while grants/revoke are local', async () => {
    const { dispatcher, calls } = setup()
    // Blocking a2a_file_revoke blocks ONLY file/revoke for member/observer; file/fetch and file/grants remain allowed.
    const blockedMember = ctx('member', 'session-m1', { blocked: ['a2a_file_revoke'] })
    expect(await dispatcher.dispatch(blockedMember, { domain: 'file', action: 'revoke', params: { sha256: 'a'.repeat(64), to: 'ops' } }))
      .toMatchObject({ ok: false, code: 'unauthorized' })
    expect(calls).toEqual([])

    const fetched = await dispatcher.dispatch(ctx('member', 'session-m1'), { domain: 'file', action: 'fetch', params: { ref: 'x' } })
    expect(fetched).toMatchObject({ ok: true, kind: 'action', presentationMeta: { a2aPeerContent: true } })
    const grants = await dispatcher.dispatch(ctx(undefined, 'session-p1'), { domain: 'file', action: 'grants', params: {} })
    expect(grants).toMatchObject({ ok: true, kind: 'action', presentationMeta: { a2aPeerContent: false } })
    const revoked = await dispatcher.dispatch(ctx(undefined, 'session-p1'), { domain: 'file', action: 'revoke', params: { sha256: 'a'.repeat(64), to: 'ops' } })
    expect(revoked).toMatchObject({ ok: true, kind: 'action', presentationMeta: { a2aPeerContent: false } })
  })
})

describe('#909 S3c real BlobStore same-source execution', () => {
  it('runs real a2a_file_grants, a2a_file_fetch, and a2a_file_revoke end-to-end through the dispatcher', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-s3c-real-'))
    const workA = join(dir, 'work-a')
    const workB = join(dir, 'work-b')
    dirs.push(dir)
    const blobStore = new BlobStore(join(dir, 'blobs'))
    const tools = new Map<string, RegisteredLegacyTool>()
    const reg = {
      tools: {
        register: (t: { name: string; execute: RegisteredLegacyTool['execute'] }) => {
          tools.set(t.name, { execute: t.execute })
        },
      },
    }
    const ownUrl = 'http://127.0.0.1:3080'
    const bundle = createFileTools({
      ctx: reg as never,
      config: { team: 'alpha', peers: [], linkKeys: {} } as never,
      blobStore,
      ownCardUrl: () => ownUrl,
      peerFetch: globalThis.fetch,
      originClaimHeaders: () => ({}),
      a2aJoinGateRefusal: () => {},
      sessionTeamOf: agent => `alpha/${String(agent.id).slice(-8)}`,
      canvasMembersOf: () => [],
      routeTrunk: async () => ({ ok: true }),
    })
    bundle.registerFileFetch()
    bundle.registerFileGrants()
    bundle.registerFileRevoke()

    const dispatcher = new A2aToolDispatcher()
    expect(enrollFilePilot(dispatcher, id => tools.get(id))).toEqual(KEYS)

    // Stage a real file granted by session-sender to alpha/bbbbbbbb.
    const payload = Buffer.from('hello progressive file channel\n', 'utf8')
    const staged = blobStore.stage(payload, { name: 'note.txt', to: 'alpha/bbbbbbbb', by: 'session-sender' })
    expect(staged.ok).toBe(true)
    if (!staged.ok) throw new Error(staged.error)
    const ref = formatFileRef({ sha256: staged.sha256, size: staged.size, name: staged.name, from: ownUrl })

    const senderAgent = { id: 'session-sender', session: { header: { cwd: workA } } }
    const receiverAgent = { id: 'session-bbbbbbbb', session: { header: { cwd: workB } } }
    const senderCtx: DispatchCallerContext = { authenticated: true, role: undefined, executorSession: 'session-sender', authoritySession: 'session-sender', agent: senderAgent }
    const receiverCtx: DispatchCallerContext = { authenticated: true, role: 'member', executorSession: 'session-bbbbbbbb', authoritySession: 'session-bbbbbbbb', agent: receiverAgent }

    // 1. file/grants through root matches legacy a2a_file_grants
    const legacyGrants = await tools.get('a2a_file_grants')!.execute({}, { agent: senderAgent })
    const rootGrants = await dispatcher.dispatch(senderCtx, { domain: 'file', action: 'grants', params: {} })
    expect(rootGrants).toMatchObject({ ok: true, kind: 'action', value: legacyGrants, presentationMeta: { a2aPeerContent: false } })
    expect(((rootGrants as { value: { grants: unknown[] } }).value.grants)).toHaveLength(1)

    // 2. file/fetch pulls verified bytes into receiver's workspace and marks a2aPeerContent: true
    const fetched = await dispatcher.dispatch(receiverCtx, { domain: 'file', action: 'fetch', params: { ref } })
    expect(fetched).toMatchObject({
      ok: true,
      kind: 'action',
      presentationMeta: { a2aPeerContent: true },
      value: { ok: true, sha256: staged.sha256, size: payload.byteLength, name: 'note.txt' },
    })
    const landedPath = (fetched as { value: { path: string } }).value.path
    expect(readFileSync(landedPath, 'utf8')).toBe('hello progressive file channel\n')

    // 3. Another session cannot revoke sender's grant; sender can revoke via file/revoke and reclaim bytes
    const otherRevoke = await dispatcher.dispatch(receiverCtx, { domain: 'file', action: 'revoke', params: { sha256: staged.sha256, to: 'alpha/bbbbbbbb' } })
    expect(otherRevoke.ok).toBe(false)
    const senderRevoke = await dispatcher.dispatch(senderCtx, { domain: 'file', action: 'revoke', params: { sha256: staged.sha256, to: 'alpha/bbbbbbbb' } })
    expect(senderRevoke).toMatchObject({
      ok: true,
      kind: 'action',
      presentationMeta: { a2aPeerContent: false },
      value: { ok: true, sha256: staged.sha256, to: 'alpha/bbbbbbbb', reclaimed: true },
    })
    const afterGrants = await dispatcher.dispatch(senderCtx, { domain: 'file', action: 'grants', params: {} })
    expect((afterGrants as { value: { grants: unknown[] } }).value.grants).toEqual([])
    // Same-host local ref also verifies in place through file/fetch and keeps a2aPeerContent: true
    const localFile = join(dir, 'direct.txt')
    const localBytes = Buffer.from('local-bytes', 'utf8')
    writeFileSync(localFile, localBytes)
    const localSha = createHash('sha256').update(localBytes).digest('hex')
    const localRef = formatLocalFileRef({ path: localFile, size: localBytes.byteLength, sha256: localSha, name: 'direct.txt' })
    const localFetched = await dispatcher.dispatch(receiverCtx, { domain: 'file', action: 'fetch', params: { ref: localRef } })
    expect(localFetched).toMatchObject({
      ok: true,
      kind: 'action',
      presentationMeta: { a2aPeerContent: true },
      value: { ok: true, local: true, path: localFile, sha256: localSha, size: localBytes.byteLength },
    })
  })
})
