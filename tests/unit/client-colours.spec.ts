/**
 * The side panel and the team view stand on the host's page, which has a light and a dark theme. A colour name the host
 * does not define leaves one fixed colour for both, and in one of them nothing can be read.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const namesIn = (folder: URL): Set<string> => new Set(readdirSync(folder).filter(file => file.endsWith('.css'))
  .flatMap(file => [...readFileSync(new URL(file, folder), 'utf8').matchAll(/var\((--[\w-]+)/g)].map(match => match[1]!)))

it('the client half names only colours that the host itself uses', () => {
  const host = namesIn(pathToFileURL(`${dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-primitives'))}/`))
  const ours = namesIn(new URL('../../src/client/', import.meta.url))
  expect(ours.size).toBeGreaterThan(0)
  expect([...ours].filter(name => !host.has(name))).toEqual([])
})
