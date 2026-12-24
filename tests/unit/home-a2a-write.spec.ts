// @vitest-environment node
/** #812 review / #808 P2: the one home-layer a2a write, against a real file (the route and the blueprint both call it). */
import { mkdtempSync } from '../temp-dirs.ts'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HOME_FILES as fs, takesFrom } from '../../src/home-layer.ts'
import { writeHomeA2a, type HomeFiles, type Taken } from '../../src/owner-settings.ts'
import { Config } from '../../src/config.ts'

/** How open the files were that the host's own reader was given; what a reader of another version says of a file. */
const reader = vi.hoisted(() => ({ modes: [] as number[], says: undefined as string | undefined }))
vi.mock('@deepseek-ai/dsh-app-boot', async original => {
  const host = await original<{ loadOptionalPatches(bin: string, file: string): unknown }>()
  return { ...host, loadOptionalPatches: (bin: string, file: string) => {
    if (existsSync(file)) reader.modes.push(statSync(file).mode & 0o777)
    if (reader.says !== undefined) throw Error(`${bin}: failed to parse patches ${file}: ${reader.says}`)
    return host.loadOptionalPatches(bin, file)
  } }
})
const defaults = Config({} as never) as unknown as Record<string, unknown>
const PROFILE = { peers: ['http://peer.example:13080'], originClaimUrl: 'http://self.example:3081', originClaimAudiences: ['http://self.example:3081'] }
const effective = (extra: Record<string, unknown> = {}) => Config({ ...PROFILE, ...extra } as never) as unknown as Record<string, unknown>
const home = () => mkdtempSync(join(tmpdir(), 'home-a2a-'))

// What the host makes of a file when it starts, read here apart from the writer. It refuses to start with a file this throws on.
const loader = createRequire(import.meta.resolve('@deepseek-ai/cordis-plugin-loader'))
const { load } = loader('js-yaml'), { entryListSchema, applyEntryPatches } = loader('@deepseek-ai/cordis-plugin-include')
type Row = { id: string; disabled?: boolean; config?: Record<string, unknown> }
const OURS = '@nelsonlongxiang/dsh-open-a2a-net'
/** The rows the host has with this home layer, over a profile that sets PROFILE; `passed` gets a line for each row it passes over. */
const hostReads = (yaml: string, passed: string[] = []): Row[] => applyEntryPatches([{ id: 'a2a', name: OURS, config: PROFILE }, { id: 'other', name: 'other' }, { id: 'a2a-other', name: 'a2a-other' }], load(yaml, { schema: entryListSchema }), (...warning: string[]) => { passed.push(warning.join(' ')) })
const running = (yaml: string): Record<string, unknown> => Config(hostReads(yaml).findLast(row => row.id === 'a2a')!.config as never) as unknown as Record<string, unknown>
/** What it does with the rows that are not ours, those it passes over included. */
const others = (yaml: string): unknown => { const passed: string[] = []; return { rows: hostReads(yaml, passed).filter(row => row.id !== 'a2a'), passed } }

