/**
 * #922 same-host file transfer: when sender and target share the same host, `a2a_file_send`
 * returns `{ local: true, path, sha256 }` + `[A2A file] v1 local …` without staging bytes,
 * creating grants, or routing a message; `a2a_file_fetch` verifies the local path against
 * size and sha256 in place without copying into `a2a-inbox/`. Cross-host targets continue
 * using the #91 blob-store channel unchanged.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BlobStore, formatLocalFileRef, parseFileRef, parseLocalFileRef } from '../../src/blob-store.ts'
import { createFileTools, FILE_INBOX_DIR, isSameHostFileTarget, type FileToolsDeps, type SameHostTargetDeps } from '../../src/tools/files.ts'
import { localRoute, toolTaint } from '../../src/node-self.ts'

type Def = { name: string; execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
const sha = (b: string): string => createHash('sha256').update(b).digest('hex')
const OWN = 'http://127.0.0.1:3999'

function harness(over: Partial<FileToolsDeps> = {}) {
  const defs = new Map<string, Def>()
  const routed: Array<{ team: string; message: string; async?: boolean }> = []
  const store = new BlobStore(mkdtempSync(join(tmpdir(), 'f922-store-')))
  const deps: FileToolsDeps = {
    ctx: { tools: { register: (d: Def) => { defs.set(d.name, d); return () => {} } } } as never,
    config: { apiKey: '', team: 'dsh' },
    blobStore: store,
    canvasMembersOf: () => [],
    ownCardUrl: () => OWN,
    sessionTeamOf: () => 'dsh/aaaa1111',
    a2aJoinGateRefusal: () => {},
    routeTrunk: async (args) => { routed.push(args); return localRoute({ ok: true, team: args.team, task_id: 'direct-t1', reply: 'delivered' }) as never },
    peerFetch: async () => { throw new Error('no network in this test') },
    originClaimHeaders: () => ({}),
    isSameHostTarget: team => team === 'dsh/bbbb2222' || team === 'dsh/canvas/local-team',
    ...over,
  }
  const tools = createFileTools(deps)
  tools.registerFileSend()
  tools.registerFileFetch()
  const ws = mkdtempSync(join(tmpdir(), 'f922-ws-'))
  const agent = { id: 'session-aaaa1111', session: { header: { cwd: ws } } }
  const exec = { agent, signal: new AbortController().signal }
  return { defs, routed, store, ws, exec, run: (name: string, args: unknown) => defs.get(name)!.execute(args, exec) }
}

describe('#922 formatLocalFileRef / parseLocalFileRef', () => {
  it('round-trips absolute paths (including CJK and spaces) without colliding with parseFileRef', () => {
    const filePath = join(tmpdir(), 'dir with space', '月报.json')
    const line = formatLocalFileRef({ sha256: sha('hello'), size: 5, name: '月报.json', path: filePath })
    expect(parseFileRef(line)).toBeUndefined()
    expect(parseLocalFileRef(`附：${line}`)).toEqual({
      local: true,
      sha256: sha('hello'),
      size: 5,
      name: '月报.json',
      path: filePath,
    })
  })

  it('round-trips maximum-length CJK and Unicode filenames whose percent-encoded name exceeds 512 chars (#1021 B1)', () => {
    const cjk80 = `${'月'.repeat(80)}.txt` // 84 chars, 244 UTF-8 bytes, 724 URL-encoded chars
    const cjk120 = '月'.repeat(120) // 120 UTF-16 units, 1080 URL-encoded chars (exact max)
    const emoji120 = '🚀'.repeat(60) // 120 UTF-16 units, 240 UTF-8 bytes, 720 URL-encoded chars
    for (const name of [cjk80, cjk120, emoji120]) {
      const filePath = join(tmpdir(), name)
      const line = formatLocalFileRef({ sha256: sha(name), size: 12, name, path: filePath })
      expect(parseFileRef(line)).toBeUndefined()
      expect(parseLocalFileRef(line)).toEqual({
        local: true,
        sha256: sha(name),
        size: 12,
        name,
        path: filePath,
      })
    }
  })

  it('rejects relative paths, NUL/newlines, malformed digests, and oversized declarations', () => {
    const goodSha = sha('x')
    expect(parseLocalFileRef(`[A2A file] v1 local sha256=${goodSha} size=1 name=a.txt path=relative%2Fa.txt`)).toBeUndefined()
    expect(parseLocalFileRef(`[A2A file] v1 local sha256=${goodSha} size=1 name=a.txt path=%2Ftmp%2Fa%00b`)).toBeUndefined()
    expect(parseLocalFileRef(`[A2A file] v1 local sha256=${goodSha} size=1 name=a.txt path=%2Ftmp%2Fa%0Ab`)).toBeUndefined()
    expect(parseLocalFileRef(`[A2A file] v1 local sha256=nothex size=1 name=a.txt path=%2Ftmp%2Fa.txt`)).toBeUndefined()
    expect(parseLocalFileRef(`[A2A file] v1 local sha256=${goodSha} size=999999999 name=a.txt path=%2Ftmp%2Fa.txt`)).toBeUndefined()
  })
})

describe('#922 isSameHostFileTarget predicate', () => {
  const mkDeps = (over: Partial<SameHostTargetDeps> = {}): SameHostTargetDeps => ({
    resolveLocalHandle: t => (t === 'dsh/11111111' || t === 'dsh/11111111@abcd1234' ? 'session-11111111' : undefined),
    ownFingerprint: 'abcd1234',
    parseLocalCanvas: h => (h === 'dsh/canvas/local-only' ? 'local-only' : h === 'dsh/canvas/mixed' ? 'mixed' : h === 'dsh/canvas/empty' ? 'empty' : undefined),
    canvasMembersOf: name => (name === 'local-only' ? ['session-11111111'] : name === 'mixed' ? ['session-11111111', 'dsh/99999999'] : []),
    isRemoteMember: m => m.includes('/'),
    isLocalSessionKnown: m => m === 'session-11111111',
    ...over,
  })

  it('matches local sessions (bare or own-fingerprint) and all-local canvases, never remote peers, CLI handles, or mixed canvases', () => {
    const d = mkDeps()
    expect(isSameHostFileTarget('dsh/11111111', d)).toBe(true)
    expect(isSameHostFileTarget('dsh/11111111@abcd1234', d)).toBe(true)
    expect(isSameHostFileTarget('dsh/canvas/local-only', d)).toBe(true)
    expect(isSameHostFileTarget('dsh/canvas/local-only@abcd1234', d)).toBe(true)
    expect(isSameHostFileTarget('dsh/canvas/local-only@ffffffff', d)).toBe(false)
    expect(isSameHostFileTarget('dsh/canvas/mixed', d)).toBe(false)
    expect(isSameHostFileTarget('dsh/canvas/empty', d)).toBe(false)
    expect(isSameHostFileTarget('dsh/99999999', d)).toBe(false)
    expect(isSameHostFileTarget('cli-peer/0123456789abcdef', d)).toBe(false)
  })
})

describe('#922 a2a_file_send + a2a_file_fetch on the same host', () => {
  it('returns { local: true, path, sha256 } and local ref without copying bytes, staging grants, or routing; works without card URL', async () => {
    const h = harness({ ownCardUrl: () => '' })
    const file = join(h.ws, 'result.json')
    writeFileSync(file, '{"ok":true}')
    const out = await h.run('a2a_file_send', { paths: ['result.json'], team: 'dsh/bbbb2222' })
    const expectedReal = realpathSync(file)
    expect(out).toEqual({
      ok: true,
      local: true,
      team: 'dsh/bbbb2222',
      notified: false,
      path: expectedReal,
      sha256: sha('{"ok":true}'),
      size: Buffer.byteLength('{"ok":true}'),
      name: 'result.json',
      files: [{ path: expectedReal, sha256: sha('{"ok":true}'), size: Buffer.byteLength('{"ok":true}'), name: 'result.json' }],
      refs: [formatLocalFileRef({ sha256: sha('{"ok":true}'), size: Buffer.byteLength('{"ok":true}'), name: 'result.json', path: expectedReal })],
      peer_content: false,
    })
    expect(h.routed).toHaveLength(0)
    expect(h.store.usage()).toMatchObject({ files: 0, bytes: 0 })
    expect(h.store.list()).toHaveLength(0)

    // Receiver verifies local path + sha256 in place without copying into a2a-inbox/.
    const receiver = harness({ sessionTeamOf: () => 'dsh/bbbb2222' })
    const fetched = await receiver.run('a2a_file_fetch', { ref: (out.refs as string[])[0]! })
    expect(fetched).toEqual({
      ok: true,
      local: true,
      path: expectedReal,
      size: Buffer.byteLength('{"ok":true}'),
      sha256: sha('{"ok":true}'),
      name: 'result.json',
      from: 'local',
    })
    expect(existsSync(join(receiver.ws, FILE_INBOX_DIR))).toBe(false)
    expect(toolTaint('a2a_file_fetch', fetched)).toBe('a2a-file_fetch')
  })

  it('round-trips a real 80-char Chinese filename end-to-end through a2a_file_send -> ref -> a2a_file_fetch (#1021 B1)', async () => {
    const h = harness()
    const chineseName = `${'月'.repeat(80)}.txt` // 84 chars, 244 UTF-8 bytes, 724 encoded chars (>512)
    const file = join(h.ws, chineseName)
    const content = 'unicode-roundtrip-payload'
    writeFileSync(file, content)
    const sent = await h.run('a2a_file_send', { paths: [chineseName], team: 'dsh/bbbb2222' })
    expect(sent.ok).toBe(true)
    expect(sent.local).toBe(true)
    const ref = (sent.refs as string[])[0]!
    expect(ref.includes(`name=${encodeURIComponent(chineseName)}`)).toBe(true)

    const receiver = harness({ sessionTeamOf: () => 'dsh/bbbb2222' })
    const fetched = await receiver.run('a2a_file_fetch', { ref })
    expect(fetched).toEqual({
      ok: true,
      local: true,
      path: realpathSync(file),
      size: Buffer.byteLength(content),
      sha256: sha(content),
      name: chineseName,
      from: 'local',
    })
    expect(existsSync(join(receiver.ws, FILE_INBOX_DIR))).toBe(false)
    expect(h.store.usage()).toMatchObject({ files: 0, bytes: 0 })
    expect(h.routed).toHaveLength(0)
  })

  it('supports multiple files on same host (omitting single-file top-level path/sha256) and resolves symlinks to real path', async () => {
    const h = harness()
    const real = join(h.ws, 'a.txt')
    const link = join(h.ws, 'link-a.txt')
    const b = join(h.ws, 'b.txt')
    writeFileSync(real, 'alpha')
    symlinkSync(real, link)
    writeFileSync(b, 'beta')
    const out = await h.run('a2a_file_send', { paths: ['link-a.txt', 'b.txt'], team: 'dsh/canvas/local-team' })
    expect(out.ok).toBe(true)
    expect(out.local).toBe(true)
    expect(out.path).toBeUndefined()
    expect((out.files as Array<{ path: string }>).map(f => f.path)).toEqual([realpathSync(real), realpathSync(b)])
    expect(h.store.usage()).toMatchObject({ files: 0 })
    expect(h.routed).toHaveLength(0)
  })

  it('refuses tampered bytes (digest-mismatch), size change (size-mismatch), missing file, directory, and symlink on fetch', async () => {
    const h = harness()
    const file = join(h.ws, 'data.txt')
    writeFileSync(file, 'abcd')
    const sent = await h.run('a2a_file_send', { paths: ['data.txt'], team: 'dsh/bbbb2222' })
    const ref = (sent.refs as string[])[0]!

    // Same size, altered bytes -> digest-mismatch
    writeFileSync(file, 'wxyz')
    expect(await h.run('a2a_file_fetch', { ref })).toEqual(expect.objectContaining({ ok: false, code: 'digest-mismatch' }))

    // Different size -> size-mismatch
    writeFileSync(file, 'longer-content')
    expect(await h.run('a2a_file_fetch', { ref })).toEqual(expect.objectContaining({ ok: false, code: 'size-mismatch' }))

    // Missing file -> not-found
    const missingRef = formatLocalFileRef({ sha256: sha('x'), size: 1, name: 'gone.txt', path: join(h.ws, 'gone.txt') })
    expect(await h.run('a2a_file_fetch', { ref: missingRef })).toEqual(expect.objectContaining({ ok: false, code: 'not-found' }))

    // Directory -> not-file
    const sub = join(h.ws, 'dir')
    mkdirSync(sub)
    const dirRef = formatLocalFileRef({ sha256: sha('x'), size: 0, name: 'dir', path: sub })
    expect(await h.run('a2a_file_fetch', { ref: dirRef })).toEqual(expect.objectContaining({ ok: false, code: 'not-file' }))

    // Symlink -> unsafe-path
    const sym = join(h.ws, 'sym.txt')
    symlinkSync(file, sym)
    const symRef = formatLocalFileRef({ sha256: sha('longer-content'), size: 14, name: 'sym.txt', path: sym })
    expect(await h.run('a2a_file_fetch', { ref: symRef })).toEqual(expect.objectContaining({ ok: false, code: 'unsafe-path' }))
  })

  it('enforces join gate on same-host send and keeps cross-host targets on the #91 blob channel', async () => {
    const gated = harness({ a2aJoinGateRefusal: () => { throw new Error('未加入网络') } })
    writeFileSync(join(gated.ws, 'a.txt'), 'x')
    await expect(gated.run('a2a_file_send', { paths: ['a.txt'], team: 'dsh/bbbb2222' })).rejects.toThrow('未加入网络')

    const h = harness()
    writeFileSync(join(h.ws, 'cross.txt'), 'remote-payload')
    const out = await h.run('a2a_file_send', { paths: ['cross.txt'], team: 'dsh/remote99' })
    expect(out).toEqual(expect.objectContaining({ ok: true, team: 'dsh/remote99', task_id: 'direct-t1' }))
    expect(out.local).toBeUndefined()
    expect(h.routed).toHaveLength(1)
    expect(h.store.grantFor(sha('remote-payload'), ['dsh/remote99'])).toBeDefined()
  })
})
