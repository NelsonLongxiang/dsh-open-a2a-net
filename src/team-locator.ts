/**
 * #57 read-only probe: on which host is the target team?
 *
 * A direct delivery that cannot be forwarded has so far said "no linked peer lists <team>" and nothing more. This answers the
 * one question behind it from cards this host already holds, and turns the answer into a next hop. It makes no request, sends
 * nothing, and decides nothing: the forward path still dials only what it dialled before.
 *
 * Trust: a card's team claims (`sessionTeams`, `canvasOrg`) are the publisher's own, and only operator-linked hosts may bind a
 * team name (gh#8: a squatter two gossip hops away captured routes by naming itself after the target). So a hit on a LINKED
 * host is a candidate the forwarder already considered; a hit on a host that is NOT linked is only a lead, worded as an
 * unverified claim, and the next hop for it is the operator's act of linking, never an automatic dial.
 * @module @nelsonlongxiang/dsh-open-a2a-net/team-locator
 */
import { canvasOwnerFingerprint, splitCanvasOwner } from './canvas-id.ts'
import { splitQualifiedMember } from './canvas-member.ts'
import { advertisedCanvasTeams, sessionCandidateMatches } from './peer-directory.ts'
import type { A2aPeerCard } from './types.ts'

export type TeamSeenAs = 'host-team' | 'session' | 'canvas'
export interface TeamHost { readonly url: string; readonly session: string; readonly seenAs: TeamSeenAs; readonly linked: boolean }
export interface TeamLocation {
  /** `linked`: a host the operator linked lists it. `unlinked-claim`: only hosts this host is not linked to claim it. `unknown`: no held card lists it. */
  readonly state: 'linked' | 'unlinked-claim' | 'unknown'
  readonly hosts: readonly TeamHost[]
  /** One sentence for the sender: what to do next. Never a command that sends anything. */
  readonly next: string
}

export const LOCATE_HOSTS_MAX = 5
const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120)
/** A URL's user info never reaches an error text. */
const bare = (url: string): string => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/i, '$1')

/**
 * Canonicalize an HTTP(S) peer URL for linked-set matching, deduplication, and safe display:
 * normalizes scheme/host/default port, strips userinfo, query, fragment, trailing slashes, and control characters,
 * while preserving distinct non-root mounted card paths. Falls back to `clean(bare(url))` for non-HTTP(S) inputs.
 */
export function canonicalPeerUrl(url: string): string {
  const trimmed = url.trim()
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const path = parsed.pathname.replace(/\/+$/, '')
      return clean(`${parsed.origin}${path}`)
    }
  } catch { /* fall through to text-level sanitization */ }
  return clean(bare(trimmed))
}

const SEEN_RANK: Readonly<Record<TeamSeenAs, number>> = { 'host-team': 0, session: 1, canvas: 2 }

function seenAs(card: A2aPeerCard, team: string): TeamSeenAs | undefined {
  if (card.team === team) return 'host-team'
  if (sessionCandidateMatches(card, team)) return 'session'
  if (advertisedCanvasTeams(card).some(entry => entry.team === team)) return 'canvas'
  return undefined
}

/**
 * @param team the team the sender addressed (plain, or owner-qualified with `@<fp8>`)
 * @param linked the operator-linked peer URLs (seeded peers and delegate records)
 * @param cards every card this host holds, linked or learned by referral
 */
export function locateTeam(team: string, linked: readonly string[], cards: ReadonlyArray<{ readonly url: string; readonly card: A2aPeerCard | undefined }>): TeamLocation {
  const qualifiedMember = splitQualifiedMember(team)
  const canvasSplit = qualifiedMember === undefined ? splitCanvasOwner(team) : undefined
  const plainTeam = qualifiedMember?.handle ?? canvasSplit!.team
  const ownerFp = qualifiedMember?.fingerprint ?? canvasSplit?.owner
  const linkedSet = new Set(linked.map(canonicalPeerUrl))
  const byUrl = new Map<string, TeamHost>()
  for (const { url, card } of cards) {
    if (card === undefined) continue
    if (ownerFp !== undefined && canvasOwnerFingerprint(card.publicKey) !== ownerFp) continue
    const how = seenAs(card, plainTeam)
    if (how === undefined) continue
    const canonical = canonicalPeerUrl(url)
    const entry: TeamHost = { url: canonical, session: clean(card.session), seenAs: how, linked: linkedSet.has(canonical) }
    const prior = byUrl.get(canonical)
    if (prior === undefined) {
      byUrl.set(canonical, entry)
    } else {
      const keep = SEEN_RANK[entry.seenAs] < SEEN_RANK[prior.seenAs] ? entry : prior
      byUrl.set(canonical, { ...keep, linked: prior.linked || entry.linked })
    }
  }
  const hosts = [...byUrl.values()]
  hosts.sort((a, b) => Number(b.linked) - Number(a.linked) || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))
  const shown = hosts.slice(0, LOCATE_HOSTS_MAX)
  const name = clean(team)
  const live = shown.filter(host => host.linked)
  if (live.length > 0) {
    return { state: 'linked', hosts: shown, next: `"${name}" is listed by the linked host ${live.map(host => host.url).join(', ')}, but was not selected as an eligible candidate for this attempt (common cause: the sender is not a member of that canvas, or the directory/scope changed); check membership with \`a2a-net teams\` or ask the canvas owner to add this sender` }
  }
  if (shown.length > 0) {
    return { state: 'unlinked-claim', hosts: shown, next: `"${name}" is claimed (unverified, from a card this host holds) by ${shown.map(host => host.url).join(', ')}, which this host is not linked to; ask this host's operator to link that host (peers), then send again` }
  }
  if (ownerFp !== undefined) {
    return { state: 'unknown', hosts: [], next: `no card this host holds lists "${name}" for owner fingerprint ${ownerFp}; check the name and owner fingerprint with \`a2a-net teams\`, or ask that owner's host operator to link this host` }
  }
  return { state: 'unknown', hosts: [], next: `no card this host holds lists "${name}"; check the name with \`a2a-net teams\`, or ask the team's host operator to link this host` }
}
