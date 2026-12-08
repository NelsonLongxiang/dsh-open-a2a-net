// @vitest-environment node
/** docs/design/superagent-ygl-memory.md Y1b: the host creates the team's ygl-trees workspace. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ensureTeamYglHome, ensureTeamYglProject, refreshYglCapabilities, teamYglHome, teamYglProject, teamYglScope, yglCapabilitiesOf, YGL_DB_FILE, type YglRun } from '../../src/superagent/host/ygl-home.ts'
import { yglCardLines, yglRouterLine } from '../../src/superagent/host/cards.ts'
import { evaluate } from '@deepseek-ai/cordis-plugin-loader'

/** Y1d: the card's first step; a card without one fails here instead of passing vacuously. */
const firstStep = (card: string): string => {
  const line = card.split('\n').find(l => l.startsWith('- first:'))
  expect(line, 'the card has a "- first:" step').toBeDefined()
  return line!
}
/** Y1d with the #306 exception: every line of a card that selects a project for the session. */
const projectUseLines = (card: string): string[] => card.split('\n').filter(l => l.includes('project action use'))
/** 0.123+: brief takes the project, so only the task step selects it (task advance takes no project, ygl-trees#306). */
const expectOnlyTaskStepSelects = (card: string): void => {
  expect(firstStep(card)).not.toContain('action use')
  const uses = projectUseLines(card)
  expect(uses, 'exactly one line selects the project').toHaveLength(1)
  expect(uses[0]!.startsWith('- when you take it:'), uses[0]).toBe(true)
}

