import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canvasOwners, canvasMemberships, canvasFailure } from '../../src/canvas-discovery.ts'
import { encodePublicKey } from '../../src/card.ts'
import { qualifiedCanvasId } from '../../src/canvas-id.ts'
import type { A2aPeerCard } from '../../src/types.ts'
const card = (key: string): A2aPeerCard => ({ publicKey: key, session: 'host-'+key, team: 'dsh', expiresAt: Date.now()+60000, canvasOrg: [{ team: 'dsh/canvas/shared', name: 'shared', members: ['dsh/aaaaaaaa','dsh/bbbbbbbb'] }] } as A2aPeerCard)
describe('#271 read-only canvas ownership', () => {
  it('keeps distinct same-name owners, collapses same-key/session aliases and shows only actual identity memberships', () => {
    const rows = canvasOwners([{ team:'dsh/canvas/local',name:'local',members:['local-id'] }], 'http://home', [{url:'http://b',card:card('b')},{url:'http://b-alias',card:card('b')},{url:'http://c',card:card('c')}])
    expect(rows).toHaveLength(3)
    const memberships = canvasMemberships(rows, 'dsh/aaaaaaaa','local-id', ref => ref==='dsh/aaaaaaaa'?'local-id':undefined)
    expect(memberships).toHaveLength(3)
    expect(memberships.every(row=>!('members' in row))).toBe(true)
    expect(canvasMemberships(rows,'dsh/aaaaaaaa','local-id',()=>undefined).map(row=>row.owner)).toEqual(['http://home'])
    const message = canvasFailure('dsh/canvas/shared',rows,'refused')
    expect(message).toContain('canvas-multiple-owners');expect(message).toContain('http://b');expect(message).toContain('http://c')
    expect(canvasFailure('dsh/canvas/missing',rows,'refused')).toContain('canvas-not-found')
    expect(canvasFailure('dsh/canvas/local',rows,'refused')).toContain('canvas-owner: http://home')
    expect(canvasFailure('dsh/aaaaaaaa',rows,'refused')).toBe('refused')
  })
  it('does not mistake publisher sessions, expired cards or foreign canvas namespaces for this identity', () => {
    const own=card('b');own.sessionTeams=[{team:'dsh/aaaaaaaa',name:'peer own session',description:''}]
    const expired={...card('expired'),expiresAt:1}
    const foreign={...card('foreign'),team:'other'}
    const rows=canvasOwners([], 'http://home',[{url:'http://b',card:own},{url:'http://expired',card:expired},{url:'http://foreign',card:foreign}])
    expect(rows).toHaveLength(1);expect(rows[0]!.memberCount).toBe(2)
    expect(canvasMemberships(rows,'dsh/aaaaaaaa','local-id',()=> 'local-id')).toEqual([])
  })
  it('#282 S2 surfaces owner-qualified @fp8 ids on owners, memberships, multi-owner refusals, and qualified failure diagnostics', () => {
    const homeKey = encodePublicKey(generateKeyPairSync('ed25519').publicKey)
    const keyB = encodePublicKey(generateKeyPairSync('ed25519').publicKey)
    const keyC = encodePublicKey(generateKeyPairSync('ed25519').publicKey)
    const idLocal = qualifiedCanvasId('dsh/canvas/local', homeKey)
    const idB = qualifiedCanvasId('dsh/canvas/shared', keyB)
    const idC = qualifiedCanvasId('dsh/canvas/shared', keyC)
    expect(idB).not.toBe(idC)
    const rows = canvasOwners(
      [{ team: 'dsh/canvas/local', name: 'local', members: ['local-id'] }],
      'http://home',
      [{ url: 'http://b', card: card(keyB) }, { url: 'http://c', card: card(keyC) }],
      homeKey,
    )
    expect(rows.map(r => r.id)).toEqual([idLocal, idB, idC])
    const memberships = canvasMemberships(rows, 'dsh/aaaaaaaa', 'local-id', ref => ref === 'dsh/aaaaaaaa' ? 'local-id' : undefined)
    expect(memberships.map(r => r.id)).toEqual([idLocal, idB, idC])
    // Bare multi-owner failure lists copyable @fp8 candidate ids.
    const multi = canvasFailure('dsh/canvas/shared', rows, 'refused')
    expect(multi).toContain('canvas-multiple-owners')
    expect(multi).toContain(`http://b (${idB}, members=2)`)
    expect(multi).toContain(`http://c (${idC}, members=2)`)
    expect(multi).toContain('@<fp8>')
    // Already owner-qualified target matches its single owner instead of misreporting canvas-not-found.
    const singleB = canvasFailure(idB, rows, 'refused')
    expect(singleB).toContain(`canvas-owner: http://b (${idB}, members=2)`)
    expect(singleB).not.toContain('canvas-not-found')
    expect(singleB).not.toContain('canvas-multiple-owners')
    expect(singleB).not.toContain('http://c')
    // Local owner-qualified target also resolves cleanly.
    const singleLocal = canvasFailure(idLocal, rows, 'refused')
    expect(singleLocal).toContain(`canvas-owner: http://home (${idLocal}, members=1)`)
    // Unknown owner fingerprint stays fail-closed as canvas-not-found without leaking another owner.
    const unknownFp = canvasFailure('dsh/canvas/shared@00000000', rows, 'refused')
    expect(unknownFp).toContain('canvas-not-found')
    expect(unknownFp).not.toContain('canvas-owner:')
    expect(unknownFp).not.toContain('http://b')
    expect(unknownFp).not.toContain('http://c')
    // Non-canvas shape with @fp8 stays untouched.
    expect(canvasFailure('dsh/aaaaaaaa@12345678', rows, 'refused')).toBe('refused')
  })
})
