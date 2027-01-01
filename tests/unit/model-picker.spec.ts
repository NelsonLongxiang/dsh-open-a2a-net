/** Claude Code's list of models, read off its window and chosen in: what is typed there, and that nothing is typed into anything else. */
import { describe, expect, it } from 'vitest'
import { chooseIn, pickerOf, pickIn } from '../../cli/model.mjs'
import { boxOf, until } from '../../cli/say.mjs'
import { SCREENS } from '../desk.ts'
import { chose, listed, ROWS, type Picks } from '../picker.ts'

const UP = '\x1b[A', DOWN = '\x1b[B', RIGHT = '\x1b[C', LEFT = '\x1b[D', ESCAPE = '\x1b[27u'
/**
 * A window in which the list has just been opened. `lined`: like the Mac's Terminal it puts an Enter behind all that is typed. `late`: it takes each line of keys at once, and shows what
 * came of it only so many looks later, by the number of the line, 0 for the list itself. Ten looks are a second here.
 */
const opened = (lined: boolean, more: Partial<Picks> = {}, { shows = (screen: string) => screen, meanwhile = (_picks: Picks, _press: number): void => {}, looks = async (_picks: Picks) => {}, waits = undefined as typeof until | undefined, late = {} as Readonly<Record<number, number>> } = {}) => {
  const picks: Picks = { rows: ROWS, has: 0, at: more.has ?? 0, ...(more.search ? { seeks: true } : {}), ...more }, typed: string[] = [], says: string[] = []
  const stands = (): string => picks.at === undefined ? SCREENS['claude-code']() : listed(picks)
  let old = { screen: SCREENS['claude-code'](), looks: late[0] ?? 0 }
  const drawn = (): string => old.looks > 0 ? old.screen : stands(), screen = (): string => shows(drawn())
  const type = (keys: string): void => {
    const before = drawn(); typed.push(keys)
    if (picks.at === undefined) picks.wrong = `typed ${JSON.stringify(keys)} behind the list`
    else { const said = chose(picks, lined ? `${keys}\r` : keys); if (said !== undefined) says.push(said) }
    old = { screen: before, looks: late[typed.length] ?? 0 }
  }
  let presses = 0
  const at = {
    lined, look: async () => { await looks(picks); const now = screen(); old.looks--; return pickerOf(now) ?? (boxOf('claude-code', now) === undefined ? undefined : { box: '' }) },
    until: waits ?? (async (is: () => Promise<boolean>, ms: number) => { for (let n = 0; n < Math.max(5, ms / 100); n++) if (await is()) return true; return false }),
    press: async (is: string, keys: string) => { meanwhile(picks, ++presses); return pickIn(pickerOf, { screen, isIts: () => true, type }, { is, keys }) },
  }
  return { picks, typed, says, choose: (model: string, effort?: string) => chooseIn(at, { model, effort }) }
}
/** What came of it: closed again, with nothing typed that the list has no use for. */
const over = ({ picks }: { picks: Picks }): void => { expect(picks.wrong).toBeUndefined(); expect(picks.at).toBeUndefined() }
const many: Picks['rows'] = [...ROWS.slice(0, 5), ...Array.from({ length: 30 }, (_, n) => ({ name: `Made up ${String(n + 1)}`, note: 'From gateway', is: `Made up ${String(n + 1)}` }))]