const quiet = { warn: () => {} }
/** One place, however the two sides spell the separator (the preset may join with "/" where node joins with "\\"). */
const normalise = (path: string): string => path.replace(/\\/g, '/').replace(/\/\.\//g, '/')
const fresh = () => join(mkdtempSync(join(tmpdir(), 'sa-ygl-')), 'team')

describe('the team ygl-trees workspace', () => {
  it('is the same place the presets mount — compared against the preset, not just itself (#1231)', () => {
    expect(teamYglHome({ SUPERAGENT_YGL_HOME: '/x/team' })).toBe('/x/team')
    expect(teamYglHome({ HOME: '/home/a' })).toBe(join('/home/a', '.ygl-trees-superagent'))
    expect(teamYglHome({ USERPROFILE: 'C:/Users/z' })).toBe(join('C:/Users/z', '.ygl-trees-superagent'))
    // #1231: the test above only ever read teamYglHome, so the preset's own expression could drift from it
    // and nothing noticed. When HOME and USERPROFILE are both unset the preset used to interpolate the
    // string "undefined" and mount a second workspace, while the host created and read the real one: writes
    // landed in one database, kb search/list read the other and returned nothing. So read the preset and
    // evaluate both sides on the same environment.
    const preset = readFileSync(join(process.cwd(), 'cordis.patch.yml'), 'utf8')
    const expressions = [...preset.matchAll(/YGL_HOME: !!js (.+)$/gm)].map(m => m[1]!.trim())
    expect(expressions.length, 'the preset mounts YGL_HOME somewhere').toBeGreaterThan(0)
    const envs: NodeJS.ProcessEnv[] = [
      { SUPERAGENT_YGL_HOME: '/x/team' },
      { HOME: '/home/a' },
      { USERPROFILE: 'C:/Users/z' },
      { HOME: '/home/a', USERPROFILE: 'C:/Users/z' },
      {}, // neither: the case that split the two before this fix
    ]
    for (const env of envs) {
      const host = teamYglHome(env)
      // CONTROL: the comparison must be able to fail. If a later edit made the preset read the host's own
      // helper, or made this test compare one value with itself, every case below would pass while proving
      // nothing. On the case that used to break, the OLD spelling must still disagree with the host.
      if (env.HOME === undefined && env.USERPROFILE === undefined && env.SUPERAGENT_YGL_HOME === undefined) {
        const old = new Function('process', 'return (process.env.SUPERAGENT_YGL_HOME ?? `${process.env.HOME ?? process.env.USERPROFILE}/.ygl-trees-superagent`)')
        expect(normalise(old({ env })), 'the old spelling disagrees here, so the check below is not vacuous').not.toBe(normalise(host))
      }
      for (const expression of expressions) {
        // #1251 review: evaluate through the LOADER's own evaluate (the one the runtime uses), with the same
        // context shape it gets there: { process } and nothing else. No require is in scope there — the
        // first version of this fix used require("node:os") and only passed here because this test handed
        // the evaluator a require the host never provides; on the loader it threw ReferenceError with all
        // three env keys unset, exactly the environment this fix targets.
        const presetHome = evaluate({ process: { ...process, env } }, expression)
        expect(normalise(presetHome), `preset ${expression} on ${JSON.stringify(env)}`).toBe(normalise(host))
      }
    }
  })
  it('runs ygl-trees db init with YGL_HOME when there is no database', async () => {
    const home = fresh(), calls: Array<[readonly string[], string | undefined]> = []
    const run: YglRun = async (args, env) => { calls.push([args, env.YGL_HOME]); writeFileSync(join(home, YGL_DB_FILE), '') }
    expect(await ensureTeamYglHome({ logger: quiet, home, run })).toBe('created')
    expect(calls).toEqual([[['db', 'init'], home]])
  })
  it('leaves a workspace that has a database alone', async () => {
    const home = fresh(), calls: unknown[] = []
    await ensureTeamYglHome({ logger: quiet, home, run: async () => { calls.push(1); writeFileSync(join(home, YGL_DB_FILE), '') } })
    expect(await ensureTeamYglHome({ logger: quiet, home, run: async () => { calls.push(2) } })).toBe('present')
    expect(calls).toEqual([1])
  })
  it('does nothing, quietly, without the command; logs any other failure', async () => {
    const warned: string[] = [], logger = { warn: (f: string, ...a: unknown[]) => { warned.push(String(a[0])) } }
    expect(await ensureTeamYglHome({ logger, home: fresh(), run: async () => { throw Object.assign(new Error('spawn ygl-trees ENOENT'), { code: 'ENOENT' }) } })).toBe('unavailable')
    expect(warned).toEqual([])
    expect(await ensureTeamYglHome({ logger, home: fresh(), run: async () => { throw Object.assign(new Error('locked'), { code: 1 }) } })).toBe(process.platform === 'win32' ? 'unavailable' : 'failed')
  })
})

describe('the team project (Y1c)', () => {
  it('is named after the canvas', () => { expect(teamYglProject('运维')).toBe('team-运维') })
  it('is made once, after the workspace, under the host\'s own ygl session', async () => {
    const home = fresh(), calls: Array<[readonly string[], string | undefined, string | undefined]> = []
    const run: YglRun = async (args, env) => { calls.push([args, env.YGL_HOME, env.YGL_SESSION]); if (args[0] === 'db') writeFileSync(join(home, YGL_DB_FILE), '') }
    expect(await ensureTeamYglProject('team-ops', { logger: quiet, home, run })).toBe('created')
    expect(await ensureTeamYglProject('team-ops', { logger: quiet, home, run })).toBe('present')
    // A3 (owner 2026-11-18): it lists the projects first and makes the team's only when it is missing.
    expect(calls.map(c => c[0].slice(0, 3))).toEqual([['db', 'init'], ['project', 'list', '--json'], ['project', 'new', 'team-ops']])
    expect(calls[2]![1]).toBe(home)
    expect(calls[2]![2]).toBe('superagent-host')
  })
  it('does nothing without the command', async () => {
    expect(await ensureTeamYglProject('team-x', { logger: quiet, home: fresh(), run: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) } })).toBe('unavailable')
  })
})

