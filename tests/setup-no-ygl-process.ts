/**
 * Vitest setup for every test file: no test starts this machine's `ygl-trees` unless it asks to. A plugin booted with
 * `superagent: true` runs `ygl-trees db init` and `--version` without waiting; in a short run that child outlived the run and
 * created the run's ygl home again after the global teardown removed it (#1048).
 *
 * Only the default runner and version read are replaced, by ones that answer as on a machine without ygl-trees. The module's
 * own logic still runs, and a `run` or `read` a test passes in is used as given.
 *
 * A test that needs the real process says so: `vi.unmock('<path>/src/superagent/host/ygl-home.ts')`, and then waits for it.
 */
import { vi } from 'vitest'

vi.mock('../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/superagent/host/ygl-home.ts')>()
  const run: typeof actual.defaultYglRun = async () => { throw Object.assign(new Error('ygl-trees is not started in tests'), { code: 'ENOENT' }) }
  const read: typeof actual.defaultYglVersionRead = async () => undefined
  return {
    ...actual,
    defaultYglRun: run,
    defaultYglVersionRead: read,
    ensureTeamYglHome: (d: Parameters<typeof actual.ensureTeamYglHome>[0]) => actual.ensureTeamYglHome({ ...d, run: d.run ?? run }),
    ensureTeamYglProject: (name: string, d: Parameters<typeof actual.ensureTeamYglProject>[1]) => actual.ensureTeamYglProject(name, { ...d, run: d.run ?? run }),
    refreshYglCapabilities: (d: Parameters<typeof actual.refreshYglCapabilities>[0]) => actual.refreshYglCapabilities({ ...d, read: d.read ?? read }),
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) => actual.startWhenYglKnown(start, { ...d, read: d.read ?? read }),
  }
})