/** Home layers a person may have, each one the host reads: what it is like, what is in it, how many rows of ours come to it. */
const FORMS: ReadonlyArray<readonly [string, string | undefined, 0 | 1]> = [
  ['no file', undefined, 1], ['an empty list written out', '[]\n', 1], ['an empty list under a note', '# mine\n[ ] # nothing yet\n', 1],
  ['a row of another, no line end', '- id: other\n  disabled: true', 1], ['the mark of a document first', '---\n- id: other\n  disabled: true\n', 1],
  ['our row without settings', '- id: a2a\n  disabled: false\n- id: other\n  disabled: true\n', 1], ['our row without settings before one with', '- id: a2a\n  disabled: false\n- id: other\n  config:\n    announce: true\n', 1],
  ['settings with nothing in them', '- id: a2a\n  config:\n  disabled: false\n', 0],
  ['a list in brackets over several lines', "- id: a2a\n  config:\n    peers: [\n      'http://a.example:1',\n      'http://b.example:2' # one [ more\n    ]\n    announce: true\n", 0],
  ['brackets that close further out', "- id: a2a\n  config:\n    originClaimAudiences: [\n  'http://self.example:3'\n  ]\n    peers: [\n    'http://a.example:1',\n  ]\n    announce: true\n", 1],
  ['a bracket on a line of its own', "- id: a2a\n  config:\n    peers:\n      [\n      'http://a.example:1'\n  ]\n    announce: true\n", 0],
  ['settings before rows of others', '- id: a2a\n  config:\n    announce: true\n    peers: ["http://a.example:1"]\n- id: other\n  disabled: true\n- id: a2a-other\n  disabled: true\n', 0],
  ['settings before those of another with the same names', '- id: a2a\n  config:\n    announce: true\n- id: other\n  config:\n    teamScope: true\n    peers: ["http://o.example:9"]\n    seatNames: {}\n', 0],
  ['keys in quotes', '- id: "a2a" # us\n  config: # ours\n    "peers": ["http://a.example:1"]\n    \'teamScope\' : true\n', 0],
  ['notes that begin further out', '- id: a2a\n# the office\n  config:\n    teamScope: true\n# its peers\n    peers:\n      - http://a.example:1\n\n      # the second\n      - http://b.example:2\n    announce: true\n', 0],
  ['peers with one struck out from the first column on', '- id: a2a\n  config:\n    peers:\n      - http://a.example:1\n#      - http://old.example:9\n      - http://b.example:2\n    announce: true\n', 0],
  ['items at the indentation of their key', '- id: a2a\n  config:\n    peers:\n    - http://a.example:1 # first: the office\n    - http://b.example:2\n    announce: true\n', 0],
  ['a name with a bracket in it', '- id: a2a\n  config:\n    seatNames: {"session-0123456789abcdef":"front [1"}\n    announce: true\n', 0],
  ['the same words further in', '- id: a2a\n  config:\n    originClaimByPeer:\n      peers: http://self.example:3\n      teamScope: http://self.example:4\n    announce: true\n', 0],
  ['our row in braces', "- { id: a2a, config: { peers: ['http://a.example:1'], announce: true } }\n- id: other\n  disabled: true\n", 1],
  ['settings in braces', "- id: a2a\n  config: { peers: ['http://a.example:1'], announce: true }\n", 1], ['settings three spaces in', '- id: a2a\n  config:\n   announce: true\n', 1],
  ['settings six spaces in', '- id: a2a\n  config:\n      announce: true\n', 1], ['our row with more space', '-   id: a2a\n    config:\n      announce: true\n', 1],
  ['settings in braces on the next line', "- id: a2a\n  config:\n    { peers: ['http://a.example:1'], announce: true }\n", 1],
  ['a row in braces after one by line', '- id: a2a\n  config:\n    announce: true\n- { "id": "a2a", config: { announce: false } }\n', 1],
  ['a row whose id comes later after one by line', '- id: a2a\n  config:\n    announce: true\n- disabled: false\n  id: a2a # us\n  config:\n    announce: false\n', 1],
  ['the mark some editors put first', '\uFEFF- id: a2a\r\n  config:\r\n    announce: true\r\n', 0], ['that mark before a row of another', '\uFEFF- id: other\n  disabled: true\n', 1],
  ['two rows of ours', '- id: a2a\n  config:\n    announce: false\n- id: a2a\n  config:\n    announce: true\n', 0],
  ['lines that end with a return', '- id: a2a\r\n  config:\r\n    peers:\r\n      - http://a.example:1\r\n    announce: true\r\n', 0],
  ['such lines and notes, two rows of ours', '- id: a2a\r\n  config:\r\n    teamScope: true\r\n- id: a2a # office\r\n  config:\r\n    teamScope: true\r\n', 0],
  ['such lines, a row in braces after one by line', '- id: a2a\r\n  config:\r\n    teamScope: true\r\n- { id: a2a, config: { teamScope: true } }\r\n', 1],
  ['a name and a note with an apostrophe each', "- id: a2a\n  config:\n    seatNames: { session-0123456789abcdef: Tom's desk } # don't rename\n    announce: true\n- id: other\n  disabled: true\n", 0],
  ['a peer and a note with an apostrophe each', "- id: a2a\n  config:\n    peers: [ http://a.example:1/it's ] # Tom's\n    announce: true\n- id: other\n  disabled: true\n", 0],
  ['inches in a name and in a note', '- id: a2a\n  config:\n    seatNames: { session-0123456789abcdef: 27" desk } # the 27" one\n    teamScope: true\n', 0],
  ['a name over two lines with a bracket in the second', '- id: a2a\n  config:\n    seatNames: { "session-0123456789abcdef": "front\n      desk [2", "session-1111222233334444": back }\n    teamScope: true\n', 0],
  ['folded text with a line that begins with a bracket', '- id: a2a\n  config:\n    agentName: >-\n      Office\n      [main\n    teamScope: true\n', 0],
  ['folded names with brackets left open', '- id: a2a\n  config:\n    seatNames:\n      session-0123456789abcdef: >-\n        Office\n        (a) and\n        {b\n    announce: true\n- id: other\n  disabled: true\n', 0],
  ['peers that another row takes over', '- id: a2a\n  config:\n    peers: &p\n      - http://a.example:1\n- id: other\n  config:\n    peers: *p\n', 1],
  ['a switch that another one takes over', '- id: a2a\n  config:\n    teamScope: &on true\n    announce: *on\n', 1],
  ['keys with a tag or a mark of their own', '- id: a2a\n  config:\n    !!str teamScope: true\n    &k announce: true\n', 1],
  ['settings by line, then a row of ours without any', '- id: a2a\n  config:\n    announce: true\n- id: a2a\n  disabled: false\n', 0],
  ['our row with the name of this package', `- id: a2a\n  name: '${OURS}'\n  config:\n    announce: true\n`, 0],
  ['our row with the name of another, which the host passes over', '- id: a2a\n  name: a2a\n  config:\n    announce: true\n', 1],
  ['such a row after a right one with the same settings', '- id: a2a\n  config:\n    announce: true\n- id: a2a\n  name: a2a\n  config:\n    announce: true\n', 1],
  ['a row that brings us, with settings', `- insert:\n    - id: a2a\n      name: '${OURS}'\n      config:\n        announce: true\n`, 1],
  ['our row before one that brings us', `- id: a2a\n  config:\n    announce: false\n- insert:\n    - id: a2a\n      name: '${OURS}'\n      config:\n        announce: true\n`, 1],
]