describe('A3: a team project that exists is not made again (owner 2026-11-18)', () => {
  it('lists first and runs no project new when the team project is there', async () => {
    const home = fresh(), calls: string[][] = []
    const run: YglRun = async (args) => { calls.push([...args]); if (args[0] === 'db') writeFileSync(join(home, YGL_DB_FILE), ''); if (args[1] === 'list') return JSON.stringify([{ name: 'team-b' }, { name: 'team-ops' }]) }
    expect(await ensureTeamYglProject('team-ops-a3', { logger: quiet, home, run })).toBe('created')
    calls.length = 0
    const other = fresh()
    const run2: YglRun = async (args) => { calls.push([...args]); if (args[0] === 'db') writeFileSync(join(other, YGL_DB_FILE), ''); if (args[1] === 'list') return JSON.stringify([{ name: 'team-ops' }]) }
    expect(await ensureTeamYglProject('team-ops', { logger: quiet, home: other, run: run2 })).toBe('present')
    expect(calls.some(c => c[1] === 'new')).toBe(false)
  })
  it('still makes it when the list cannot be read', async () => {
    const home = fresh(), calls: string[][] = []
    const run: YglRun = async (args) => { calls.push([...args]); if (args[0] === 'db') writeFileSync(join(home, YGL_DB_FILE), ''); if (args[1] === 'list') return 'not json' }
    expect(await ensureTeamYglProject('team-q', { logger: quiet, home, run })).toBe('created')
    expect(calls.at(-1)?.slice(0, 3)).toEqual(['project', 'new', 'team-q'])
  })
})

describe('Y1d: what the installed ygl-trees can do (owner 2026-11-18)', () => {
  it('reads the version into capabilities; unknown counts as the oldest', () => {
    expect(yglCapabilitiesOf(undefined)).toEqual({ briefHonorsProject: false, kbScope: false })
    expect(yglCapabilitiesOf('garbage')).toEqual({ briefHonorsProject: false, kbScope: false })
    expect(yglCapabilitiesOf('0.122.0')).toEqual({ version: '0.122.0', briefHonorsProject: false, kbScope: false })
    expect(yglCapabilitiesOf('0.123.0')).toEqual({ version: '0.123.0', briefHonorsProject: true, kbScope: false })
    expect(yglCapabilitiesOf('0.126.0\n')).toEqual({ version: '0.126.0', briefHonorsProject: true, kbScope: true })
    expect(yglCapabilitiesOf('1.0.0')).toMatchObject({ briefHonorsProject: true, kbScope: true })
  })
  it('warns once at start below 0.126.0, and says nothing when ygl-trees is absent', async () => {
    const warnings: string[] = []
    const logger = { warn: (f: string, ...a: unknown[]) => { warnings.push([f, ...a].join(' ')) } }
    expect(await refreshYglCapabilities({ logger, read: async () => '0.122.0' })).toMatchObject({ kbScope: false })
    expect(warnings.join()).toContain('0.123.0 fixes it')
    warnings.length = 0
    expect(await refreshYglCapabilities({ logger, read: async () => undefined })).toEqual({ briefHonorsProject: false, kbScope: false })
    expect(warnings).toEqual([])
    expect(await refreshYglCapabilities({ logger, read: async () => '0.126.0' })).toMatchObject({ kbScope: true })
    expect(warnings).toEqual([])
  })
})

