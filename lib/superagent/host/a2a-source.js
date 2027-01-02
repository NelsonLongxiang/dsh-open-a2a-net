/**
 * superagent design v4, PR-B2b: the A2A Source, hosted by the a2a host itself.
 *
 * #402's a2a-watch (the Source written for upstream superagent) runs unchanged; this file is the upstream SourceHost /
 * SourceContext it expects, implemented over the a2a host:
 * - the team's A2A address is a CLI identity the host holds under `<a2a home>/superagent/team-cli/` (created on first
 *   start). a2a-watch keeps its deposit published (renewing before the 4h expiry) and reads its mailbox;
 * - `commands` runs the real a2a-net CLI against this very host. a2a-watch speaks the CLI's JSON contract (`inbox --after`,
 *   `admission`, `receipt`, `route`, `publish`), and running the CLI reuses that contract byte for byte instead of
 *   re-implementing it in process;
 * - `receive` hands its Triggers to the engine. A2A callers are agents (D7): `human: false`, so they enter only through the
 *   Policy's bot list and accept mode;
 * - the Outbox sends a2a Channel messages through the kind's own channel: receipts and follow-ups go back only to the
 *   original caller, after the host rechecks the caller's link.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/a2a-source
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_HANDLE_RE } from "../../cli-deposit.js";
import { EXIT_GONE, EXIT_RECEIPT_CONFLICT, HEALTH, KIND, KV, LINK_RULES, createA2aKind, replyAllowed, seatArgs, sendReply, watch } from "../a2a-watch.js";
/** The declarations last handed to a publish (superagent-root-team S5). */
const DECLARED = 'superagent.declared';
/** The packaged CLI, from both src/superagent/host and lib/superagent/host. */
export const CLI_PATH = fileURLToPath(new URL('../../../cli/a2a.mjs', import.meta.url));
/** The team identity's name; its handle is `<name>/<16 hex>`. */
export const TEAM_IDENTITY_NAME = 'superagent-team';
/** How long one CLI call may take. */
const CLI_TIMEOUT_MS = 60_000;
/** Where the acknowledged tasks are kept (in a2a-source.json), and for how long and how many. */
const ACKED_KEY = 'superagent.acked';
const ACKED_TTL_MS = 8 * 86_400_000;
const ACKED_CAP = 2000;
/** One CLI run: stdout on exit 0, otherwise an Error carrying `exitCode` (a2a-watch reads it) and the stderr text. */
export function runCli(args, env, signal) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(signal !== undefined ? { signal } : {}) });
        let stdout = '', stderr = '';
        const timer = setTimeout(() => child.kill('SIGTERM'), CLI_TIMEOUT_MS);
        // Decoded by the stream: a character of several bytes may lie across two chunks.
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += String(chunk); });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += String(chunk); });
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => {
            clearTimeout(timer);
            if (code === 0)
                resolve(stdout);
            else
                reject(Object.assign(new Error(`a2a-net ${args[0] ?? ''} exited ${String(code)}: ${(stderr.trim() || cliRefusal(stdout).summary).slice(0, 400)}`), { exitCode: code ?? undefined, stdout }));
        });
    });
}
/**
 * The refusal a `--json` run printed on stdout before exiting non-zero (its `error`, `next` and `task_id`): with `--json`
 * the CLI writes nothing to stderr, so this is the only reason there is.
 */
