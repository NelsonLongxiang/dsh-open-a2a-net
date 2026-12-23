/**
 * Canvas action algebra for PR C (design.md §3.3/§3.4): the five user-facing
 * write actions as optimistic model mutations that each return a TEAM-SCOPED
 * undo. Scoped undos are the feedback loop's core - a whole-state revert
 * would clobber other queued actions' optimistic state; a per-team undo only
 * ever touches the team whose write failed, so queued actions on other teams
 * survive, and undo state (captured at apply time) stays consistent with the
 * per-team serial settle order.
 *
 * Pure: no DOM, no three, no fetch. The wire (canvas-wire.ts) owns transport;
 * the view owns calling applyAction before emitting and undo() on failure.
 * @module nexus-stage/canvas-ops
 */

import { nodeRect, deriveInitialFrame, type WorldModel } from './world'
import type { LayoutDoc } from './layout-doc'

/** One pre-computed host op (remove = remove-member, add = add-member). */
export type RosterOp = { op: 'remove' | 'add'; id: string }

/** The five user-facing write actions (one per design.md §3.3 row), plus the two network join/leave actions the panel-slim migration moved into the planning view. */
export type CanvasAction =
  | { type: 'create-team'; name: string; ids: readonly string[]; /** true when the model had no such team before this action; NOT server creation provenance and never authority to delete on failure. */ created?: boolean }
  | { type: 'add-member'; team: string; ids: readonly string[]; /** gh#41: set when the target frame is a REMOTE peer's team — the wire routes the op through the host fleet relay. */ fleetPeer?: string }
  | { type: 'remove-member'; team: string; ids: readonly string[]; /** gh#41: see add-member. */ fleetPeer?: string }
  | { type: 'remove-team'; name: string; /** set when the frame is a REMOTE peer's team: the owner dissolves it, through the relay. */ fleetPeer?: string }
  /** `ops` comes from reorderOps() at emit time; the wire stays model-free. */
  | { type: 'reorder'; team: string; ops: ReadonlyArray<RosterOp> }
  /** Network-level join/leave (the session joins the A2A mesh) — distinct from canvas-team membership. */
  | { type: 'join-network'; id: string }
  | { type: 'leave-network'; id: string }
  /** superagent-root-team S3: the owner's root actions on a canvas team (the wire posts them to the canvas route). */
  | { type: 'set-root'; name: string; root: boolean }
  | { type: 'set-team-slots'; name: string; team: string; slots: number }

/** Reverts exactly what one applyAction did (team-scoped). */
export type Undo = () => void

/** The team whose writes this action touches (queue key for the wire). */
export function actionTeam(a: CanvasAction): string {
  // Network join/leave are session-scoped, not team-scoped: one shared
  // queue key keeps them serial against each other.
  if (a.type === 'join-network' || a.type === 'leave-network') return '$network'
  if (a.type === 'set-root') return a.name
  if (a.type === 'set-team-slots') return a.name
  return a.type === 'create-team' || a.type === 'remove-team' ? a.name : a.team
}

/**
 * Apply one action's optimistic mutation and return its undo. The undo is
 * expressed as the INVERSE DELTA against the roster at undo time, never as
 * a wholesale restore of a captured prefix - a later queued action on the
 * same team may have applied optimistically before this action's write
 * fails, and rolling back must remove only this action's effect.
 */
