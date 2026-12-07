// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { JsonRepositories } from '../../src/superagent/host/store.ts'

describe('acceptance probes pinned by the ops seat (19:08Z)', () => {
  it('defect2: A_after_bare_save_file=true AND disk contains the row', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'acc2-')), 'store.json')
    const store = new JsonRepositories(file)
    store.tickets.save({ id: 'tX', title: 'x', decisionId: 'd', mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [], origin: { triggerId: 'trx', triggerIds: ['trx'] } })
    const afterBareSaveFile = existsSync(file)
    expect(afterBareSaveFile).toBe(true)
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    expect(disk.tickets.some((t: any) => t.id === 'tX')).toBe(true)
  })
  it('defect1: B_after_get_polluted=false AND B_after_list_polluted=false', () => {
    const store = new JsonRepositories('')
    store.tickets.save({ id: 'tY', title: 'orig', decisionId: 'd', mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [], origin: { triggerId: 'try', triggerIds: ['try'] } })
    store.tickets.forEachCloned((t: any) => { t.title = 'SENTINEL-POLLUTED' })
    expect(store.tickets.get('tY')!.title === 'SENTINEL-POLLUTED').toBe(false)
    expect(store.tickets.list().some((t: any) => t.title === 'SENTINEL-POLLUTED')).toBe(false)
  })
})
