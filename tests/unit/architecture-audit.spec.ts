/** The architecture diagram still says where things are: the code it names is there, and every arrow has both its ends. */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const { JSDOM } = createRequire(resolve('nexus-stage/package.json'))('jsdom') as { JSDOM: new (text: string, options: { contentType: string }) => { window: { document: Document } } }
const read = (file: string): string => existsSync(resolve(file)) ? readFileSync(resolve(file), 'utf8') : ''
const diagram = read('docs/arch/a2a-architecture.drawio')

/** What is wrong, box by box. Boxes name code as `file#name`: a function, class, variable or route of that file. */
function wrong(xml: string, source = read): string[] {
  const found: string[] = []
  for (const page of new JSDOM(xml, { contentType: 'text/xml' }).window.document.querySelectorAll('diagram')) {
    const cells = [...page.querySelectorAll('mxCell')], ids = new Set(cells.map(cell => cell.id))
    if (ids.size !== cells.length) found.push(`${page.id}: two boxes share an id`)
    for (const cell of cells) {
      const text = cell.getAttribute('value') ?? '', at = `${page.id}/${cell.id}`
      for (const [ref, file, name] of text.matchAll(/([\w./-]+\.ts)#([\w$./-]+)/g)) {
        if (!new RegExp(`(?<![\\w-])${name!.replace(/[.$]/g, '\\$&')}(?![\\w-])`).test(source(file!))) found.push(`${at}: ${ref} is gone`)
      }
      if (/\.ts:\d/.test(text)) found.push(`${at}: names a line, which moves with every change`)
      if (cell.getAttribute('edge') === '1') for (const end of ['source', 'target']) { const id = cell.getAttribute(end); if (id === null || !ids.has(id)) found.push(`${at}: its ${end} ${String(id)} is gone`) }
    }
  }
  return found
}

describe('the architecture diagram', () => {
  it('names code that is there, and every arrow has both its ends', () => {
    expect(wrong(diagram)).toEqual([])
    expect(diagram.match(/\.ts#/g)!.length).toBeGreaterThan(50)
  })

  it('says which box names code that is gone, a line, or an end that is not there', () => {
    const ref = 'src/origin-claim.ts#verifyOriginClaim'
    expect(wrong(diagram, file => file === 'src/origin-claim.ts' ? 'export function verifyOriginClaims() {}' : read(file))).toEqual([`p1-arch/b2: ${ref} is gone`])
    expect(wrong(diagram.replace(ref, 'src/origin-claim.ts:227'))).toEqual(['p1-arch/b2: names a line, which moves with every change'])
    expect(wrong(diagram.replace('target="e1"', 'target="nowhere"'))).toEqual(['p1-arch/e-c5-e1: its target nowhere is gone'])
    expect(wrong(diagram.replace(' target="e1"', ''))).toEqual(['p1-arch/e-c5-e1: its target null is gone'])
  })
})
