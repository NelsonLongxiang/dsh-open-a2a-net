/** Hosts with a team, for the cases of what its owner reads of it: real hosts, and the shipped client where a CLI speaks. */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { bootNode, cliEnv, postJson, reservePort, type MeshNode } from './harness.ts'
import { host } from './owner-sessions.ts'

export type Row = Record<string, any>
/** The other hosts of a case. */
export const far: MeshNode[] = []
afterEach(async () => { for (const node of far.splice(0)) await node.dispose() })
export const post = async (node: MeshNode, path: string, body: unknown): Promise<Row> => await (await postJson(node.baseUrl, `/__dsh_a2a/${path}`, body)).json() as Row

/** One host whose owner reads, with two sessions in `team`; and another one beside it when a team reaches that far. */
export async function lab({ beside, ...more }: { beside?: true | 'answers' } & Parameters<typeof host>[0] = {}) {
  const own = await reservePort(), other = await reservePort()
  // The one that is read is started last: in one process the delegates of the last one count.
  if (beside !== undefined) { far.push(await bootNode({ name: 'B', session: 'far', team: 'beta', port: other, peers: [`http://127.0.0.1:${String(own)}`], sessionNodes: true, teamScope: false, silent: beside === true })); await post(far[0]!, 'join', { id: 'session-0123456789abcdef' }) }
  const h = await host({ port: own, peers: far.map(({ baseUrl }) => baseUrl), teamScope: false, cardCacheTtlMs: 0, remoteRowsTtlMs: 0, directSyncBudgetMs: 800, ...more }), add = async (...ids: string[]): Promise<void> => { for (const id of ids) expect(await post(h.node, 'canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true }) }
  /** A CLI that has this host as its home, or the one at `base`, with a folder of its own. It has run nothing but `init` unless it `publishes`. */
  const seat = async (name: string, harness: string, env: Record<string, string> = {}, { base = h.node.baseUrl, publishes = true } = {}) => {
    const home = mkdtempSync(join(tmpdir(), 'team-cli-')), runs = async (own: Record<string, string>, ...args: string[]): Promise<void> => await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(process.cwd(), 'cli/a2a.mjs'), ...args], { env: cliEnv(home, { CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', ...env, ...own, A2A_HARNESS: harness }) }); let out = ''
      child.stdout.on('data', data => { out += String(data) }); child.stderr.on('data', data => { out += String(data) }); child.on('error', reject)
      child.on('close', code => { if (code === 0) resolve(); else reject(new Error(`${args.join(' ')}: ${String(code)} ${out}`)) })
    })
    const run = async (...args: string[]): Promise<void> => await runs({}, ...args)
    await run('init', name, '--harness', harness, '--home', base); if (publishes) await run('publish')
    return { run, runs, home, handle: (JSON.parse(readFileSync(join(home, 'cli.json'), 'utf8')) as Row).handle as string }
  }
  return { ...h, add, seat, teams: async (token?: string): Promise<Row[]> => (await h.call('GET', 'user/teams', undefined, token)).teams as Row[] }
}
export const ONE = { handle: 'dsh/aaaaaaaa', name: 'queue-host-aaaaaaaa' }, TWO = { handle: 'dsh/bbbbbbbb', name: 'queue-host-bbbbbbbb' }, FAR = { handle: 'beta/01234567', name: 'far-01234567' }