describe('writeHomeA2a', () => {
  it('a first teamScope switch writes a home block that keeps the profile layer\'s peers and originClaim*', () => {
    const h = home()
    expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs)).toMatchObject({ ok: true })
    const yaml = readFileSync(join(h, 'cordis.patch.yml'), 'utf8')
    expect(yaml).toContain('    peers: ["http://peer.example:13080"]')
    expect(yaml).toContain('    originClaimUrl: "http://self.example:3081"')
    expect(yaml).toContain('    teamScope: false')
  })
  it('refuses, and writes nothing, when a new row would hide a credential, whichever layer it is in', () => {
    const h = home(), file = join(h, 'cordis.patch.yml'), change = () => writeHomeA2a(h, { teamScope: false }, effective({ apiKey: 'k' }), defaults, fs)
    const says = { ok: false, code: 'credentials', error: expect.stringMatching(/cordis\.patch\.yml 没有写入：.*盖住现在的 apiKey，.*连同 apiKey。$/) }
    expect(change()).toMatchObject(says)
    expect(existsSync(file)).toBe(false)
    writeFileSync(file, '- { id: a2a, config: { apiKey: k } }\n')
    expect(change()).toMatchObject(says)
    expect(readFileSync(file, 'utf8')).toBe('- { id: a2a, config: { apiKey: k } }\n')
    // Named there and empty today: a new row would hide it on the day it is set.
    const fromOutside = '- { id: a2a, config: { apiKey: !!js process.env.A2A_KEY_NOT_SET } }\n'
    writeFileSync(file, fromOutside)
    expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs)).toMatchObject(says)
    expect(readFileSync(file, 'utf8')).toBe(fromOutside)
    // Also where the row that brings us names it.
    const brought = `- insert:\n    - id: a2a\n      name: '${OURS}'\n      config:\n        apiKey: !!js process.env.A2A_KEY_NOT_SET\n`
    writeFileSync(file, brought)
    expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs)).toMatchObject(says)
    expect(readFileSync(file, 'utf8')).toBe(brought)
    // By line it stays where it is, and nothing is hidden, whatever rows of ours come after.
    for (const after of ['', '- id: a2a\n  disabled: false\n']) {
      writeFileSync(file, `- id: a2a\n  config:\n    apiKey: k\n${after}`)
      expect(change()).toMatchObject({ ok: true })
      expect(readFileSync(file, 'utf8')).toBe(`- id: a2a\n  config:\n    teamScope: false\n    apiKey: k\n${after}`)
    }
  })
  it.each(FORMS)('the host starts with what was written into %s: all it had, and the change', (_form, before, more) => {
    const h = home(), file = join(h, 'cordis.patch.yml'), at = (): string => readFileSync(file, 'utf8')
    if (before !== undefined) writeFileSync(file, before)
    const had = running(before ?? '[]')
    expect(writeHomeA2a(h, { teamScope: false, network: { peers: ['http://c.example:3'] } }, had, defaults, fs)).toMatchObject({ ok: true })
    expect(running(at())).toEqual({ ...had, teamScope: false, peers: ['http://c.example:3'] })
    expect(others(at())).toEqual(others(before ?? '[]'))
    const seatNames = { 'session-0123456789abcdef': "Ann's [1" }
    expect(writeHomeA2a(h, { announce: false, seatNames, network: { peers: [] } }, running(at()), defaults, fs)).toMatchObject({ ok: true })
    expect(running(at())).toEqual({ ...had, teamScope: false, peers: [], announce: false, seatNames })
    expect(others(at())).toEqual(others(before ?? '[]'))
    const rows = (yaml = ''): number => yaml.match(/^\s*-.*\bid:.*a2a/gm)?.length ?? 0
    expect(rows(at())).toBe(rows(before) + more)
    expect(readdirSync(h)).toEqual(['cordis.patch.yml'])
  })
  it('an empty file, with which the host does not start, becomes one with which it does; the notes beside an empty list stay', () => {
    const h = home(), file = join(h, 'cordis.patch.yml'), row = '- id: a2a\n  config:\n    teamScope: false\n', change = () => writeHomeA2a(h, { teamScope: false }, defaults, defaults, fs)
    for (const [before, after] of [['', row], ['\n', `\n${row}`], ['# mine\n[ ] # nothing yet\n', `# mine\n # nothing yet\n${row}`]] as const) {
      writeFileSync(file, before)
      expect(change()).toMatchObject({ ok: true })
      expect(readFileSync(file, 'utf8')).toBe(after)
      expect(running(after)).toMatchObject({ ...PROFILE, teamScope: false, peers: [], originClaimUrl: '', originClaimAudiences: [] })
    }
  })
  it('a new row carries what was written since the host started, not what the host started with', () => {
    const h = home(), file = join(h, 'cordis.patch.yml')
    expect(writeHomeA2a(h, { network: { peers: ['http://c.example:3'] } }, effective(), defaults, fs)).toMatchObject({ ok: true })
    writeFileSync(file, '- { id: a2a, config: { peers: ["http://c.example:3"] } }\n')
    expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs)).toMatchObject({ ok: true })
    expect(running(readFileSync(file, 'utf8'))).toMatchObject({ teamScope: false, peers: ['http://c.example:3'] })
  })
  // `says`: the words of DSH 0.3.0's reader; without them it is the one this package is tested with, whose words are of the same kind.
  it.each([
    ['apiKey: "hidden-word', undefined, '5:1'], ['apiKey: *hidden-word', undefined, '3:25'], ['apiKey: !hidden-word', undefined, '4:5'], ['apiKey: |hidden-word', undefined, '3:14'], ["> apiKey: 'hidden-word'", undefined, '3:7'],
    ['apiKey: !hidden-word', 'YAMLWarning: Unresolved tag: !hidden-word at line 3, column 13:\n\n    apiKey: !hidden-word\n            ^^^^^^^^^^^^\n', '3:13'],
    ['apiKey: *hidden-word(12:34)', 'YAMLParseError: Unresolved alias: *hidden-word(12:34)', ''],
    ["> apiKey: 'hidden-word'", "YAMLParseError: Not a YAML token: apiKey: 'hidden-word' at line 3, column 7:\n\n    > apiKey: 'hidden-word'\n      ^^^^^^^^^^^^^^^^^^^^^\n", '3:7'],
  ])('a file the host cannot read is left as it is: it says where, and no word of what stands there (%s, %j)', (line, says, place) => {
    const h = home(), file = join(h, 'cordis.patch.yml'), broken = `- id: a2a\n  config:\n    ${line}\n    teamScope: true\n`
    writeFileSync(file, broken)
    reader.says = says
    try {
      const [row, column] = place.split(':')
      expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs)).toEqual({ ok: false, code: 'layout', path: file, error: `${file} 没有写入：宿主读不了现在这份文件，下次启动也会停在这里，请先手工改好${place === '' ? '' : `：读到第 ${row!} 行第 ${column!} 个字停下的`}。` })
      expect(takesFrom(file)).toEqual(Error(place))
    } finally { reader.says = undefined }
    expect(readFileSync(file, 'utf8')).toBe(broken)
    expect(readdirSync(h)).toEqual(['cordis.patch.yml'])
  })
  it('rows the host cannot put to use are a file it does not start with', () => {
    const h = home(), file = join(h, 'cordis.patch.yml')
    writeFileSync(file, '- insert: 5\n')
    expect(() => hostReads('- insert: 5\n')).toThrow()
    expect(takesFrom(file)).toEqual(Error(''))
  })
  it.each([['has neither', () => { throw Error('Cannot find package') }], ['has no way to apply them', () => ({ loadOptionalPatches: () => [], composeEntries: undefined })], ['has no way to read them', () => ({ loadOptionalPatches: undefined, composeEntries: () => [] })]])('a host that %s is not said to be unable to read the file', async (_what, boot) => {
    vi.resetModules()
    vi.doMock('@deepseek-ai/dsh-app-boot', boot)
    const { takesFrom } = await import('../../src/home-layer.ts'), file = join(home(), 'cordis.patch.yml')
    expect(takesFrom(file)).toStrictEqual({ rows: [], config: undefined }) // where no file is, nobody needs to read one
    writeFileSync(file, '[]\n')
    expect(takesFrom(file)).toBeUndefined()
  })
  it('without the host\'s reader nothing is written, and it says where the settings are, on a standalone node too', () => {
    const h = home()
    expect(writeHomeA2a(h, { teamScope: false }, effective({ apiKey: 'k' }), defaults, { ...fs, takes: () => undefined }))
      .toMatchObject({ ok: false, code: 'no-reader', error: `没有写入：这里拿不到宿主自己的读取程序，写好的内容没法先核一遍。请手工改好再重启：独立节点（a2a-net serve）改它的 node.json，DSH 宿主改 ${join(h, 'cordis.patch.yml')}。` })
    expect(readdirSync(h)).toEqual([])
  })
  it('a disk that takes no more is not told as a file the host cannot read', () => {
    const full = (): never => { throw Error('ENOSPC: no space left on device') }
    expect(() => writeHomeA2a(home(), { teamScope: false }, effective(), defaults, { ...fs, takes: full })).toThrow('ENOSPC')
  })
  it.skipIf(process.platform === 'win32')('what the host\'s reader is given on trial is for our eyes only', () => {
    reader.modes.length = 0
    expect(writeHomeA2a(home(), { teamScope: false }, effective(), defaults, fs)).toMatchObject({ ok: true })
    expect(new Set(reader.modes)).toEqual(new Set([0o600]))
  })
  it.each(['.inf', '-.inf', '.nan'])('%s, which a new row has no word for, is not lost: by line it stays, elsewhere nothing is written', value => {
    const h = home(), file = join(h, 'cordis.patch.yml'), change = () => writeHomeA2a(h, { teamScope: false }, running(existsSync(file) ? readFileSync(file, 'utf8') : '[]'), defaults, fs)
    writeFileSync(file, `- id: a2a\n  config:\n    cardTtlMs: ${value}\n`)
    expect(change()).toMatchObject({ ok: true })
    expect(readFileSync(file, 'utf8')).toBe(`- id: a2a\n  config:\n    teamScope: false\n    cardTtlMs: ${value}\n`)
    writeFileSync(file, `- { id: a2a, config: { cardTtlMs: ${value} } }\n`)
    expect(change()).toMatchObject({ ok: false, code: 'layout', error: expect.stringContaining('对不上') })
    expect(readFileSync(file, 'utf8')).toBe(`- { id: a2a, config: { cardTtlMs: ${value} } }\n`)
  })
  it('a row is not added when the host would read the one before it otherwise from then on', () => {
    // DSH 0.3.0 has a kept text (`|+`) at the very end of a file without the line end that a row after it brings.
    const h = home(), file = join(h, 'cordis.patch.yml'), before = '- id: other\n  config:\n    text: |+\n      one'
    const newer: HomeFiles = { ...fs, takes: (p, yaml) => yaml === before ? { ...fs.takes(p, yaml) as Taken, rows: [{ id: 'other', config: { text: 'one' } }] } : fs.takes(p, yaml) }
    writeFileSync(file, before)
    expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, newer)).toMatchObject({ ok: false, code: 'layout', error: expect.stringContaining('对不上') })
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs)).toMatchObject({ ok: true })
  })
  it('each line keeps its own end, also in a file that has both; a new row takes the one with a return', () => {
    const h = home(), file = join(h, 'cordis.patch.yml'), change = () => writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs)
    writeFileSync(file, '- id: a2a\n  config:\r\n    announce: true\n    teamScope: true\n- id: other\r\n  disabled: true\n')
    expect(change()).toMatchObject({ ok: true })
    expect(readFileSync(file, 'utf8')).toBe('- id: a2a\n  config:\r\n    announce: true\n    teamScope: false\n- id: other\r\n  disabled: true\n')
    writeFileSync(file, '- id: a2a\n  config:\r\n    announce: true\n')
    expect(change()).toMatchObject({ ok: true })
    expect(readFileSync(file, 'utf8')).toBe('- id: a2a\n  config:\r\n    teamScope: false\r\n    announce: true\n')
    writeFileSync(file, '- { id: a2a, config: { announce: true } }\r\n')
    expect(writeHomeA2a(h, { teamScope: false }, defaults, defaults, fs)).toMatchObject({ ok: true })
    expect(readFileSync(file, 'utf8')).toBe('- { id: a2a, config: { announce: true } }\r\n- id: a2a\r\n  config:\r\n    teamScope: false\r\n')
  })
  it.each([
    ['one line of JSON', '[{"id":"other","disabled":true}]\n'], ['an empty list after the mark of a document', '--- []\n'], ['rows further in', '  - id: other\n    disabled: true\n'], ['no list at all', 'other:\n  disabled: true\n'],
  ])('a row cannot be added to %s: it says so and writes nothing', (_form, before) => {
    const h = home(), file = join(h, 'cordis.patch.yml'), beforeWrite = vi.fn(() => true)
    writeFileSync(file, before)
    expect(writeHomeA2a(h, { teamScope: false }, effective(), defaults, fs, { beforeWrite })).toMatchObject({ ok: false, code: 'layout', error: expect.stringContaining(file) })
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(beforeWrite).not.toHaveBeenCalled()
  })
  it.each(['\n', '\r\n'])('replaces a list of peers whole, and leaves other keys, the notes behind it and the line ends (%j) as they are', end => {
    const h = home(), file = join(h, 'cordis.patch.yml'), text = (peers: string[]): string => ['- id: a2a', '  config:', '    wakeJoinedOnBoot: true', ...peers, '', '    # who may hear us', '    announce: true', ''].join(end)
    writeFileSync(file, text(['    peers:', '      - http://a.example:1', '      - http://b.example:2']))
    expect(writeHomeA2a(h, { network: { peers: ['http://c.example:3'] } }, effective(), defaults, fs)).toMatchObject({ ok: true, restartNeeded: false })
    expect(readFileSync(file, 'utf8')).toBe(text(['    peers: ["http://c.example:3"]']))
  })
})
