// @vitest-environment node
/** One request to the server that the windows of Codex share, over `codex app-server proxy`: what it answers, and what is known where it answers nothing. */
import { spawnSync } from 'node:child_process'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { askCodex } from '../../cli/codex-server.mjs'
import { codexAt, THREAD } from '../codex.ts'
import { mkdtempSync } from '../temp-dirs.ts'

function machine() {
  const home = mkdtempSync(join(tmpdir(), 'codex-server-')), codex = codexAt(home), env = { PATH: process.env.PATH, CODEX_HOME: join(home, '.codex') }
  const other = (script: string): string => { const path = join(home, 'other.exe'); writeFileSync(path, `#!/bin/sh\n${script}\n`); chmodSync(path, 0o755); return path }
  return {
    home, codex, other, ask: (method?: string, params?: object, { ms = 8_000, file = codex.program } = {}): Promise<unknown> => askCodex(file, env, method, params, ms),
    left: (): string[] => spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout.split('\n').filter(line => line.includes(home)),
  }
}
const steer = (text: string, more: object = {}): object => ({ threadId: THREAD, expectedTurnId: 't', input: [{ type: 'text', text, text_elements: [] }], ...more })

it('puts one request to it and gives what it answers; without one only whether it is there is looked at; nothing of it is left', async () => {
  const { codex, ask, left } = machine(); codex.shares()
  expect(await ask('thread/loaded/list', {})).toEqual({ result: { data: [THREAD], nextCursor: null } }); expect(await ask()).toEqual({ result: { userAgent: 'made up' } })
  // The connection stays for a moment after the answer: the server sets to work only then.
  expect(left()).not.toEqual([]); await vi.waitFor(() => { expect(left()).toEqual([]) }, { timeout: 10_000, interval: 200 })
}, 20_000)

it.each([['whole', ''], ['in pieces, beside a sign of life it wants answered and what it tells of its own accord', 'pieces']] as const)('sends requests of any length, and hears the answer %s', async (_how, manner) => {
  const { codex, ask } = machine(); codex.shares(manner); codex.starts()
  for (const length of [3, 300, 70_000]) { const text = 'x'.repeat(length); expect(await ask('turn/steer', steer(text))).toEqual({ result: { turnId: 't' } }); expect(readFileSync(codex.path, 'utf8')).toContain(`"${text}"`) }
}, 20_000)

it('gives its reason when it says no', async () => {
  const { codex, ask } = machine(); codex.shares(); codex.starts(); const before = readFileSync(codex.path, 'utf8')
  expect(await ask('turn/steer', steer('go on', { expectedTurnId: 'another' }))).toEqual({ refused: 'expected active turn id' }); expect(await ask('turn/steer', steer('go on', { threadId: 'another' }))).toEqual({ refused: 'thread not found' })
  expect(readFileSync(codex.path, 'utf8')).toBe(before)
}, 20_000)

it('tells a request that was never put from one that nobody answered', async () => {
  const { home, codex, other, ask, left } = machine(), never = [codex.program, join(home, 'nowhere.exe'), other('exit 0')]
  for (const file of never) expect(await ask('thread/loaded/list', {}, { file }), file).toBeUndefined()
  codex.shares('refuses'); expect(await ask('thread/loaded/list', {})).toBeUndefined()
  // Something else answers there, or more than anybody would: it is not waited for. Or nothing answers.
  const began = Date.now(), says = (text: string): string => `printf '${text}'; exec sleep 60`
  for (const script of ['exec cat', says('HTTP/1.1 404 Not Found\\r\\n\\r\\n'), 'head -c 20000 /dev/zero; exec sleep 60', says('HTTP/1.1 101 Up\\r\\n\\r\\n\\201\\177\\000\\000\\000\\001\\000\\000\\000\\000')]) expect(await ask('thread/loaded/list', {}, { file: other(script) }), script).toBeUndefined()
  expect(Date.now() - began).toBeLessThan(6_000)
  expect(await ask('thread/loaded/list', {}, { file: other('exec sleep 60'), ms: 300 })).toBeUndefined()
  codex.shares('silent'); expect(await ask('thread/loaded/list', {}, { ms: 4_000 })).toEqual({ sent: true }); await vi.waitFor(() => { expect(left()).toEqual([]) }, { timeout: 10_000, interval: 200 })
}, 40_000)
