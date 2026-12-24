import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('the style sheets use no variable that nothing sets: such a colour would silently be another one', () => {
  const css = ['workbench', 'planning'].map(name => readFileSync(`src/${name}.css`, 'utf8')).join('\n')
  const byScript = ['--frame-line', '--frame-bg', '--room'] // set on the element itself
  const known = new Set([...byScript, ...[...css.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1])])
  expect([...css.matchAll(/var\((--[\w-]+)/g)].map(m => m[1]).filter(name => !known.has(name))).toEqual([])
})
