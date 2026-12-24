/**
 * A port of A2A's own (`peerPort`): what other hosts and command-line clients call, served apart from the host's web server.
 *
 * A login in front of the host's web server (a PIN proxy, a portal) is for people. It turns the other hosts away as well:
 * they bring a signature, not a password, so with the login on nobody can read this host's card, check what it signs or
 * deliver to it, and with the login off the whole of DSH stands open. This port takes the other hosts, and the pages and the
 * control addresses stay behind the login.
 *
 * What is served here is what checks its caller itself. Where a request comes from proves nothing on this port, not even
 * this machine (`cameByPeerDoor`; the control guard in index.ts reads it). So a control address is here for a request alone
 * that brings the owner's delegate or the control key; the pages never are.
 * @module @nelsonlongxiang/dsh-open-a2a-net/peer-door
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type WebServer from '@deepseek-ai/dsh-host-webserver'

/** As the faces of this plugin declare theirs; a newer host has a second kind, without a handler. */
type Route = Extract<Parameters<WebServer['register']>[0], { readonly handler: unknown }>

/**
 * Asked by a command-line client of its home: two control addresses that take its identity's own signature here (faces/admin.ts),
 * and the pairing that gets it the owner's delegate, open by nature (superagent/host/owner-pairing.ts).
 */
const CLIENT_PATHS: ReadonlySet<string> = new Set(['/__dsh_a2a/cli-deposit', '/__dsh_a2a/cli-receipt-read', '/__dsh_a2a/owner-delegates/pair'])

/** Whether an address of this plugin is for other hosts and their clients. */
export const forOtherHosts = (path: string): boolean => path === '/.well-known/agent-card.json' || path.startsWith('/a2a/') || CLIENT_PATHS.has(path)

const came = new WeakSet<object>()
/** Whether a request came by the own port. */
export const cameByPeerDoor = (req: object): boolean => came.has(req)

/** How long a port that could not be opened is left alone before the next try. */
export const PEER_DOOR_RETRY_MS = 5_000

const ALL_INTERFACES: ReadonlySet<string> = new Set(['0.0.0.0', '::'])
const NOT_HERE = 'This port takes other A2A hosts and command-line clients. DSH and its pages are at another port; the state of this host and its controls are here only for a request that brings the owner\'s delegate or the control key.'

/** The HTTP answer of an address that did not give another host what it asked for; `moved` is the address of that host it leads on to. */
export interface Shut { readonly status: number; readonly moved?: string }
/** The same of an address of this host. */
export interface AddressShut extends Shut { readonly url: string }

/** Read such an answer. To the same path elsewhere (http to https, a new name) is a move: a login sends to a page of its own. */
export function shutBy(asked: string, status: number, location?: string | null): Shut {
  if (status < 300 || status >= 400 || !location) return { status }
  try {
    const from = new URL(asked), to = new URL(location, from)
    // Asked for was a card or a face under the host's address, which may have a path of its own.
    return to.pathname === from.pathname && to.origin !== from.origin ? { status, moved: to.origin + to.pathname.replace(/\/(?:\.well-known\/agent-card\.json|a2a\/[\w-]+(?:\/[\w-]+)?)$/, '') } : { status }
  } catch { return { status } }
}

/** What a login answers to one who brings no password, and this plugin never does to a card read or a link check. */
export const isLoginAnswer = (shut: Shut | undefined): boolean =>
  shut !== undefined && shut.moved === undefined && (shut.status === 401 || shut.status === 403 || (shut.status >= 300 && shut.status < 400))

export class PeerDoor {
  private readonly routes = new Map<string, Route>()
  private readonly control = new Map<string, Route>()
  private listening = false
  private failure: string | undefined

  /**
   * @param port - the port to open; 0 leaves the door shut and everything as it was.
   * @param host - the interface to open it on.
   * @param log - what is worth a line in the host's log.
   * @param mayControl - whether a request brings something that could open a control address; the address's own guard decides.
   */
  constructor(readonly port: number, readonly host: string, private readonly log: { info(text: string): void; warn(text: string): void }, private readonly mayControl: (req: IncomingMessage) => boolean = () => false) {}