describe('Y1e: a team kb scope (owner 2026-11-18)', () => {
  it('is bench:team-<canvas>, or a stable hash when the canvas name has other characters', () => {
    expect(teamYglScope('ops')).toBe('bench:team-ops')
    const hashed = teamYglScope('运维')
    expect(hashed).toMatch(/^bench:teamh-[0-9a-f]{16}$/)
    expect(teamYglScope('运维')).toBe(hashed)
    expect(teamYglScope('x'.repeat(80))).toMatch(/^bench:teamh-[0-9a-f]{16}$/)
    // #739 review R2: a literal canvas named after another canvas's digest does not get that canvas's scope.
    const digest = hashed.slice('bench:teamh-'.length)
    expect(teamYglScope(digest)).toBe(`bench:team-${digest}`)
    expect(teamYglScope(digest)).not.toBe(hashed)
    expect(teamYglScope(`h-${digest}`)).not.toBe(hashed)
  })
  it('the member card keeps today\'s steps on an old or unknown ygl-trees', () => {
    const old = yglCardLines('team-ops', { scope: 'bench:team-ops', caps: yglCapabilitiesOf('0.122.0') })
    expect(firstStep(old.join('\n'))).toContain('domain project action use name "team-ops"')
    expect(old.join('\n')).not.toContain('scope')
    expect(yglCardLines('team-ops')).toEqual(old)
  })
  it('drops the project-use step from 0.123.0, and adds the team scope from 0.126.0', () => {
    const mid = yglCardLines('team-ops', { scope: 'bench:team-ops', caps: yglCapabilitiesOf('0.123.0') }).join('\n')
    expectOnlyTaskStepSelects(mid)
    expect(mid).toContain('domain agent action brief with project "team-ops"')
    expect(mid).not.toContain('scope')
    const now = yglCardLines('team-ops', { scope: 'bench:team-ops', caps: yglCapabilitiesOf('0.126.0') }).join('\n')
    expect(now).toContain('with scope "bench:team-ops" (this team\'s notes)')
    expect(now).toContain('kb add what the next session should reuse, with scope "bench:team-ops"')
    expect(now).toContain('make no other project')
    expectOnlyTaskStepSelects(now)
  })
  it('#1231: an empty scope means "unattributed only", so the card must not send a member after it as if it were everything', () => {
    // Measured in ygl-trees (packages/research/pipeline/src/reads.ts):
    //   kbList(scope === undefined) -> every note
    //   kbList("")                  -> WHERE scope = ''  (notes with no grant scope)
    // The card told a member to search the team scope "then again with scope \"\" (notes from before team
    // scopes)". Read as "and then the rest", it returns 0 for a team whose notes all carry the team scope,
    // which is exactly how a team node reported "writes succeed, search and list return nothing" (#1231).
    // The difference must stay visible, so the regression pins both halves: the empty scope is named as
    // UNATTRIBUTED ONLY, and the way to read everything is named as no scope at all.
    const card = yglCardLines('team-ops', { scope: 'bench:team-ops', caps: yglCapabilitiesOf('0.126.0') }).join('\n')
    expect(card).toContain('with scope "bench:team-ops"')
    expect(card).toContain('unattributed only')
    expect(card).toContain('omit scope')
    // It must never again describe the empty scope as the older notes at large.
    expect(card).not.toContain('notes from before team scopes')
    const router = yglRouterLine('team-ops', 'bench:team-ops')
    expect(router).toContain('unattributed only')
    expect(router).not.toContain('then with scope "" (notes from before team scopes)')
  })
  it('Y2: every card asks for a skill match first and a task for the ticket, todo to doing to done, with its id on the report', () => {
    const cards = {
      old: yglCardLines('team-ops', { scope: 'bench:team-ops', caps: yglCapabilitiesOf('0.122.0') }).join('\n'),
      mid: yglCardLines('team-ops', { scope: 'bench:team-ops', caps: yglCapabilitiesOf('0.123.0') }).join('\n'),
      now: yglCardLines('team-ops', { scope: 'bench:team-ops', caps: yglCapabilitiesOf('0.126.0') }).join('\n'),
      bare: yglCardLines().join('\n'),
    }
    for (const [name, card] of Object.entries(cards)) {
      expect(card, name).toContain('mcp__ygl__read domain agent action match with query set to this ticket\'s subject')
      expect(card, name).toContain('domain skill action show')
      expect(card, name).toContain('domain task action add with text set to this ticket\'s title')
      expect(card, name).toContain('domain task action advance id <its id> to doing')
      expect(card, name).toContain('domain task action advance id <the task id> to done')
      expect(card, name).toContain('pass the ids you wrote in ygl on a2a_ticket_report, the task id too')
      // rel attach needs a tree node, and a team project has none until the owner decides its milestones.
      expect(card, name).not.toContain('rel attach')
      expect(card, name).not.toContain('domain rel')
    }
    for (const name of ['old', 'mid', 'now'] as const) {
      expect(cards[name], name).toContain('title and project "team-ops", then')
      // task advance takes no project in the ygl MCP: the task step selects it for the session before add and advance.
      expect(cards[name], name).toContain('domain project action use name "team-ops" (for your session only; task advance takes no project), then domain task action add')
    }
    expect(cards.bare).not.toContain('and project')
    // The match and task steps come before the work; done comes before kb add.
    expect(cards.now.indexOf('action match')).toBeLessThan(cards.now.indexOf('as you go'))
    expect(cards.now.indexOf('to done')).toBeLessThan(cards.now.indexOf('kb add what the next session'))
  })
  it('the router line names the scope only when there is one', () => {
    expect(yglRouterLine('team-ops')).toContain('pass it as project')
    // #1231: the scope is still named, but the empty scope is no longer offered as "then the rest".
    expect(yglRouterLine('team-ops', 'bench:team-ops')).toContain('scope "bench:team-ops"')
  })
})
