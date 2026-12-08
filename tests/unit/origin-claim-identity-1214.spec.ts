/**
 * #1214: the sender names the real cause. The receiver verifies our envelope with the key of the card
 * it fetches at callerUrl; a foreign node answering there makes every push bad-sig, and the team
 * rule cannot see it. The message must carry the address and the other node session so an operator
 * can act, and must not blame the team.
 */
import { describe, expect, it } from 'vitest'
import { originClaimForeignCard } from '../../src/origin-claim.ts'

describe('#1214 origin claim: the foreign-card refusal names what is actually wrong', () => {
  it('carries the callerUrl and the other node session', () => {
    const why = originClaimForeignCard('http://192.168.3.156:13080', 'dsh-host-229da03c')
    expect(why).toContain('http://192.168.3.156:13080')
    expect(why).toContain('dsh-host-229da03c')
  })

  it('names the rule that fails (bad-sig), not the team', () => {
    const why = originClaimForeignCard('http://x', 's')
    expect(why).toMatch(/bad-sig/)
    expect(why).not.toMatch(/card\.team/)
  })

  it('is specific to #1214 for traceability', () => {
    expect(originClaimForeignCard('http://x', 's')).toMatch(/#1214/)
  })
})