describe('what a window shows', () => {
  // As Claude Code 2.1.358 drew them, sixty and forty letters wide.
  const NARROW = `❯ say the word one

● one

▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
  Select model
  Your pick is the default for new sessions. For other
  models, use --model.

    1. Default (recommended) ✔  Use the default model
                                (currently Opus 5.6)
    2. Opus                     Opus 5.6
  ❯ 3. Fable                    Fable 5.2
    4. Sonnet                   Sonnet 5.6
    5. Haiku                    Haiku 5.5

  For your toughest challenges · $8/$40 per Mtok

  ◐ Medium effort (default) ←/→ to adjust

  s to use this session only · enter to save · esc to
  cancel
`
  const NARROWER = `▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
  Select model
  Your pick is the default for new
  sessions. For other models, use
  --model.

  ❯ 1. Default        ✔  Use the
       (recommended)     default model
                         (currently
                         Opus 5.6)
    2. Opus              Opus 5.6
    ↓ 3 more

  ◉ xHigh effort ←/→ to
  adjust

  s to use this session only · enter
  to save · esc to cancel
`
  const ASKS = `▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
  Switch model?
  Your next response will be slower
  and use more tokens

  This conversation is cached for the
  current model. Switching to Fable
  5.2 means the full history gets
  re-read.

    1. Yes, switch to Fable 5.2
  ❯ 2. No, go back

  enter to confirm · esc to cancel
`
  it('is the list, in a narrow window too', () => {
    const row = (n: number, name: string, note: string, more = {}): object => ({ n, name, note, ...more })
    expect(pickerOf(NARROW)).toEqual({
      above: 0, below: 0, search: false, once: true, level: 'medium', byDefault: true,
      rows: [row(1, 'Default (recommended)', 'Use the default model (currently Opus 5.6)', { has: true }), row(2, 'Opus', 'Opus 5.6'), row(3, 'Fable', 'Fable 5.2', { on: true }), row(4, 'Sonnet', 'Sonnet 5.6'), row(5, 'Haiku', 'Haiku 5.5')],
    })
    expect(pickerOf(NARROWER)).toEqual({ above: 0, below: 3, search: false, once: true, level: 'xhigh', rows: [row(1, 'Default (recommended)', 'Use the default model (currently Opus 5.6)', { has: true, on: true }), row(2, 'Opus', 'Opus 5.6')] })
  })
  it('is what it asks, with the model that is named there', () => { expect(pickerOf(ASKS)).toEqual({ asks: 'Switch model?', to: 'Fable 5.2', on: 2 }) })
  it.each([
    ['its input box', SCREENS['claude-code']()],
    ['its input box below a list that was closed', `${listed({ rows: ROWS, has: 0 })}${SCREENS['claude-code']('half a line')}`],
    ['a command that waits for leave', 'Bash command\n\n  touch a\n\n  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n\n  Esc to cancel · Tab to amend\n'],
    ['a question of the session itself', ' ☐ Colour\n\n  Which colour?\n\n  ❯ 1. Red\n    2. Blue\n\n  Enter to select · ↑/↓ to navigate · Esc to cancel\n'],
    ['another question that ends alike', '  Delete it?\n\n  ❯ 1. Yes, delete it\n    2. No, keep it\n\n  enter to confirm · esc to cancel\n'],
    ['its list, with no row pointed at', listed({ rows: ROWS, has: 0 }).replace('❯ 1.', '  1.')],
    ['nothing', ''],
  ])('is not taken for either: %s', (_what, screen) => { expect(pickerOf(screen)).toBeUndefined() })
  it('is read and typed into by the text of these functions alone, as in the program that drives the Mac\'s Terminal', () => {
    const typed: string[] = [], window = { screen: () => NARROW, isIts: () => true, type: (keys: string) => { typed.push(keys) } }
    const press = new Function('window', 'asked', `return (${String(pickIn)})(${String(pickerOf)}, window, asked)`) as (window: object, asked: object) => string
    expect(press(window, { is: JSON.stringify(pickerOf(NARROW)), keys: 's' })).toBe('typed')
    expect(press(window, { is: JSON.stringify(pickerOf(ASKS)), keys: 's' })).toBe('moved')
    expect(press({ ...window, isIts: () => false }, { is: JSON.stringify(pickerOf(NARROW)), keys: 's' })).toBe('closed')
    expect(typed).toEqual(['s'])
  })
})

