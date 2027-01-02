import { controlRefusalNext } from "../control-refusal.js";
import { thrown } from "../unattended.js";
/** The host policy every a2a face declares: admission is the face's own. */
export const OWN_ADMISSION = 'anonymous';
/**
 * Attach the explicit host policy to one declared route. Pure.
 *
 * A route that already declares a policy keeps it, so a face that ever
 * needs a stricter host policy is not silently loosened here.
 * @param route - the route exactly as the face declared it.
 * @returns the route with the host policy made explicit.
 */
export function withOwnAdmission(route) {
    const declared = route.auth;
    return { ...route, auth: declared ?? OWN_ADMISSION };
}
/**
 * Register one a2a face with the host policy made explicit.
 *
 * Every a2a HTTP route goes through here.
 * @param webServer - the host web server.
 * @param route - the face as declared.
 * @returns the disposer removing the route.
 */
export function registerFace(webServer, route) {
    return webServer.register(withOwnAdmission(route));
}
/**
 * Do a face's work, and answer when it fails. The web server answers for what a handler throws or returns; what a listener of
 * the request throws, and a promise nobody waits for, it does not see.
 * @param res - the answer to give when the work gave none.
 * @param ctx - its log is told the cause.
 * @param work - the work; what it returns is waited for.
 */
export function attended(res, ctx, work) {
    void (async () => { await work(); })().catch((error) => {
        ctx.logger('a2a').warn('control route failed: %s', thrown(error));
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'internal-error', error: 'internal error', next: controlRefusalNext('internal-error') }));
        }
        else if (!res.writableEnded)
            res.destroy(); // An answer broken off is not to look like a whole one.
    });
}