export function cliRefusal(stdout) {
    let out = {};
    try {
        const parsed = JSON.parse(typeof stdout === 'string' ? stdout : '');
        if (typeof parsed === 'object' && parsed !== null)
            out = parsed;
    }
    catch { /* not JSON */ }
    const error = typeof out.error === 'string' && out.error !== '' ? out.error : undefined;
    const next = typeof out.next === 'string' && out.next !== '' ? out.next : undefined;
    const task = typeof out.task_id === 'string' && out.task_id !== '' ? out.task_id : undefined;
    const summary = [error ?? (typeof stdout === 'string' && stdout.trim() !== '' ? stdout.trim() : 'no reason given'), ...(next !== undefined ? [`next: ${next}`] : []), ...(task !== undefined ? [`task ${task}`] : [])].join(' · ');
    const cleanFailure = out.acceptance !== 'unknown' && out.acceptance !== 'inserted' && out.delivered !== true && out.routed !== true && out.code !== -32005 && out.code !== -32003 && out.code !== -32011 && out.task_status !== 'TASK_STATE_DELIVERED' && out.task_status !== 'TASK_STATE_COMPLETED' && out.replay !== true && out.received !== true;
    const notSent = out.delivery === 'not-sent' && cleanFailure;
    const refused = !notSent && cleanFailure && error !== undefined && (out.task_status === 'TASK_STATE_FAILED' || out.code === -32001);
    return { summary, ...(error !== undefined ? { error } : {}), ...(task !== undefined ? { task } : {}), ...(notSent ? { delivery: 'not-sent' } : {}), ...(refused ? { refused: true } : {}) };
}
/** The home host refused to forward because the team identity's CLI deposit is not online there (direct-forward.ts). */
/** The deposit cause only (direct-forward.ts); an unbound signature is its own refusal, which a renewal cannot repair. */
const DEPOSIT_REFUSAL = /not an online local CLI deposit|local CLI deposit expired/;
/** A route that did not go out: the reason the CLI gave and the task id it used, when it printed one. */
export class RouteRefused extends Error {
    task;
    delivery;
    refused;
    constructor(message, task, delivery, refused) {
        super(message);
        this.task = task;
        this.delivery = delivery;
        this.refused = refused;
    }
}
export class A2aSource {
    d;
    identityDir;
    statePath;
    stateValue;
    healthValue = new Map();
    kindValue = createA2aKind(() => this.context);
    controller;
    /** #1177 follow-up: every `init` run a caller started through ensureIdentity(), so stop() can end them all, not only the loop's. */
    identityRuns = new Set();
    loop;
    context;
    constructor(d) {
        this.d = d;
        this.identityDir = join(d.dir, 'team-cli');
        this.statePath = join(d.dir, 'a2a-source.json');
        this.stateValue = this.loadState();
        const self = this;
        this.context = {
            commands: this.commands(),
            ready: Promise.resolve(),
            configured: () => true,
            config: (kind) => (kind === KIND && d.enabled() ? { mode: 'reply', pollSeconds: d.pollSeconds ?? 15, renewMinutes: 60 } : undefined),
            receive: trigger => d.receive(trigger),
            state: {
                get: (key) => self.stateValue[key],
                set: (key, value) => {
                    if (value === undefined)
                        delete self.stateValue[key];
                    else
                        self.stateValue[key] = value;
                    self.saveState();
                },
            },
            threads: { describe: () => { } },
            tickets: { get: id => d.ticket(id) },
            report: (entry, health) => { self.healthValue.set(entry, health); },
        };
    }
    loadState() {
        try {
            return existsSync(this.statePath) ? JSON.parse(readFileSync(this.statePath, 'utf8')) : {};
        }
        catch {
            return {};
        }
    }
    saveState() {
        mkdirSync(this.d.dir, { recursive: true });
        const temporary = `${this.statePath}.tmp-${randomUUID()}`;
        try {
            writeFileSync(temporary, JSON.stringify(this.stateValue), { mode: 0o600, flag: 'wx' });
            renameSync(temporary, this.statePath);
        }
        finally {
            rmSync(temporary, { force: true });
        }
    }
    /** The environment of every CLI run: the team identity, this host, its key — and no operator A2A_* variable. */
    env() {
        const env = {};
        for (const [name, value] of Object.entries(process.env))
            if (!name.startsWith('A2A_'))
                env[name] = value;
        const home = this.d.homeUrl(), key = this.d.apiKey(), audience = this.d.claimAudience?.(), declared = this.d.declares?.() ?? [];
        return { ...env, A2A_CLI_HOME: this.identityDir, A2A_HARNESS: 'dsh', ...(home !== undefined ? { A2A_HOME: home } : {}), ...(key !== undefined && key !== '' ? { A2A_KEY: key } : {}), ...(audience !== undefined && audience !== '' ? { A2A_CLAIM_AUDIENCE: audience } : {}), ...(declared.length > 0 ? { A2A_DECLARE: declared.join(',') } : {}) };
    }
    commands(signal) {
        return {
            withSignal: next => this.commands(next),
            run: async (program, args) => {
                if (program !== 'a2a-net')
                    throw new Error(`the a2a Source runs only a2a-net, not ${program}`);
                if (this.d.homeUrl() === undefined)
                    throw new Error('this host is not listening yet');
                const sent = await this.d.teamSend?.(args, this.address);
                if (sent !== undefined)
                    return sent;
                return await (this.d.run ?? runCli)(args, this.env(), signal);
            },
        };
    }
    /** The team's A2A address (the held identity's handle), once it exists. */
    get address() {
        try {
            const id = JSON.parse(readFileSync(join(this.identityDir, 'cli.json'), 'utf8'));
            return typeof id.handle === 'string' ? id.handle : undefined;
        }
        catch {
            return undefined;
        }
    }
    get health() { return Object.fromEntries(this.healthValue); }
    /**
     * Create the team identity on first use. `signal` is the Source's stop signal: aborting it kills the `init` child, so a
     * host that is disposed right after it started cannot have the child recreate the identity directory afterwards (the
     * full-verify temp-clean residue `team-cli`). A caller that passes none (the outbound sender, the review route) is
     * still ended by stop(): the run is registered here and stop() aborts it too.
     */
    async ensureIdentity(signal) {
        const existing = this.address;
        if (existing !== undefined)
            return existing;
        mkdirSync(this.identityDir, { recursive: true, mode: 0o700 });
        const own = new AbortController();
        const forward = () => own.abort();
        if (signal?.aborted === true)
            own.abort();
        else
            signal?.addEventListener('abort', forward, { once: true });
        this.identityRuns.add(own);
        try {
            await (this.d.run ?? runCli)(['init', TEAM_IDENTITY_NAME], this.env(), own.signal);
        }
        finally {
            this.identityRuns.delete(own);
            signal?.removeEventListener('abort', forward);
        }
        const created = this.address;
        if (created === undefined)
            throw new Error('a2a-net init left no team identity');
        this.d.logger.info('superagent: team A2A address %s', created);
        return created;
    }
    /** Run a2a-watch's mailbox loop (deposit renewal + reads) until stopped. */
    start() {
        if (this.controller !== undefined)
            return;
        const controller = this.controller = new AbortController();
        this.loop = (async () => {
            try {
                await this.ensureIdentity(controller.signal);
                await watch(this.context, controller.signal);
            }
            catch (error) {
                if (!controller.signal.aborted) {
                    this.healthValue.set(HEALTH.read, { state: 'error', detail: String(error), at: new Date().toISOString() });
                    this.d.logger.warn('superagent: a2a Source stopped: %s', String(error));
                }
            }
        })();
    }
    async stop() {
        this.controller?.abort();
        for (const run of this.identityRuns)
            run.abort();
        await this.loop;
        this.controller = undefined;
        this.loop = undefined;
    }
    /** Whether an Outbox message can go out on the a2a Channel at all (a reply mode and a real caller). */
    allowed(message) {
        const config = this.context.config(KIND);
        return config !== undefined && this.kindValue.channel.allowed(message.channel.address, config);
    }
    /**
     * superagent-market-progress-roster P1: one progress step to the requester of `address`'s task, on task
     * `progress-<task>-<n>`. Only through the team's host face, which sends it only to a caller that declares
     * progressReceipts: 'sent' (or already there), 'gone' (no face for this task, the caller declares nothing, or it is no
     * longer linked), or a thrown error (try again later).
     */
    async progress(address, step) {
        const config = this.context.config(KIND);
        const { caller, task } = address;
        if (config === undefined || !replyAllowed(address, config) || caller === undefined || task === undefined || this.d.teamSend === undefined)
            return 'gone';
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(task) || `progress-${task}-${String(step.n)}`.length > 80)
            return 'gone';
        const args = ['receipt', task, '--to', caller, '--progress', String(step.n), '--state', step.state,
            ...(step.ahead !== undefined ? ['--ahead', String(step.ahead)] : []), ...(step.tickets !== undefined && step.tickets.length > 0 ? ['--tickets', JSON.stringify(step.tickets)] : []),
            ...seatArgs(step.by), '--json', '--exit-class', '--', step.summary.replace(/\s+/g, ' ').trim().slice(0, 400) || step.state];
        try {
            return (await this.d.teamSend(args, this.address)) === undefined ? 'gone' : 'sent';
        }
        catch (error) {
            const code = error.exitCode;
            if (code === EXIT_GONE || code === 2)
                return 'gone';
            if (code === EXIT_RECEIPT_CONFLICT)
                return 'sent';
            throw error;
        }
    }
    /**
     * superagent v4 (requester acknowledgement): tell an A2A requester its request became a ticket, with an `acknowledged`
     * receipt on task `ack-<task>`. The requester's row stays owed — the ticket's result receipt settles it — but leaves its
     * host's queue count and the 24-hour TTL. Not an Outbox message: the first Outbox message to a caller is its one formal
     * receipt (a2a-watch), which an acknowledgement must not take. Once per task: 'sent', 'already', 'gone' (never
     * deliverable: no reply mode, no real caller, an id no receipt can carry, a caller no longer linked), or a thrown
     * error (try again on a later pass).
     */
    async acknowledge(address, text, by) {
        const config = this.context.config(KIND);
        const { caller, task, ingress } = address;
        if (config === undefined || !replyAllowed(address, config) || caller === undefined || task === undefined)
            return 'gone';
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(task) || `ack-${task}`.length > 80)
            return 'gone';
        const acked = (this.stateValue[ACKED_KEY] ?? {});
        if (acked[task] !== undefined)
            return 'already';
        // #697 review R1: the question names the task, so a link judged at its birth answers for it alone.
        const check = JSON.parse(await this.context.commands.run('a2a-net', ['admission', caller, ...(ingress === 'local' ? ['--local'] : []), '--task', task, '--json']));
        if (check.admitted !== true || typeof check.rule !== 'string' || !LINK_RULES.has(check.rule))
            return 'gone';
        try {
            await this.context.commands.run('a2a-net', ['receipt', task, '--acknowledged', '--to', caller, ...seatArgs(by), '--json', '--exit-class', '--', text]);
        }
        catch (error) {
            const code = error.exitCode;
            if (code === EXIT_GONE)
                return 'gone';
            // Already on the host (a restart between the CLI's success and this record): it counts as sent.
            if (code !== EXIT_RECEIPT_CONFLICT)
                throw error;
        }
        const now = Date.now();
        const kept = Object.entries({ ...acked, [task]: new Date(now).toISOString() }).filter(([, at]) => now - Date.parse(at) <= ACKED_TTL_MS).slice(-ACKED_CAP);
        this.context.state.set(ACKED_KEY, Object.fromEntries(kept));
        return 'sent';
    }
    /**
     * Design D5: ask the owner's reviewer about a pull request. The address is the owner's and must still be linked. The task
     * id, or undefined when the reviewer is not linked; a thrown error is tried again on a later read.
     */
    async askReview(address, text, context) {
        const check = JSON.parse(await this.context.commands.run('a2a-net', ['admission', address, '--json']));
        if (check.admitted !== true || typeof check.rule !== 'string' || !LINK_RULES.has(check.rule))
            return undefined;
        return await this.routeAs(address, text, context);
    }
    /**
     * #877 (owner decision 2026-11-24): ask the reviewer with a task id recorded before the send, from the team identity, so
     * a retry after an unknown outcome reuses the same id and the send chain answers with the first result instead of a
     * second request. Refused before anything runs when the team identity changed since the id was recorded (as
     * askApproved). The reviewer must still be linked; undefined when not.
     */
    async askReviewAs(address, text, task, sender) {
        if (sender === '' || this.address !== sender)
            throw new RouteRefused('团队发送身份变化，未执行 route。', task, 'not-sent');
        const check = JSON.parse(await this.context.commands.run('a2a-net', ['admission', address, '--json']));
        if (check.admitted !== true || typeof check.rule !== 'string' || !LINK_RULES.has(check.rule))
            return undefined;
        return await this.routeAs(address, text, undefined, task, true);
    }
    /** Require the host's proof of an operator-established link and pinned home for a remote CLI target. */
    async admitsOutboundCli(address) {
        try {
            const result = JSON.parse(await this.context.commands.run('a2a-net', ['admission', address, '--json']));
            return result.admitted === true && result.rule === 'remote-ref-cli';
        }
        catch {
            return false;
        }
    }
    /** Send one persisted approved outbound attempt; no automatic retry under another task id. */
    async askApproved(address, text, task, sender) {
        if (sender === '' || this.address !== sender)
            throw new RouteRefused('团队发送身份变化，未执行 route。', task, 'not-sent');
        if (CLI_HANDLE_RE.test(address)) {
            if (!await this.admitsOutboundCli(address))
                throw new RouteRefused('CLI target no longer has a verified canvas link and admission.', task, 'not-sent');
            if (this.address !== sender)
                throw new RouteRefused('团队发送身份变化，未执行 route。', task, 'not-sent');
        }
        // The card authorizes only sender scope; wire signature, deposit and receiver admission still apply.
        return await this.routeAs(address, text, undefined, task);
    }
    /**
     * superagent-root-team S2: send to a child team from the team's identity. No admission precheck: that check asks
     * whether the address would be let into this identity's mailbox as a sender (right for a reviewer, who answers from
     * that address), while a child team answers from its host's face, never from its canvas address — the check said no
     * and nothing was sent (test host, 2026-11-12). The child's own admission of this identity still applies to the send.
     */
    async routeAs(address, text, context, task, replayHeld = false) {
        const route = async () => {
            const args = ['route', address, '--json', ...(context !== undefined ? ['--context', context] : []), ...(task !== undefined ? ['--task', task] : []), '--', text];
            const stdout = task !== undefined ? await (this.d.run ?? runCli)(args, this.env()) : await this.context.commands.run('a2a-net', args);
            const sent = JSON.parse(stdout);
            // #885 review B3: a review request asked again under its own task id gets the CLI's replay answer (cli/a2a.mjs: the
            // host's 409 body plus received and the prior outcome). The reviewer's host already holds that task, pending or
            // completed: the request is there once, so that is the answer. A failed prior, a conflict or an unknown outcome is not.
            if (replayHeld && task !== undefined && sent.task_id === task && sent.replay === true && sent.received === true && sent.code === -32003 && sent.acceptance !== 'unknown' && sent.prior?.found === true && (sent.prior.status === 'pending' || sent.prior.status === 'completed'))
                return task;
            if (task !== undefined && (sent.task_id !== task || (sent.delivered !== true && sent.routed !== true) || sent.acceptance === 'unknown' || (sent.prior !== undefined && sent.prior.status !== 'completed') || sent.error !== undefined))
                throw new RouteRefused('原 task 的接纳未确认，请对账，不重派。', task);
            return typeof sent.task_id === 'string' ? sent.task_id : undefined;
        };
        try {
            return await route();
        }
        catch (error) {
            const refusal = cliRefusal(error.stdout);
            // A durable approved-outbound task is single-use. Renewal/retry needs a new owner recovery attempt.
            if (task !== undefined) {
                if (error instanceof RouteRefused)
                    throw error;
                const taskMatch = refusal.task === undefined || refusal.task === task;
                throw new RouteRefused(refusal.error !== undefined ? 'a2a-net route refused: ' + refusal.summary : String(error instanceof Error ? error.message : error), task, refusal.task === task ? refusal.delivery : undefined, taskMatch ? refusal.refused : undefined);
            }
            if (refusal.error === undefined || !DEPOSIT_REFUSAL.test(refusal.error))
                throw this.refused(error, refusal);
            // The home host refused before any dispatch: nothing reached the address. Renew the team identity's deposit there
            // (as the watch loop does, which does not run while the Source is off or setup is pending) and send once more.
            try {
                const config = this.context.config(KIND);
                await this.context.commands.run('a2a-net', config?.mode === 'reply' ? ['publish', '--owes'] : ['publish']);
                this.context.state.set(KV.renewedAt, Date.now());
            }
            catch (publishError) {
                throw this.refused(error, refusal, `deposit renewal failed: ${String(publishError).slice(0, 200)}`);
            }
            try {
                return await route();
            }
            catch (again) {
                throw this.refused(again, cliRefusal(again.stdout), 'after renewing the deposit');
            }
        }
    }
    refused(error, refusal, note) {
        const base = refusal.error !== undefined ? `a2a-net route refused: ${refusal.summary}` : String(error instanceof Error ? error.message : error);
        return new RouteRefused(note !== undefined ? `${base} (${note})` : base, refusal.task, refusal.delivery, refusal.refused);
    }
    /**
     * superagent-root-team S5: when what this identity declares changed since it was last published (the team became a
     * root, or stopped being one), the next watch round publishes again instead of waiting for the renewal.
     */
    syncDeclarations() {
        const now = (this.d.declares?.() ?? []).join(',');
        if (this.stateValue[DECLARED] === now)
            return;
        this.context.state.set(KV.renewedAt, 0);
        this.context.state.set(DECLARED, now);
    }
    /** Whether the A2A request `task` has had its one formal receipt (a2a-watch records it once it went out). */
    answered(task) {
        const answered = this.stateValue[KV.answered];
        return typeof answered === 'object' && answered !== null && answered[task] !== undefined;
    }
    /**
     * Send one Outbox message: 'sent', 'gone' (never deliverable), or a thrown error (retry later). The request a ticket was
     * accepted from keeps its one formal receipt for the result (acceptance run 3: a relayed question took it and settled
     * the acknowledged row): while the ticket is open with no ready report, a reply on that request — the member's question,
     * a notice — goes out as a follow-up in the same context, and the requester's row stays owed until the result settles
     * it. Whether or not the acknowledgement has gone out yet: it is sent asynchronously and may come second.
     */
    async send(message, options = {}) {
        const task = message.channel.address.task;
        const hold = task !== undefined && message.ticketId !== undefined && this.d.resultPending?.(message.ticketId, task) === true;
        // superagent-split S4: whoever sends a split request's result (the router's reply or the host's ending receipt), it
        // carries the parts and the combined outcome, and starts with the marker the requester reads.
        const split = message.ticketId !== undefined ? this.d.splitOf?.(message.ticketId) : undefined;
        if (split !== undefined) {
            if (options.tickets === undefined)
                options = { ...options, tickets: split.tickets };
            if (split.outcome !== undefined) {
                if (options.outcome === undefined)
                    options = { ...options, outcome: split.outcome };
                const marker = split.outcome === 'failed' ? '部分完成（有子项未完成）' : '全部子项完成';
                if (!message.text.trimStart().startsWith(marker))
                    message = { ...message, text: `${marker}：${message.text}` };
            }
        }
        if (message.ticketId !== undefined && options.artifacts === undefined && options.resultArtifacts === undefined && this.d.artifactsOf !== undefined) {
            const ticketId = message.ticketId;
            options = { ...options, resultArtifacts: () => this.d.artifactsOf(ticketId, message.id) ?? [] };
        }
        const by = message.ticketId !== undefined ? this.d.seatOf?.(message.ticketId) : undefined;
        const choices = message.ticketId !== undefined ? this.d.choicesOf?.(message.ticketId) : undefined;
        if (!hold && options.outcome === undefined && options.tickets === undefined && options.artifacts === undefined && options.resultArtifacts === undefined && by === undefined && choices === undefined)
            return await this.kindValue.channel.send({ commands: this.context.commands }, message);
        return await sendReply(this.context, this.context.commands, message, undefined, { ...(hold ? { holdReceipt: true } : {}), ...(by !== undefined ? { by } : {}), ...(choices !== undefined ? { choices } : {}), ...options });
    }
}