export function applyAction(model: WorldModel, a: CanvasAction): Undo {
  if (a.type === 'create-team') {
    // As in the poll's derivation: another host's card and one with another team stay where they are; the frame goes round them only when there are no others.
    const cards = a.ids.map(id => model.getNode(id)).filter(n => n !== undefined), own = cards.filter(n => n.remote !== true && n.memberships.length === 0)
    const rects = (own.length > 0 ? own : cards).map(n => nodeRect(n))
    // Ids not on the canvas yet (a create emitted from the node list for an
    // unteamed session) resolve no rect: skip the optimistic frame so the
    // next poll derives it from the member's real seat instead of pinning a
    // 260x160 placeholder at the origin.
    if (rects.length > 0) model.setFrame(a.name, deriveInitialFrame(rects))
    model.setTeamMembers(a.name, a.ids)
    return () => {
      // Only the created ids (a later add to this new team must survive).
      model.setTeamMembers(a.name, model.teamMemberIds(a.name).filter(id => !a.ids.includes(id)))
      model.removeFrame(a.name)
    }
  }
  if (a.type === 'add-member') {
    const pre = model.teamMemberIds(a.team)
    const fresh = a.ids.filter(id => !pre.includes(id))
    model.setTeamMembers(a.team, [...pre, ...fresh])
    return () => {
      model.setTeamMembers(a.team, model.teamMemberIds(a.team).filter(id => !fresh.includes(id)))
    }
  }
  if (a.type === 'remove-member') {
    const pre = model.teamMemberIds(a.team)
    model.setTeamMembers(a.team, pre.filter(id => !a.ids.includes(id)))
    return () => {
      // Re-append the removed ids that nothing else has re-added since.
      const current = model.teamMemberIds(a.team)
      model.setTeamMembers(a.team, [...current, ...a.ids.filter(id => !current.includes(id))])
    }
  }
  if (a.type === 'remove-team') {
    const preIds = model.teamMemberIds(a.name)
    const frame = model.getFrame(a.name)
    const preRect = frame !== undefined ? { ...frame } : undefined
    model.setTeamMembers(a.name, [])
    model.removeFrame(a.name)
    return () => {
      if (preRect !== undefined) model.setFrame(a.name, preRect)
      model.setTeamMembers(a.name, preIds)
    }
  }
  // Network join/leave: no optimistic canvas mutation — the next inventory
  // poll absorbs the host's truth (the node appears/disappears on the
  // reconcile after the host accepts), so the undo is a no-op.
  // superagent-root-team S3: the owner's root actions have no local geometry to flip — the next poll brings the
  // server's truth (root flag, children), so the optimistic apply is a no-op with a no-op undo.
  if (a.type === 'set-root' || a.type === 'set-team-slots') {
    return () => {}
  }
  if (a.type === 'join-network' || a.type === 'leave-network') {
    return () => {}
  }
  // reorder: apply the pre-computed ops to the current roster (remove
  // anywhere, append). The undo WALKS the current roster back to the
  // captured pre-order (same append-host discipline), so members a later
  // queued action added stay put.
  const pre = model.teamMemberIds(a.team)
  let roster = [...pre]
  for (const op of a.ops) {
    if (op.op === 'remove') roster = roster.filter(x => x !== op.id)
    else roster.push(op.id)
  }
  model.setTeamMembers(a.team, roster)
  return () => {
    let back = model.teamMemberIds(a.team)
    for (let i = 0; i < pre.length; i++) {
      const id = pre[i]!
      if (back[i] === id) continue
      if (!back.includes(id)) continue
      back = back.filter(x => x !== id)
      back.push(id)
    }
    model.setTeamMembers(a.team, back)
  }
}

/** Settle the optimistic delta and forget geometry only for a removed frame.
 * Never prune all saved frames: remote/offline teams may be absent this poll.
 * The caller schedules a correcting save even on rollback, so an earlier
 * in-flight layout POST cannot leave optimistic geometry persisted forever.
 */
export function settleAction(model: WorldModel, a: CanvasAction, ok: boolean, undo: Undo, layout: LayoutDoc | undefined): LayoutDoc | undefined {
  if (!ok) undo()
  const removed = (a.type === 'remove-team' && ok) || (a.type === 'create-team' && !ok && a.created === true)
  if (!removed || layout === undefined || model.getFrame(actionTeam(a)) !== undefined) return layout
  const frames = { ...layout.frames }
  delete frames[actionTeam(a)]
  return { ...layout, frames }
}

/**
 * The minimal remove+add walk that turns `current` into `desired` on a
 * host whose add-member always APPENDS: walk desired positions in order;
 * whenever the working copy disagrees, remove+re-add the desired member
 * (host-side remove is positional, add appends, so the working copy mirrors
 * the host roster exactly). Bounded at 2*|desired| writes and converges;
 * an already-equal roster yields zero ops; desired ids absent from current
 * are skipped (adding members is never reorder's business).
 */
export function reorderOps(
  current: ReadonlyArray<string>,
  desired: ReadonlyArray<string>,
): Array<{ op: 'remove' | 'add'; id: string }> {
  const working = [...current]
  const ops: Array<{ op: 'remove' | 'add'; id: string }> = []
  for (let i = 0; i < desired.length; i++) {
    const id = desired[i]!
    if (working[i] === id) continue
    if (!working.includes(id)) continue // not a member: not reorder's business
    ops.push({ op: 'remove', id })
    ops.push({ op: 'add', id })
    working.splice(working.indexOf(id), 1)
    working.push(id)
  }
  return ops
}

/** That team's members ordered by card-center y (ties: current priority). */
export function yOrderedMembers(model: WorldModel, team: string): string[] {
  return model
    .teamMemberIds(team)
    .map(id => ({ id, y: model.getNode(id)?.y ?? 0 }))
    .sort((a, b) => a.y - b.y)
    .map(r => r.id)
}

/** Innermost (smallest-area) frame containing the world point, if any. */
export function innermostFrameAt(
  frames: ReadonlyMap<string, { x: number; y: number; w: number; h: number }>,
  p: { x: number; y: number },
): string | undefined {
  let best: string | undefined
  let bestArea = Number.POSITIVE_INFINITY
  for (const [name, r] of frames) {
    if (p.x < r.x || p.x > r.x + r.w || p.y < r.y || p.y > r.y + r.h) continue
    const area = r.w * r.h
    if (area < bestArea) { best = name; bestArea = area }
  }
  return best
}