  /** The web server as the faces register on it: what is for other hosts is served at the own port as well. */
  beside(webServer: WebServer): WebServer {
    if (this.port === 0) return webServer
    const { routes, control } = this
    return {
      get host() { return webServer.host },
      get port() { return webServer.port },
      register(route: Route) {
        const off = webServer.register(route)
        const kept = forOtherHosts(route.path) ? routes : route.path.startsWith('/__dsh_a2a/') ? control : undefined
        const key = `${route.kind} ${route.path}`
        kept?.set(key, route)
        return () => { off(); if (kept?.get(key) === route) kept.delete(key) }
      },
    } as WebServer
  }

  /** The base URL other hosts reach the port at, as far as this host can tell. */
  url(lanIp: string): string | undefined {
    if (this.port === 0) return undefined
    const name = ALL_INTERFACES.has(this.host) ? lanIp || '127.0.0.1' : this.host
    return `http://${name.includes(':') ? `[${name}]` : name}:${String(this.port)}`
  }

  /** For the state face and the network check; undefined with no port set. */
  report(): { readonly port: number; readonly host: string; readonly open: boolean; readonly why?: string } | undefined {
    if (this.port === 0) return undefined
    return { port: this.port, host: this.host, open: this.listening, ...(this.failure !== undefined ? { why: this.failure } : {}) }
  }

  /** The web server's own match order: exact, then the longest prefix. */
  private routeFor(routes: ReadonlyMap<string, Route>, path: string): Route | undefined {
    const exact = routes.get(`exact ${path}`)
    if (exact !== undefined) return exact
    let best: Route | undefined
    for (const route of routes.values()) {
      if (route.kind === 'prefix' && (path === route.path || path.startsWith(`${route.path}/`)) && route.path.length > (best?.path.length ?? -1)) best = route
    }
    return best
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    came.add(req)
    const path = new URL(req.url ?? '/', 'http://x').pathname
    const route = this.routeFor(this.routes, path) ?? (this.mayControl(req) ? this.routeFor(this.control, path) : undefined)
    if (route !== undefined) { await route.handler(req, res); return }
    // A person with an old bookmark lands here as well, when the login was given another port.
    const [type, body] = String(req.headers.accept).includes('text/html')
      ? ['text/plain', `这个端口只接别的 A2A 主机和命令行客户端。DSH 和它的页面在本机的另一个端口。\n${NOT_HERE}\n`]
      : ['application/json', JSON.stringify({ ok: false, code: 'peer-port', error: NOT_HERE, next: 'have the owner allow this client (`a2a-net user pair`) or bring the control key (`--key` / $A2A_KEY), then ask again; the pages are at this host\'s other address, with its login' })]
    res.writeHead(404, { 'Content-Type': `${type!}; charset=utf-8`, 'Content-Length': Buffer.byteLength(body!), 'Cache-Control': 'no-store' })
    res.end(body)
  }

  /**
   * Open the port and keep trying while it cannot be opened (a proxy that still has it, a restart that overlaps).
   * @returns closes it. What is under way is still answered, and its connection goes with the answer.
   */
  open(): () => void {
    if (this.port === 0) return () => {}
    let over = false
    let again: ReturnType<typeof setTimeout> | undefined
    let server: ReturnType<typeof createServer>
    const listen = (): void => {
      server = createServer((req, res) => {
        res.once('close', () => { if (over) server.closeIdleConnections() })
        // A face that throws, or a caller that hangs up halfway, must not end the host.
        this.answer(req, res).catch((error: unknown) => {
          this.log.warn(`a2a: a request at the own port failed: ${String(error)}`)
          if (res.headersSent) { res.destroy(); return }
          res.writeHead(400)
          res.end()
        })
      })
      server.on('error', (error: NodeJS.ErrnoException) => {
        if (over || this.listening) return
        const why = error.code ?? error.message
        if (this.failure !== why) this.log.warn(`a2a: the own port ${this.host}:${String(this.port)} could not be opened (${why}); trying again every ${String(PEER_DOOR_RETRY_MS / 1_000)} s`)
        this.failure = why
        again = setTimeout(listen, PEER_DOOR_RETRY_MS)
        again.unref()
      })
      server.listen(this.port, this.host, () => {
        // A named interface is looked up first: the plugin may have gone meanwhile.
        if (over) { server.close(); return }
        this.listening = true
        this.failure = undefined
        this.log.info(`a2a: other hosts are taken at the own port ${this.host}:${String(this.port)}`)
      })
    }
    listen()
    return () => {
      over = true
      this.listening = false
      clearTimeout(again)
      server.close()
    }
  }
}
