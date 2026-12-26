/**
 * A request of this plugin to an address of another plugin on the same host.
 * @module @nelsonlongxiang/dsh-open-a2a-net/own-request
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'

/** Marks the one request it was made for. */
const OWN_REQUEST = 'x-a2a-own-request'

/**
 * Ask another plugin of this host, the way a same-origin browser on this machine would. From 0.3.0 on DSH lets nobody through to
 * a plugin's route without a login: whoever has this asked for has shown to be the owner or was given the right by them, so
 * this one request goes through as the owner's.
 * @param ctx - this plugin's context.
 * @param port - the port this host serves on.
 * @param path - the address on it, with its first `/`.
 * @param method - what to do there.
 * @returns the answer; it rejects when none came.
 */
export async function askOwnHost(ctx: Context, port: number, path: string, method: 'GET' | 'POST' = 'GET'): Promise<Response> {
  const origin = `http://127.0.0.1:${String(port)}`, own = randomUUID()
  const onAuthorize = ctx.on.bind(ctx) as (name: string, decide: (request: { readonly headers: Readonly<Record<string, unknown>> }) => unknown, options: { readonly prepend: true }) => () => unknown
  const done = onAuthorize('webserver/authorize', request => request.headers[OWN_REQUEST] === own
    ? { kind: 'allow', peer: (ctx.get('connection') as unknown as { readonly browserPeer?: unknown } | undefined)?.browserPeer } : undefined, { prepend: true })
  try { return await fetch(`${origin}${path}`, { method, headers: { origin, [OWN_REQUEST]: own } }) } finally { done() }
}
