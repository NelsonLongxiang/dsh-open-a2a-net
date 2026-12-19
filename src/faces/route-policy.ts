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
import type WebServer from '@deepseek-ai/dsh-host-webserver'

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
 * Every a2a HTTP route goes through here (the one exception is the static
 * workbench tree, which serves built assets and holds no admission of its
 * own — see registerStaticFace).
 * @param webServer - the host web server.
 * @param route - the face as declared.
 * @returns the disposer removing the route.
 */
export function registerFace(webServer: WebServer, route: Route): () => void {
  return webServer.register(withOwnAdmission(route))
}

/**
 * Register one static, data-free face (built assets) with the host policy
 * made explicit. It carries no admission because it serves no host state.
 * @param webServer - the host web server.
 * @param route - the static face as declared.
 * @returns the disposer removing the route.
 */
export function registerStaticFace(webServer: WebServer, route: Route): () => void {
  return registerFace(webServer, route)
}
