// @vitest-environment node
/** Claude Code's models: the name each has in its picker, in its log and in what it says of a change, and the thinking levels it has. */
import { describe, expect, it } from 'vitest'
import { choiceSaid, defaultEffortOf, EFFORTS, effortsOf, modelOf, nameOf } from '../../src/claude-models.ts'

describe('a model of Claude Code', () => {
  it('has one name in its picker and another in its log, and either is found from the other; one of somebody\'s own is called the same everywhere', () => {
    for (const [name, model] of [['Opus 5.6', 'claude-opus-5-6'], ['Fable 5.2', 'claude-fable-5-2'], ['Sonnet 5', 'claude-sonnet-5'], ['Haiku 5.5', 'claude-haiku-5-5']] as const) { expect(modelOf(name)).toBe(model); expect(modelOf(`${name} (default)`)).toBe(model); expect(nameOf(model)).toBe(name) }
    expect(nameOf('claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
    for (const own of ['team/planner-one', 'Opus', 'opus', 'Opus 5.6 of the team', 'claude-opus', 'claude-opus-next', 'my-claude-opus-5-6']) { expect(modelOf(own)).toBe(own); expect(nameOf(own)).toBe(own) }
    expect(modelOf('team/planner-one (default)')).toBe('team/planner-one')
  })

  it('has the levels of its version, and begins with one of them; all of them where the name does not tell the version, for its picker offers them too', () => {
    const all = EFFORTS.map(({ id }) => id), without = all.filter(id => id !== 'xhigh')
    for (const [model, levels, first] of [['claude-opus-5-6', all, 'medium'], ['Opus 5.6 (default)', all, 'medium'], ['claude-opus-4-8', all, 'high'], ['claude-opus-4-7', all, 'xhigh'], ['claude-opus-4-6', without, 'high'], ['claude-opus-4-5-20251101', [], undefined],
      ['claude-fable-5-2', all, 'medium'], ['Fable 5', all, 'high'], ['claude-sonnet-5-6', all, 'medium'], ['claude-sonnet-5', all, 'high'], ['claude-sonnet-4-6', without, 'high'], ['claude-sonnet-4-5', [], undefined], ['claude-haiku-5-5', all, 'medium'], ['claude-haiku-4-5', [], undefined],
      ['opus', all, 'medium'], ['fable', all, 'medium'], ['sonnet', all, 'medium'], ['haiku', all, 'medium'], ['team/planner-one', all, 'high'], ['claude-opus-next', all, 'high']] as const) { expect(effortsOf(model).map(({ id }) => id), model).toEqual(levels); expect(defaultEffortOf(model), model).toBe(first) }
  })

  it('and its level are read from what the program says of a change, in its window or in its log', () => {
    for (const [said, choice] of [['Set model to Fable 5.2 for this session only', { name: 'Fable 5.2' }], ['Set model to `Opus 5.6 (default)` for this session only with `high` effort', { name: 'Opus 5.6 (default)', effort: 'high' }], ['Set model to Sonnet 5.6 and saved as your default for new sessions', { name: 'Sonnet 5.6' }],
      ['Set model to `team/planner-one` for this session only with `xhigh` effort', { name: 'team/planner-one', effort: 'xhigh' }], ['  Set model to `Opus 5` ', { name: 'Opus 5' }], ['Set effort level to max (this session only): Maximum capability with deepest reasoning.', { effort: 'max' }], ['Set effort level to xHigh', { effort: 'xhigh' }], ['Effort level set to auto', { effort: 'auto' }],
      ['Kept model as Opus 5.6 (default)', undefined], ['Set model to ', undefined], ['I set model to Opus 5.6', undefined], ['Could not set effort level to max', undefined], ['', undefined]] as const) expect(choiceSaid(said), said).toStrictEqual(choice)
  })
})
