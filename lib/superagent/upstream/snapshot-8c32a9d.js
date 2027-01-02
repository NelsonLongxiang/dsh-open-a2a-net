/**
 * superagent type snapshot (p2 design G2, ruled by global review 2026-11-07).
 *
 * Upstream: github.com/deepseek-ai/dsh-superagent-prototype
 * Commit:   8c32a9dc5d72c033816c6a8110b37f40cf94fba4
 * The excerpts below are covered by the upstream license, reproduced here in full (also in ./LICENSE.dsh-superagent):
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek Harness Team
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 *
 * Verbatim excerpts of only the structures the a2a Source uses, each marked with its file and lines at that commit.
 * The excerpts differ from upstream in three declared ways only:
 * - types imported from outside the excerpts become the opaque placeholders below;
 * - `z.ZodType<T>` becomes {@link SchemaLike}: the registry only calls `parse` and `safeParse` on a kind's schemas at this
 *   commit (src/sources/registry.ts:57,65,72-73,135-136; src/app/settings-history.ts:44,60);
 * - members the a2a Source does not use are left out, and each excerpt lists what it leaves out.
 *
 * Nothing here is fetched at build or test time. A new snapshot is a commit of its own whose PR names the old and the
 * new commit; src/superagent/contract.ts and tests/unit/superagent-contract.spec.ts check this repo against it.
 */
import { createHash } from 'node:crypto';
export const UPSTREAM_REPOSITORY = 'deepseek-ai/dsh-superagent-prototype';
export const UPSTREAM_COMMIT = '8c32a9dc5d72c033816c6a8110b37f40cf94fba4';
export const threadKey = (ref) => `${ref.source}:${ref.id}`;
// ── src/core/ids.ts:3-5 ──
export function key(...values) {
    return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
}
// ── src/infra/text.ts:17 ──
export const fill = (template, values) => template.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
export const record = (key) => key;
// ── src/sources/host.ts:11-22,29 ──
export const HEALTH_TEXT = {
    setupPending: 'Waiting for the deployment check',
    sourceOff: 'Off',
    feishuCliUnset: 'The Source is on, and its bot lark-cli is not set',
    feishuBotMissing: 'Waiting for the Feishu bot',
    pollFailures: '{count} consecutive failed polls; last: {error}',
};
export function health(state, code, values = {}) {
    return { state, detail: fill(HEALTH_TEXT[code], values), code, ...Object.keys(values).length ? { values } : {} };
}
