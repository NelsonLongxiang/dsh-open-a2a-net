/**
 * The superagent Source surface the a2a Source is written against (p2 design G2): minimal structural types declared in
 * this repo, so the plugin needs neither superagent's build nor its package. src/superagent/contract.ts holds them to the
 * upstream snapshot in ./upstream; a field here that upstream does not accept fails the typecheck.
 */
import { createHash } from 'node:crypto';
/** superagent's content-derived id: the same inputs always give the same 32-hex id (contract-checked against upstream). */
export function key(...values) {
    return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
}
/** superagent's Thread key, `<source>:<id>`. */
export const threadKey = (ref) => `${ref.source}:${ref.id}`;
const HEALTH_TEXT = {
    setupPending: 'Waiting for the deployment check',
    sourceOff: 'Off',
    pollFailures: '{count} consecutive failed polls; last: {error}',
};
/** superagent's fixed health entry for `code`; the panel localizes it by code. */
export function health(state, code, values = {}) {
    const detail = HEALTH_TEXT[code].replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
    return { state, detail, code, ...Object.keys(values).length ? { values } : {} };
}
