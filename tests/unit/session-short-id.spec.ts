// @vitest-environment node
/** #1554: one short id for a session, as the plugin shows it, on the host and in the workbench. */
import { describe, expect, it } from 'vitest'
import { shortSessionId } from '../../src/session-short-id.ts'
import { shortSessionId as workbenchShortSessionId } from '../../nexus-stage/src/short-session-id.ts'
import { sessionLogTotalOversizedDetail } from '../../src/superagent/host/session-log-health.ts'

const IDS = ['session-c2222222cccc3333', '2d98ac34-1111-4222-8333-444444444444', 'import-0123abcd-4444-4555-8666-777777777777',
  'session-import-0123abcdef99', 'import-0123abcd-9999', 'session-ab']

describe('one short session id (#1554)', () => {
  it('takes the first 8 characters after session-, and import- with the first 8 hex for an imported session', () => {
    expect(IDS.map(shortSessionId)).toEqual(['c2222222', '2d98ac34', 'import-0123abcd', 'import-0123abcd', 'import-0123abcd', 'ab'])
  })

  it('gives the same short id in the workbench as on the host', () => {
    for (const id of IDS) expect(workbenchShortSessionId(id), id).toBe(shortSessionId(id))
  })

  it('names the sessions of the session-log total warning by it', () => {
    const entry = (id: string) => ({ id, sizeMiB: 12.5 })
    const detail = sessionLogTotalOversizedDetail({ loadedSessions: 2, loadedLogMiB: 25, loadedEstimatedHeapMinMiB: 143, loadedEstimatedHeapMaxMiB: 200,
      rssMiB: 900, totalWarnMiB: 20, topLoaded: [entry('session-c2222222cccc3333'), entry('import-0123abcd-4444-4555-8666-777777777777')] } as never)
    expect(detail).toContain('c2222222:12.5MiB, import-0123abcd:12.5MiB')
  })
})