describe.each([['key by key', false], ['in one line with an Enter behind it', true]])('chosen %s', (_how, lined) => {
  /** What the list says when it is left with nothing changed: where an Enter comes behind Escape too, the one in use is chosen once more, for this session. */
  const LEFT_AS_IT_WAS = lined ? 'Set model to `Opus 5.6 (default)` for this session only' : 'Kept model as `Opus 5.6 (default)`'
  it('takes another model, for this session only', async () => {
    const its = opened(lined), { was, chosen, rows, no } = await its.choose('fable')
    expect(its.says).toEqual(['Set model to `Fable 5.2` for this session only'])
    expect([no, was?.name, was?.level, chosen?.name, rows?.map(({ name }) => name)]).toEqual([undefined, 'Default (recommended)', 'medium', 'Fable', ROWS.map(({ name }) => name)])
    expect(its.picks).toMatchObject({ has: 2 }); over(its)
  })
  it('takes another model and level at once, up or down', async () => {
    const its = opened(lined, { has: 5, level: 'low' })
    expect(await its.choose('sonnet', 'max')).toMatchObject({ was: { name: 'team/planner-one', level: 'low' }, chosen: { name: 'Sonnet', level: 'max' } })
    expect(its.says).toEqual(['Set model to `Sonnet 5.6` for this session only with `max` effort'])
    over(its)
  })
  it('takes another level alone, and the model stays', async () => {
    const its = opened(lined, { has: 0, level: 'max' })
    expect(await its.choose('default', 'low')).toMatchObject({ chosen: { name: 'Default (recommended)', level: 'low' } })
    expect(its.says).toEqual(['Set model to `Opus 5.6 (default)` for this session only with `low` effort'])
    over(its)
  })
  it.each([['default', undefined], ['default', 'medium'], ['claude-opus-5-6', 'medium']])('changes nothing where it has %s with %s', async (model, effort) => {
    const its = opened(lined)
    expect(await its.choose(model, effort)).toMatchObject({ same: true, chosen: { name: 'Default (recommended)', level: 'medium' } })
    expect([its.typed.join(''), its.says]).toEqual([lined ? 's' : ESCAPE, [LEFT_AS_IT_WAS]])
    over(its)
  })
  it('finds a model by the name its log has: the row in use, else another than the default', async () => {
    const its = opened(lined), others = opened(lined, { has: 3 })
    expect(await its.choose('claude-opus-5-6', 'high')).toMatchObject({ chosen: { name: 'Default (recommended)', level: 'high' } })
    expect(await others.choose('claude-opus-5-6', 'high')).toMatchObject({ chosen: { name: 'Opus', level: 'high' } })
    over(its); over(others)
  })
  it('leaves a level that somebody has chosen, and tells it; one that comes with the model only when it was seen', async () => {
    const its = opened(lined, { level: 'high' }), others = opened(lined)
    expect((await its.choose('opus')).chosen).toMatchObject({ name: 'Opus', level: 'high' })
    expect((await others.choose('team/planner-one')).chosen?.level).toBe(lined ? undefined : 'high')
    over(its); over(others)
  })
  it('answers with Yes what the page has said before the click: that the whole talk is read anew', async () => {
    const its = opened(lined, { asks: 'Switch model?' })
    expect(await its.choose('fable', 'high')).toMatchObject({ chosen: { name: 'Fable', level: 'high' } })
    expect(its.says).toEqual(['Set model to `Fable 5.2` for this session only with `high` effort'])
    over(its)
  })
  it.each([
    ['names another model there', { asks: 'Switch model?', rows: ROWS.map(row => row.name === 'Fable' ? { ...row, is: 'Fable 5.3' } : row) }],
    ['asks something else', { asks: 'Change effort level?' }],
  ])('goes back where Claude Code %s', async (_what, more) => {
    const its = opened(lined, more)
    expect(await its.choose('fable', 'high')).toMatchObject({ no: 'dialog' })
    expect([its.says, its.picks.has, its.picks.level]).toEqual([[LEFT_AS_IT_WAS], 0, undefined])
    over(its)
  })
  it('says so when the list has no such model, or that has no such level', async () => {
    const its = opened(lined), older = opened(lined, { rows: [...ROWS, { name: 'Opus 4.6', note: 'From gateway', is: 'Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] }, { name: 'Haiku 4.5', note: 'From gateway', is: 'Haiku 4.5', efforts: [] }, { name: 'Haiku 5', note: 'From gateway', is: 'Haiku 5', efforts: ['low', 'medium', 'high'] }] })
    const none = await its.choose('claude-opus-4-1')
    expect([none.no, none.rows?.length]).toEqual(['unavailable', ROWS.length])
    expect(await older.choose('Opus 4.6', 'xhigh')).toMatchObject({ no: 'unavailable' })
    Object.assign(older.picks, { at: 0 })
    expect(await older.choose('Haiku 4.5', 'low')).toMatchObject({ no: 'unavailable' })
    // Where it has no levels none is looked for.
    expect(older.typed.at(-2)).not.toMatch(/\x1b\[[CD]/)
    Object.assign(older.picks, { at: 0 })
    expect(await older.choose('Haiku 5', 'max')).toMatchObject({ no: 'unavailable' })
    expect([its.picks.has, older.picks.has, its.says.length, older.says.length]).toEqual([0, 0, 1, 3])
    over(its); over(older)
  })
  it('leaves the line to search in first', async () => {
    const its = opened(lined, { rows: many, search: true, fits: 10, has: 2 }), none = opened(lined, { rows: many, search: true, fits: 10 })
    expect(await its.choose('haiku', 'high')).toMatchObject({ was: { name: 'Fable' }, chosen: { name: 'Haiku', level: 'high' } })
    expect(its.says).toEqual(['Set model to `Haiku 5.5` for this session only with `high` effort'])
    expect(await none.choose('none-such')).toMatchObject({ no: 'unavailable' })
    over(its); over(none)
  })
  it('types nothing at all while something else stands over the list', async () => {
    const its = opened(lined, {}, { shows: () => 'Bash command\n\n  touch a\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel · Tab to amend' })
    expect(await its.choose('fable')).toEqual({ no: 'view' })
    expect(its.typed).toEqual([])
  })
  it('chooses nothing where the key for this session alone is not named', async () => {
    const its = opened(lined, {}, { shows: screen => screen.replace(' s to use this session only ·', '') })
    expect(await its.choose('fable')).toMatchObject({ no: 'view' })
    expect([its.says, its.picks.has, its.picks.wrong]).toEqual([lined ? [] : [LEFT_AS_IT_WAS], 0, undefined])
    // Nothing leaves it safely in one line: it stays open for its user to close.
    expect(its.picks.at).toBe(lined ? 0 : undefined)
  })
  it('takes the list only as it stands, not as it is just being drawn', async () => {
    let looks = 0
    const its = opened(lined, {}, { shows: screen => ++looks === 1 ? screen.split('\n').filter(line => !/^ +[3-6]\. /.test(line)).join('\n') : screen })
    expect(await its.choose('fable')).toMatchObject({ chosen: { name: 'Fable' } })
    expect(its.says).toEqual(['Set model to `Fable 5.2` for this session only'])
    over(its)
  })
  it('goes on looking where one look took longer than a key may take', async () => {
    let slow = false
    const looks = async (): Promise<void> => { if (slow) { slow = false; await new Promise(go => { setTimeout(go, 2_100) }) } }
    const its = opened(lined, {}, { waits: until, looks, meanwhile: (_, press) => { slow = press === 2 } })
    expect(await its.choose('fable', 'high')).toMatchObject({ chosen: { name: 'Fable', level: 'high' } })
    expect(its.says).toEqual(['Set model to `Fable 5.2` for this session only with `high` effort']); over(its)
  })
  it('begins anew from what stands there once that has become another, and tells what was in use at first', async () => {
    const its = opened(lined, { has: 5 }, { meanwhile: (picks, press) => { if (press === 1) Object.assign(picks, { at: 1, has: 6, rows: [ROWS[0], { name: 'Made up', note: 'From gateway', is: 'Made up' }, ...ROWS.slice(1)] }) } })
    expect(await its.choose('sonnet', 'max')).toMatchObject({ was: { name: 'team/planner-one', level: 'high' }, chosen: { name: 'Sonnet', level: 'max' }, rows: { length: 7 } })
    expect(its.says).toEqual(['Set model to `Sonnet 5.6` for this session only with `max` effort'])
    over(its)
  })
  it('stays open where in one line there is no known way back to the level it had', async () => {
    const its = opened(lined, { has: 5, rows: [...ROWS.slice(0, 5), { name: 'Opus 4.6', note: 'From gateway', is: 'Opus 4.6' }], level: 'xhigh' }, { meanwhile: (picks, press) => { if (press <= 3) picks.turned = press % 2 ? 'max' : 'low' } })
    expect(await its.choose('fable')).toMatchObject({ no: 'view' })
    expect([its.picks.has, its.picks.level, its.picks.at, its.picks.wrong]).toEqual([5, 'xhigh', lined ? 5 : undefined, undefined])
  })
  it('chooses nothing where it becomes another again and again', async () => {
    const its = opened(lined, {}, { meanwhile: (picks, press) => { if (press <= 3) Object.assign(picks, { at: picks.at! + 1, turned: 'max' }) } })
    expect(await its.choose('fable')).toMatchObject({ no: 'view' })
    // Somebody has gone to another row and level there: it is left with those it had.
    expect([its.says, its.picks.has, its.picks.level ?? 'medium']).toEqual([[lined ? `${LEFT_AS_IT_WAS} with \`medium\` effort` : LEFT_AS_IT_WAS], 0, 'medium'])
    over(its)
  })
  // At work with a long talk it may stand still for seconds: what was typed has arrived all the same.
  it.each([
    ['has that model already', {}, 'default', [], { same: true }],
    ['has no such model', {}, 'none-such', [], { no: 'unavailable' }],
    ['asks about another one', { asks: 'Switch model?', rows: ROWS.map(row => row.name === 'Fable' ? { ...row, is: 'Fable 5.3' } : row) }, 'fable', lined ? [`${DOWN.repeat(2)}s`, DOWN] : [DOWN.repeat(2), 's', `${DOWN}\r`], { no: 'dialog' }],
  ])('types what leaves it once, however late that is drawn: it %s', async (_what, more, model, before, told) => {
    const its = opened(lined, more, { late: { [Math.max(1, before.length)]: 30, [before.length + 1]: 30 } })
    expect(await its.choose(model)).toMatchObject(told)
    expect([its.typed, its.says, its.picks.has]).toEqual([[...before, lined ? 's' : ESCAPE], [LEFT_AS_IT_WAS], 0]); over(its)
  })
  it.each([30, 70, Infinity])('types what chooses, and what answers, once, also where the window shows nothing of it for %s looks', async looks => {
    const keys = lined ? [`${DOWN.repeat(2)}${LEFT.repeat(5)}${RIGHT.repeat(2)}s`] : [DOWN.repeat(2), RIGHT, 's'], yes = lined ? '' : '\r'
    const its = opened(lined, {}, { late: { [keys.length]: looks } }), asked = opened(lined, { asks: 'Switch model?' }, { late: { [keys.length]: 70, [keys.length + 1]: looks } })
    for (const one of [its, asked]) { expect(await one.choose('fable', 'high')).toMatchObject({ chosen: { name: 'Fable', level: 'high' } }); expect(one.says).toEqual(['Set model to `Fable 5.2` for this session only with `high` effort']); over(one) }
    expect([its.typed, asked.typed]).toEqual([keys, [...keys, yes]])
  })
  it('waits for a list that is long in coming, and types nothing where none comes', async () => {
    const its = opened(lined, {}, { late: { 0: 70 } }), none = opened(lined, {}, { late: { 0: Infinity } })
    expect(await its.choose('fable')).toMatchObject({ chosen: { name: 'Fable' } }); over(its)
    expect([await none.choose('fable'), none.typed]).toEqual([{ no: 'view' }, []])
  })
  it('types what leaves it, or answers it, also where the window was just being drawn at that moment', async () => {
    const half = (more: Partial<Picks>, is: (picks: Picks) => boolean) => { let now = false; return opened(lined, more, { meanwhile: picks => { now = is(picks) }, shows: screen => { if (!now) return screen; now = false; return screen.split('\n').slice(0, -4).join('\n') } }) }
    let first = true; const its = half({}, () => first && !(first = false)); expect(await its.choose('default')).toMatchObject({ same: true }); expect(its.typed).toEqual([lined ? 's' : ESCAPE]); over(its)
    let twice = 0; const asked = half({ asks: 'Switch model?' }, picks => picks.on !== undefined && ++twice <= 2); expect(await asked.choose('fable')).toMatchObject({ chosen: { name: 'Fable' } }); expect(asked.picks.has).toBe(2); over(asked)
    // Not for ever: then it is answered with No.
    let often = 0; const given = half({ asks: 'Switch model?' }, picks => picks.on !== undefined && ++often <= 3); expect(await given.choose('fable')).toMatchObject({ no: 'dialog' }); expect(given.says).toEqual([LEFT_AS_IT_WAS]); over(given)
  })
  it('has it for chosen where somebody says Yes there themselves', async () => {
    const its = opened(lined, { asks: 'Switch model?' }, { meanwhile: picks => { if (picks.on === 0) Object.assign(picks, { on: undefined, at: undefined, has: 2 }) } })
    expect(await its.choose('fable')).toMatchObject({ chosen: { name: 'Fable' } })
    expect(its.typed).toEqual(lined ? [`${DOWN.repeat(2)}s`] : [DOWN.repeat(2), 's']); over(its)
  })
  it.each([
    ['goes to No', (picks: Picks) => { picks.on = 1 }],
    ['has answered No', (picks: Picks) => { Object.assign(picks, { on: undefined, at: picks.has }) }],
  ])('chooses nothing where somebody %s in what it asks', async (_what, does) => {
    const its = opened(lined, { asks: 'Switch model?' }, { meanwhile: picks => { if (picks.on === 0) does(picks) } })
    expect(await its.choose('fable')).toMatchObject({ no: 'dialog' })
    expect([its.says, its.picks.has]).toEqual([[LEFT_AS_IT_WAS], 0])
    over(its)
  })
})

it('stays open where in one line the one in use is out of sight', async () => {
  const its = opened(true, { rows: many, search: true, fits: 10, has: 2 }, { meanwhile: picks => { Object.assign(picks, { at: 21, seeks: false }) } })
  expect(await its.choose('haiku')).toEqual({ no: 'unavailable' })
  expect([its.typed, its.picks.at]).toEqual([[], 21])
})
it('goes down a list that has not room for all, and round; in one line it takes only what is in sight', async () => {
  for (const [name, has] of [['Made up 30', 0], ['Made up 2', 30], ['fable', 34]] as const) {
    const its = opened(false, { rows: many, search: true, fits: 10, has }), { chosen, rows } = await its.choose(name, 'high')
    expect([chosen?.name.toLowerCase(), its.picks.level, its.picks.rows[its.picks.has]!.name.toLowerCase()]).toEqual([name.toLowerCase(), 'high', name.toLowerCase()])
    if (name === 'fable') expect(rows?.length).toBeUndefined()
    over(its)
  }
  // Where it has become another on the way, the rows that were seen before count no more.
  const anew = opened(false, { rows: many, search: true, fits: 10 }, { meanwhile: (picks, press) => { if (press === 4) Object.assign(picks, { at: 0, has: 1, rows: [{ name: 'Made up', note: 'From gateway', is: 'Made up' }, ...many] }) } })
  expect((await anew.choose('Made up 15')).chosen).toMatchObject({ n: 21, name: 'Made up 15' })
  expect(anew.says).toEqual(['Set model to `Made up 15` for this session only'])
  over(anew)
  const its = opened(true, { rows: many, search: true, fits: 10 }), seen = await its.choose('Made up 30')
  expect(seen).toEqual({ no: 'unavailable' })
  over(its)
})
it('takes no other model than the one asked for, whatever somebody does there while it goes through the levels', async () => {
  const taken = [{ chosen: { name: 'Fable', level: 'max' } }, ['Set model to `Fable 5.2` for this session only with `max` effort']] as const
  // Goes to another row, with the level at hand or its own; closes it; or the list has become another by the time it gets there.
  for (const [behind, does, told, says] of [
    [RIGHT, { at: 3 }, ...taken], [RIGHT, { at: 3, turned: undefined }, ...taken], [RIGHT, { at: undefined }, { no: 'view' }, []],
    [DOWN.repeat(2), { rows: [ROWS[0], { name: 'Made up', note: 'From gateway', is: 'Made up' }, ...ROWS.slice(1)] }, ...taken],
  ] as const) {
    let done = false
    const its = opened(false, {}, { looks: async picks => { if (!done && its.typed.at(-1) === behind) { done = true; Object.assign(picks, does) } } })
    expect(await its.choose('fable', 'max')).toMatchObject(told); expect(its.says).toEqual(says); over(its)
  }
})
it('types an own line for each step, and looks between them', async () => {
  const its = opened(false, { asks: 'Switch model?' })
  await its.choose('sonnet', 'xhigh')
  expect(its.typed).toEqual([DOWN.repeat(3), RIGHT, RIGHT, 's', '\r'])
  const back = opened(false, { has: 3, level: 'max' })
  await back.choose('default', 'high')
  expect(back.typed).toEqual([UP.repeat(3), LEFT, LEFT, 's'])
  const once = opened(true, { asks: 'Switch model?' })
  await once.choose('sonnet', 'xhigh')
  expect(once.typed).toEqual([`${DOWN.repeat(3)}${LEFT.repeat(5)}${RIGHT.repeat(3)}s`, ''])
})
