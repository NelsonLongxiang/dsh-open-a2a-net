/**
 * Route admission policy for every a2a-net HTTP face (#1450).
 *
 * Why this exists: the host web server started in 0.3.0 to carry its own
 * per-route authentication policy, and a route that declares none defaults
 * to `required` (the launch-token browser session). Before 0.3.0 a named
 * route carried no policy at all and was dispatched as registered. a2a-net
 * predates that default and authenticates on its own terms: the signed,
 * body-bound OriginClaim on the host-to-host faces, the `X-API-Key` control
 * guard on the owner plane. None of those credentials is a browser session,
 * so on a 0.3.0 host every a2a route answered 401 before its own admission
 * ran (#1450).
 *
 * Declaring `anonymous` hands the decision back: the host keeps only its
 * Host/Origin trust fence and dispatches to the handler, which applies the
 * admission it always did. It does not open a route — a face with no
 * admission of its own must not be registered through the unguarded form.
 *
 * Compatibility: hosts before 0.3.0 type `register` without an `auth` field
 * and ignore an unknown property at run time, so the policy is attached by
 * this module rather than written into each route literal (which the older
 * declaration would reject as an excess property).
 */
import type { ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type WebServer from '@deepseek-ai/dsh-host-webserver'
import { controlRefusalNext } from '../control-refusal.ts'
import { thrown } from '../unattended.ts'

type Route = Parameters<WebServer['register']>[0]

/** The host policy every a2a face declares: admission is the face's own. */
export const OWN_ADMISSION = 'anonymous' as const

/** The host-facing shape: the route as declared plus the explicit policy. */
export type OwnedRoute = Route & { readonly auth: typeof OWN_ADMISSION }

/**
 * Attach the explicit host policy to one declared route. Pure.
 *
 * A route that already declares a policy keeps it, so a face that ever
 * needs a stricter host policy is not silently loosened here.
 * @param route - the route exactly as the face declared it.
 * @returns the route with the host policy made explicit.
 */
export function withOwnAdmission(route: Route): OwnedRoute {
  const declared = (route as { auth?: unknown }).auth
  return { ...route, auth: declared ?? OWN_ADMISSION } as OwnedRoute
}

/**
 * Register one a2a face with the host policy made explicit.
 *
 * Every a2a HTTP route goes through here.
 * @param webServer - the host web server.
 * @param route - the face as declared.
 * @returns the disposer removing the route.
 */
export function registerFace(webServer: WebServer, route: Route): () => void {
  return webServer.register(withOwnAdmission(route))
}

/**
 * Do a face's work, and answer when it fails. The web server answers for what a handler throws or returns; what a listener of
 * the request throws, and a promise nobody waits for, it does not see.
 * @param res - the answer to give when the work gave none.
 * @param ctx - its log is told the cause.
 * @param work - the work; what it returns is waited for.
 */
export function attended(res: ServerResponse, ctx: Pick<Context, 'logger'>, work: () => unknown): void {
  void (async () => { await work() })().catch((error: unknown) => {
    ctx.logger('a2a').warn('control route failed: %s', thrown(error))
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 'internal-error', error: 'internal error', next: controlRefusalNext('internal-error') }))
    } else if (!res.writableEnded) res.destroy() // An answer broken off is not to look like a whole one.
  })
}
