/**
 * Readable names for routing team ids, shared by the activity and plan
 * panes and the 台账 tab (review 2026-10-27: rows read bare `dsh/1111…` ids;
 * the ledger kept doing so after #72 fixed the other two panes).
 * Names are attacker-shaped data: textContent only.
 * @module nexus-stage/wb-names
 */
import type { StateBody } from './workbench'
import { displayName } from './stage-name'

/** The name behind a team id — a session, a remote node or a canvas team —
 *  or undefined when none matches. An empty name counts as no match:
 *  displayName's `??` keeps '', and a peer can publish one. `remote` marks a
 *  name the PEER chose — it can collide with a local session's, so callers
 *  must show where it is from. */
export function teamName(state: StateBody, team: string): { name: string; remote: boolean } | undefined {
  const named = (name: string | undefined, remote: boolean) => name !== undefined && name.trim() !== '' ? { name, remote } : undefined
  const s = (state.sessions ?? []).find(r => r.team === team)
  if (s !== undefined) return named(displayName(s), false)
  const r = (state.remote ?? []).find(x => x.team === team)
  if (r !== undefined) return named(displayName(r), true)
  return named((state.canvas?.teams ?? []).find(t => t.team === team)?.name, false)
}

/** A name for plain text: a peer-published one says it is remote. */
export function teamLabel(state: StateBody, team: string): string {
  const n = teamName(state, team)
  return n === undefined ? team : n.remote ? `${n.name}（远端）` : n.name
}

/** Fill `target` with `prefix` + the name (the id rides the tooltip; an
 *  unknown team stays its id); a peer-published name gets a visible 远端 chip. */
export function nameInto(target: HTMLElement, state: StateBody, team: string, prefix = ''): void {
  const n = teamName(state, team)
  target.textContent = `${prefix}${n?.name ?? team}`
  target.title = team
  if (n?.remote === true) {
    const chip = target.appendChild(document.createElement('span'))
    chip.className = 'wb-row-remote'
    chip.textContent = '远端'
    chip.title = '名字由对端自行发布'
  }
}

/** Which way a message went: an arrow, and in words for a screen reader and under the pointer. */
export function way(arrow: string, words: string, className = 'wb-row-dir'): HTMLElement {
  const sign = document.createElement('span')
  sign.className = className
  sign.textContent = arrow
  sign.title = words
  sign.setAttribute('role', 'img')
  sign.setAttribute('aria-label', words)
  return sign
}

/** Ctrl/⌘ + Enter in a box does what the button under it does; held down it does so once, also when that is refused. */
export function submitsWith(box: HTMLTextAreaElement, submit: () => void): void {
  box.onkeydown = ev => {
    if (ev.key !== 'Enter' || ev.isComposing || !(ev.metaKey || ev.ctrlKey) || box.value.trim() === '') return
    ev.preventDefault()
    if (!ev.repeat) submit()
  }
}

/** Brings a part of the page up to date in place: `place` says what belongs where, one after the other, and `settle` puts it
 *  there. A node that stays is not touched: taken out, even for a moment, it loses the press under way, its focus and marked
 *  text. So what goes is taken out first, and nothing below it has to move. */
export function inPlace(root: HTMLElement): { place(parent: HTMLElement, node: HTMLElement): void; text(node: HTMLElement, value: string): void; settle(): void } {
  const wanted = new Map<HTMLElement, Set<Node>>([[root, new Set<Node>()]])
  return {
    place(parent, node) { wanted.set(parent, (wanted.get(parent) ?? new Set<Node>()).add(node)) },
    text(node, value) { if (node.textContent !== value) node.textContent = value },
    settle() {
      for (const [parent, nodes] of wanted) {
        for (const node of Array.from(parent.childNodes)) if (!nodes.has(node)) node.remove()
        ;[...nodes].forEach((node, at) => { if (parent.childNodes[at] !== node) parent.insertBefore(node, parent.childNodes[at] ?? null) })
      }
    },
  }
}
