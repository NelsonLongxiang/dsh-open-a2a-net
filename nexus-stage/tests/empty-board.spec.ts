// @vitest-environment jsdom
/** What the board says while there is no team on it. */
import { afterEach, expect, it } from 'vitest'
import type { CanvasAction } from '../src/canvas-ops'
import { createPlanningView } from '../src/planning-view'

const clean: Array<() => void> = []
afterEach(() => { clean.splice(0).reverse().forEach(fn => fn()); document.body.replaceChildren() })

const sessions = ['甲', '乙'].map((name, i) => ({ id: `s${i}`, label: `s${i}`, name, team: `dsh/s${i}`, joined: true, live: true }))
const team = { name: '核对组', members: [{ id: 's0' }] }

function board(answer: Promise<boolean> = Promise.resolve(true)) {
  const sent: CanvasAction[] = []
  const v = createPlanningView({ onDirty() {}, onLampClick() {}, unloadedSessions: async () => [], onCanvasAction: a => { sent.push(a); return answer }, viewSize: () => ({ w: 1000, h: 800 }) })
  document.body.append(v.root); clean.push(() => v.destroy())
  const card = v.root.querySelector<HTMLElement>('.p-empty')!
  const press = (text: string, within: Element = card) => {
    const button = Array.from(within.querySelectorAll('button')).find(b => b.textContent === text)!
    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })); button.click()
  }
  return { v, card, press, sent, open: (what: string) => v.root.querySelector(what) !== null }
}
const settled = async () => { for (let n = 0; n < 8; n++) await Promise.resolve() }

it('it comes with the first poll that shows no team, and not while there is one', () => {
  const b = board(); expect(b.card.hidden).toBe(true)
  b.v.adoptExternalLayout(b.v.snapshotDoc()); expect(b.card.hidden).toBe(true) // the saved layout can be here before the first poll
  b.v.reconcile({ sessions, teams: [], peerCount: 0 }); expect(b.card.hidden).toBe(false)
  b.v.reconcile({ sessions, teams: [team], peerCount: 0 }); expect(b.card.hidden).toBe(true)
  b.v.reconcile({ sessions, teams: [], peerCount: 0 }); expect(b.card.hidden).toBe(false)
})

it('its buttons open the team dialog and the node list, and leave the board alone; a press beside the buttons closes the list', () => {
  const b = board(); b.v.reconcile({ sessions, teams: [], peerCount: 0 })
  b.press('查看节点'); expect(b.open('.p-nodelist')).toBe(true)
  b.card.querySelector('.p-empty-desc')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
  expect(b.open('.p-nodelist')).toBe(false)
  expect(b.v.root.querySelector<HTMLElement>('.p-marquee')!.style.display).not.toBe('block')
  b.press('建队（G）'); expect(b.open('.p-dialog')).toBe(true)
})

it.each([[true, true], [false, false]])('it goes as soon as the first team is on the board; the host says %s: still gone after the next poll: %s', async (says, gone) => {
  let answer!: (ok: boolean) => void
  const b = board(new Promise<boolean>(resolve => { answer = resolve })); b.v.reconcile({ sessions, teams: [], peerCount: 0 })
  b.press('建队（G）')
  const dialog = b.v.root.querySelector('.p-dialog')!
  for (const row of dialog.querySelectorAll<HTMLLabelElement>('.p-dialog-list label')) row.click()
  dialog.querySelector<HTMLInputElement>('.p-dialog-input')!.value = '核对组'; b.press('组建', dialog); await settled()
  expect(b.sent.map(a => a.type)).toEqual(['create-team'])
  expect(b.card.hidden).toBe(true)
  answer(says); await settled()
  b.v.reconcile({ sessions, teams: says ? [team] : [], peerCount: 0 })
  expect(b.card.hidden).toBe(gone)
})
