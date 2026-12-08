/** #967: on a real host, a pending confirmation is readable on the state face and in `a2a-net status`, with no browser. */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { bootNode, cliEnv, tmpHome } from './harness.ts'

const row = (proposalId: string, status: string) => ({
  kind: 'blueprint', proposalId, contentHash: 'a'.repeat(64), session: 'session-builder', summary: 'add a member', preview: 'full text', status,
  registeredAt: new Date(Date.now() - 7_200_000).toISOString(),
})

function seeded(document: string): string {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a', 'superagent'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'superagent', 'consent.json'), document)
  return home
}

async function read(options: { home: string; superagentStructuredConsent?: boolean }) {
  const node = await bootNode({ name: 'consent-wait', session: 'consent-wait', team: 'alpha', sessionNodes: true, silent: true, ...options })
  try {
    const cliHome = tmpHome()
    const run = (args: string[]) => promisify(execFile)(process.execPath, ['cli/a2a.mjs', ...args], { env: cliEnv(cliHome), encoding: 'utf8' })
    await run(['init', 'consent-wait'])
    const state = await fetch(`${node.baseUrl}/__dsh_a2a/state`, { headers: { Connection: 'close' } }).then(r => r.json()) as Record<string, any>
    return { state, status: (await run(['status', '--home', node.baseUrl])).stdout }
  } finally { await node.dispose() }
}

describe('#967: confirmations waiting for the owner, read without a browser', () => {
  it('shows the pending one with its wait and the page to click on, and not the decided one', async () => {
    const out = await read({ home: seeded(JSON.stringify({ v: 1, records: [row('bp-waiting', 'pending'), row('bp-done', 'executed')] })) })
    expect(out.state.ownerConsentWaiting.count).toBe(1)
    expect(out.state.ownerConsentWaiting.items[0]).toMatchObject({ kind: 'blueprint', proposalId: 'bp-waiting', session: 'session-builder' })
    expect(out.state.ownerConsentWaiting.items[0].waitingMs).toBeGreaterThanOrEqual(7_200_000)
    expect(JSON.stringify(out.state.ownerConsentWaiting)).not.toMatch(/full text|add a member|aaaa|bp-done/)
    expect(out.status).toContain("consent     1 waiting for the owner's click, oldest 2h 0m")
    expect(out.status).toContain('waiting   blueprint bp-waiting  session session-builder')
    expect(out.status).toMatch(/click {5}http.*待你确认执行/)
  }, 30_000)

  it('reading changes nothing: the saved records are byte for byte what they were, decided ones included', async () => {
    const saved = JSON.stringify({ v: 1, records: [row('bp-waiting', 'pending'), row('bp-done', 'executed'), row('bp-agreed', 'approved')] })
    const home = seeded(saved)
    const out = await read({ home })
    expect(out.state.ownerConsentWaiting.count).toBe(1)
    expect(readFileSync(join(home, 'a2a', 'superagent', 'consent.json'), 'utf8')).toBe(saved)
  }, 30_000)

  it('says the list may be short when the saved records cannot be read', async () => {
    const out = await read({ home: seeded('not json') })
    expect(out.state.ownerConsentWaiting).toMatchObject({ count: 0, recordsUnreadable: true })
    expect(out.status).toContain('unreadable')
  }, 30_000)

  it('says nothing when structured consent is off: there is no click to wait for', async () => {
    const out = await read({ home: seeded(JSON.stringify({ v: 1, records: [row('bp-waiting', 'pending')] })), superagentStructuredConsent: false })
    expect(out.state).not.toHaveProperty('ownerConsentWaiting')
    expect(out.status).not.toContain('consent ')
  }, 30_000)
})
