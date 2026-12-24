/**
 * #812: the owner-settings writer must not hide the lower layers' a2a config. DSH patches replace an entry's top-level
 * keys whole, so the home layer's a2a `config` block is the whole effective a2a config once it exists.
 */
import { describe, expect, it } from 'vitest'
import { lowerLayerSeed } from '../../src/owner-settings.ts'
import { Config } from '../../src/config.ts'

const PROFILE = { peers: ['http://peer.example:13080'], originClaimUrl: 'http://self.example:3081', originClaimAudiences: ['http://self.example:3081'], teamScope: true, announce: true }
const defaults = Config({} as never) as unknown as Record<string, unknown>

describe('#812 owner settings keep the lower layers\' a2a config', () => {
  it('leaves out keys equal to the schema default, and the two that teamScope took the place of', () => {
    const lower = lowerLayerSeed(Config({ ...PROFILE, teamScopeRouting: false, teamScopeInfo: false } as never) as unknown as Record<string, unknown>, defaults)
    expect(lower.ok && Object.keys(lower.seed).sort()).toEqual(['announce', 'originClaimAudiences', 'originClaimUrl', 'peers'])
  })

  it('refuses when a lower layer sets a credential: never copied between layers, never silently dropped', () => {
    for (const secret of [{ apiKey: 'k' }, { linkKeys: { 'http://peer.example:13080': 'k' } }]) {
      const lower = lowerLayerSeed(Config({ ...PROFILE, ...secret } as never) as unknown as Record<string, unknown>, defaults)
      expect(lower).toEqual({ ok: false, blocked: Object.keys(secret) })
    }
  })
})
