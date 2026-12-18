// @vitest-environment node
/**
 * #1403: regression coverage for the mesh harness port-reservation and EADDRINUSE retry guards.
 */
import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { bootNode, bootWebServerContext, bootWithRetry, craftCard, ghostNode, isAddrInUseError, reservePort, reservePorts } from '../mesh/harness.ts'

function listenOn(port: number): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as net.AddressInfo).port })
    })
  })
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()))
}

describe('#1403 mesh harness port reservation and EADDRINUSE recovery', () => {
  it('reservePorts and sequential reservePort calls return distinct non-overlapping ports within the cooldown window', async () => {
    const batch = await reservePorts(12)
    expect(batch).toHaveLength(12)
    expect(new Set(batch).size).toBe(12)

    const sequential: number[] = []
    for (let i = 0; i < 12; i += 1) sequential.push(await reservePort())
    expect(new Set([...batch, ...sequential]).size).toBe(24)
  })

  it('bootNode retries transient EADDRINUSE on a fixed port and binds cleanly once the occupant closes', async () => {
    const occupant = await listenOn(0)
    const releaseTimer = setTimeout(() => { void closeServer(occupant.server) }, 60)
    let node: Awaited<ReturnType<typeof bootNode>> | undefined
    try {
      node = await bootNode({ name: 'RetryA', session: 'retry-a', team: 'alpha', port: occupant.port })
      expect(node.port).toBe(occupant.port)
      const res = await fetch(`${node.baseUrl}/.well-known/agent-card.json`)
      expect(res.status).toBe(200)
    } finally {
      clearTimeout(releaseTimer)
      await node?.dispose()
      await closeServer(occupant.server)
    }
  })

  it('bootWebServerContext retries transient EADDRINUSE on a fixed port for custom mount/restart fixtures', async () => {
    const occupant = await listenOn(0)
    const releaseTimer = setTimeout(() => { void closeServer(occupant.server) }, 60)
    let ctx: Awaited<ReturnType<typeof bootWebServerContext>> | undefined
    try {
      ctx = await bootWebServerContext({ host: '127.0.0.1', port: occupant.port })
      expect((ctx as unknown as { webServer: { port: number } }).webServer.port).toBe(occupant.port)
    } finally {
      clearTimeout(releaseTimer)
      await ctx?.fiber.dispose()
      await closeServer(occupant.server)
    }
  })

  it('bootWithRetry recovers when an external occupant holds a pre-reserved port, and never retries non-EADDRINUSE errors', async () => {
    const occupant = await listenOn(0)
    let attempts = 0
    try {
      const node = await bootWithRetry(async () => {
        attempts += 1
        if (attempts === 1) {
          // Simulate an already-occupied port triggering EADDRINUSE (fast-path via raw probe).
          const clash = net.createServer()
          await new Promise<void>((resolve, reject) => {
            clash.once('error', reject)
            clash.listen(occupant.port, '127.0.0.1', () => resolve())
          })
        }
        return bootNode({ name: 'Recovered', session: 'recovered', team: 'alpha' })
      })
      try {
        expect(attempts).toBe(2)
        expect(node.port).not.toBe(occupant.port)
      } finally {
        await node.dispose()
      }
    } finally {
      await closeServer(occupant.server)
    }

    let otherAttempts = 0
    await expect(bootWithRetry(async () => {
      otherAttempts += 1
      throw new Error('non-port failure')
    })).rejects.toThrow('non-port failure')
    expect(otherAttempts).toBe(1)
    expect(isAddrInUseError(Object.assign(new Error('bind'), { code: 'EADDRINUSE' }))).toBe(true)
    expect(isAddrInUseError(new Error('unrelated'))).toBe(false)
  })

  it('bootNode resolveConfig and dynamic ghostNode bind port 0 and wire self-origin config without reservePort', async () => {
    let alias = ''
    const core = craftCard({ name: 'GhostDyn', session: 'ghost-dyn', team: 'beta', expiresAt: Date.now() + 60_000 }).card
    const ghost = await ghostNode(() => ({ ...core, peers: alias ? [alias] : [] }))
    const node = await bootNode({
      name: 'DynA',
      session: 'dyn-a',
      team: 'alpha',
      sessionNodes: true,
      peers: [ghost.baseUrl],
      teamScope: false,
      resolveConfig: (port) => {
        alias = `http://localhost:${String(port)}`
        return { originClaimAudiences: [alias] }
      },
    })
    try {
      expect(node.port).toBeGreaterThan(0)
      expect(alias).toBe(`http://localhost:${String(node.port)}`)
      const ghostCard = await (await fetch(`${ghost.baseUrl}/.well-known/agent-card.json`)).json() as { peers?: string[] }
      expect(ghostCard.peers).toEqual([alias])
    } finally {
      await node.dispose()
      await ghost.close()
    }
  })
})
