// @vitest-environment node
/** #838 Slice 1 T3: whether a peer takes a live network change, read only from its card. "Supported" needs the peer's own signed bit. */
import { describe, expect, it } from 'vitest'
import { NET_CAPABILITY_BITS, peerNetCapability, versionCore } from '../../src/peer-net-capability.ts'

const state = (card: Parameters<typeof peerNetCapability>[0]) => {
  const v = peerNetCapability(card)
  return [v.liveNetConfig.state, v.blueprintTargetHost.state, v.liveNetConfig.basis, v.blueprintTargetHost.basis]
}

describe('peerNetCapability', () => {
  it('a signed capability bit is the only thing that makes a peer supported', () => {
    expect(state({ capabilities: { ...NET_CAPABILITY_BITS }, version: '0.8.9' })).toEqual(['supported', 'supported', 'signed-capability', 'signed-capability'])
    expect(state({ capabilities: { liveNetConfig: true } })).toEqual(['supported', 'unknown', 'signed-capability', 'none'])
  })

  it('a bit that is not exactly true counts for nothing', () => {
    for (const value of ['true', 1, 'yes', null, {}, [true]]) {
      expect(state({ capabilities: { liveNetConfig: value, blueprintTargetHost: value }, version: '0.8.9' }), String(value)).toEqual(['unknown', 'unknown', 'none', 'none'])
    }
  })

  it('a version older than the hot-load release is unsupported, as a hint, never as a signed fact', () => {
    for (const version of ['0.8.4', '0.7.0', '0.8.1-preview.27', 'v0.6.38', '0.0.1']) {
      expect(state({ capabilities: { route: true }, version }), version).toEqual(['unsupported', 'unsupported', 'version-hint', 'version-hint'])
    }
    expect(peerNetCapability({ capabilities: {}, version: '0.8.4' }).notes.join(' ')).toMatch(/unsigned, so a hint/)
  })

  it('a newer or unreadable version is never promoted to supported: no bit means unknown', () => {
    for (const version of ['0.8.5', '0.8.5-preview.1', '0.8.8', '1.0.0', '', 'latest', 12, null, undefined, '0.8', '0.8.5.1']) {
      expect(state({ capabilities: { route: true }, version }), String(version)).toEqual(['unknown', 'unknown', 'none', 'none'])
    }
  })

  it('a version that lies "too old" next to a signed bit does not override the bit', () => {
    expect(state({ capabilities: { ...NET_CAPABILITY_BITS }, version: '0.1.0' })).toEqual(['supported', 'supported', 'signed-capability', 'signed-capability'])
  })

  it('no card, or a card with malformed capabilities, is unknown with no note about a version it does not have', () => {
    expect(state(undefined)).toEqual(['unknown', 'unknown', 'none', 'none'])
    expect(peerNetCapability(undefined).notes.join(' ')).toContain('No card is cached')
    expect(state({ capabilities: 'liveNetConfig' })).toEqual(['unknown', 'unknown', 'none', 'none'])
    expect(state({ capabilities: [true] })).toEqual(['unknown', 'unknown', 'none', 'none'])
  })

  it('versionCore reads major.minor.patch only', () => {
    expect(versionCore('0.8.5')).toEqual([0, 8, 5])
    expect(versionCore('v1.2.3-rc.1+build')).toEqual([1, 2, 3])
    expect(versionCore('1.2')).toBeUndefined()
    expect(versionCore('1.2.3.4')).toBeUndefined()
    expect(versionCore(' 0.8.4 ')).toEqual([0, 8, 4])
  })

  it('this host declares both bits, so a newer peer can read them', () => {
    expect(NET_CAPABILITY_BITS).toEqual({ liveNetConfig: true, blueprintTargetHost: true })
  })
})
