/**
 * #909 Slice 0 (S0) foundation — Closed progressive-disclosure dispatcher, 3-level role-filtered `help` engine,
 * empty-shell visibility predicate, and B2 immutable credential-card binding primitives.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/tool-dispatch
 */
import { ACTION_IDENTITY_FORMAT_VERSION, ActionIdentityRegistry, resolveActionIdentity, } from "./action-identity.js";
import { A2A_BUDGETS, A2A_DISPATCH_CONTRACT, A2A_MANIFEST_REVISION, A2A_ROOT_TOOL_NAME, canonicalCapabilityRefusal, isCanonicalBlockable, isRootGrantRefusedName, resolveCanonicalAction, resolveLegacyCapability, } from "./tool-manifest.js";
const MAX_PARAM_SCHEMA_DEPTH = 16;
function isSchemaRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function matchesSchemaType(value, expected) {
    switch (expected) {
        case 'string': return typeof value === 'string';
        case 'boolean': return typeof value === 'boolean';
        case 'number': return typeof value === 'number' && Number.isFinite(value);
        case 'integer': return typeof value === 'number' && Number.isInteger(value);
        case 'array': return Array.isArray(value);
        case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
        case 'null': return value === null;
        default: return true;
    }
}
function validateSchemaNode(value, schema, path, depth) {
    if (depth > MAX_PARAM_SCHEMA_DEPTH) {
        return `parameter "${path || 'params'}" exceeds maximum nesting depth`;
    }
    const typeSpec = schema.type;
    if (typeof typeSpec === 'string') {
        if (!matchesSchemaType(value, typeSpec)) {
            return `parameter "${path || 'params'}" must be ${typeSpec}`;
        }
    }
    else if (Array.isArray(typeSpec)) {
        const allowed = typeSpec.filter((t) => typeof t === 'string');
        if (allowed.length > 0 && !allowed.some(t => matchesSchemaType(value, t))) {
            return `parameter "${path || 'params'}" must be ${allowed.join(' | ')}`;
        }
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        return `parameter "${path || 'params'}" must be one of: ${schema.enum.map(String).join(', ')}`;
    }
    if (Array.isArray(value) && isSchemaRecord(schema.items)) {
        for (let i = 0; i < value.length; i += 1) {
            const err = validateSchemaNode(value[i], schema.items, `${path}[${i}]`, depth + 1);
            if (err !== undefined)
                return err;
        }
        return undefined;
    }
    if (isSchemaRecord(value)) {
        const props = isSchemaRecord(schema.properties) ? schema.properties : undefined;
        if (Array.isArray(schema.required)) {
            for (const req of schema.required) {
                if (typeof req !== 'string')
                    continue;
                if (!Object.prototype.hasOwnProperty.call(value, req) || value[req] === undefined) {
                    return `missing required parameter "${path ? `${path}.${req}` : req}"`;
                }
            }
        }
        if (props !== undefined && schema.additionalProperties !== true) {
            for (const key of Object.keys(value)) {
                if (!Object.prototype.hasOwnProperty.call(props, key)) {
                    return `unexpected parameter "${path ? `${path}.${key}` : key}"`;
                }
            }
        }
        if (props !== undefined) {
            for (const key of Object.keys(value)) {
                const child = value[key];
                if (child === undefined)
                    continue;
                if (!Object.prototype.hasOwnProperty.call(props, key))
                    continue;
                const propSchema = props[key];
                if (isSchemaRecord(propSchema)) {
                    const err = validateSchemaNode(child, propSchema, path ? `${path}.${key}` : key, depth + 1);
                    if (err !== undefined)
                        return err;
                }
            }
        }
    }
    return undefined;
}
/**
 * Validate `a2a` action `params` against the enrolled action's declared `requiredParams` and `paramsSchema` (#909 L3).
 * Runs after authorization (never leaks parameter shapes to unauthorized callers) and before `ActionJournal.recordStart`
 * (never taints the journal or crashes a legacy handler on missing/mistyped arguments).
 */
export function validateActionParams(params, help) {
    for (const req of help.requiredParams) {
        if (!Object.prototype.hasOwnProperty.call(params, req) || params[req] === undefined) {
            return `missing required parameter "${req}"`;
        }
    }
    if (!isSchemaRecord(help.paramsSchema))
        return undefined;
    return validateSchemaNode(params, help.paramsSchema, '', 0);
}
/**
 * Closed progressive-disclosure dispatcher for `a2a-tools/1` (#909 S0).
 * Only explicitly enrolled canonical actions are callable; unenrolled capabilities never fall into reflection.
 */
export class A2aToolDispatcher {
    enrolled = new Map();
    identityRegistry;
    journal;
    authorizeFn;
    resolveProvenance;
    constructor(deps = {}) {
        this.identityRegistry = deps.identityRegistry ?? new ActionIdentityRegistry();
        this.journal = deps.journal;
        this.resolveProvenance = deps.resolveProvenance;
        this.authorizeFn = deps.authorize ?? ((ctx, entry, params) => canonicalCapabilityRefusal({
            role: ctx.role,
            entry,
            args: params,
            granted: ctx.granted,
            blocked: ctx.blocked,
            allowedMcpServers: ctx.allowedMcpServers,
            authenticatedSession: ctx.authenticated,
            peerMessage: ctx.peerMessage === true,
            ownSession: ctx.executorSession === undefined || ctx.authoritySession === undefined || ctx.executorSession === ctx.authoritySession,
        }));
    }
    /** Enroll a canonical capability handler onto the closed manifest. Rejects unknown or duplicate capability IDs. */
    enroll(handler) {
        const entry = resolveLegacyCapability(handler.capabilityId);
        if (entry === undefined)
            throw new Error(`cannot enroll unknown canonical capability: ${handler.capabilityId}`);
        if (this.enrolled.has(entry.capabilityId))
            throw new Error(`canonical capability already enrolled: ${entry.capabilityId}`);
        this.enrolled.set(entry.capabilityId, { entry, handler });
    }
    enrolledCapabilityIds() {
        return [...this.enrolled.keys()].sort();
    }
    visibleEnrolledFor(ctx) {
        if (!ctx.authenticated)
            return [];
        const out = [];
        for (const item of this.enrolled.values()) {
            if (item.handler.available !== undefined && !item.handler.available(ctx))
                continue;
            if (this.authorizeFn(ctx, item.entry) !== undefined)
                continue;
            out.push(item);
        }
        return out.sort((a, b) => {
            const left = `${a.entry.domain}/${a.entry.action}`;
            const right = `${b.entry.domain}/${b.entry.action}`;
            return left < right ? -1 : left > right ? 1 : 0;
        });
    }
    /**
     * Empty-shell avoidance predicate (#909 §2.2):
     * expose `a2a` to a session ONLY when it currently has at least one enrolled, available, authorized action.
     */
    shouldExposeRoot(ctx) {
        return this.visibleEnrolledFor(ctx).length > 0;
    }
    /** How many enrolled, available, authorized actions this caller may use now (S4w: the root is registered for it only above a floor). */
    visibleActionCount(ctx) {
        return this.visibleEnrolledFor(ctx).length;
    }
    buildHelpResponse(ctx, query) {
        const visible = this.visibleEnrolledFor(ctx);
        const roleLabel = ctx.role ?? 'ordinary';
        const header = {
            contract: A2A_DISPATCH_CONTRACT,
            manifestRevision: A2A_MANIFEST_REVISION,
            role: roleLabel,
        };
        // Level 1: root help — only domains with >= 1 authorized enrolled action.
        if (query.domain === undefined) {
            const domainCounts = new Map();
            for (const { entry } of visible)
                domainCounts.set(entry.domain, (domainCounts.get(entry.domain) ?? 0) + 1);
            const domains = [...domainCounts.entries()]
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([domain, actions]) => ({ domain, actions }));
            const payload = {
                ...header,
                level: 'root',
                domains,
                next: { domain: '<domain>', action: 'help' },
            };
            if (JSON.stringify(payload).length > A2A_BUDGETS.helpRootChars) {
                return { ok: false, code: 'help-budget-exceeded', error: 'root help exceeded character budget' };
            }
            return { ok: true, value: payload };
        }
        const inDomain = visible.filter(({ entry }) => entry.domain === query.domain);
        if (inDomain.length === 0) {
            return { ok: false, code: 'denied', error: `domain ${query.domain} is not available for this session` };
        }
        // Level 2: domain help — only authorized enrolled actions in that domain.
        if (query.targetAction === undefined) {
            const payload = {
                ...header,
                level: 'domain',
                domain: query.domain,
                actions: inDomain.map(({ entry, handler }) => ({
                    action: entry.action,
                    summary: handler.help.summary || entry.summary,
                    legacy: entry.legacyName,
                })),
                next: { domain: query.domain, action: 'help', params: { action: '<action>' } },
            };
            if (JSON.stringify(payload).length > A2A_BUDGETS.helpDomainChars) {
                return { ok: false, code: 'help-budget-exceeded', error: `domain help for ${query.domain} exceeded character budget` };
            }
            return { ok: true, value: payload };
        }
        const found = inDomain.find(({ entry }) => entry.action === query.targetAction);
        if (found === undefined) {
            return { ok: false, code: 'denied', error: `action ${query.domain}/${query.targetAction} is not available for this session` };
        }
        // Level 3b: per-op drilldown (e.g. blueprint/propose op detail).
        if (query.targetOp !== undefined) {
            const opHelp = found.handler.help.ops?.find(item => item.op === query.targetOp);
            if (opHelp === undefined) {
                return { ok: false, code: 'unknown-op', error: `unknown op ${query.targetOp} for ${query.domain}/${query.targetAction}` };
            }
            const payload = {
                ...header,
                level: 'op',
                domain: query.domain,
                action: query.targetAction,
                op: opHelp.op,
                summary: opHelp.summary,
                paramsSchema: opHelp.paramsSchema,
                ...(opHelp.preconditions !== undefined ? { preconditions: opHelp.preconditions } : {}),
                ...(opHelp.example !== undefined ? { example: opHelp.example } : {}),
            };
            if (JSON.stringify(payload).length > A2A_BUDGETS.helpOpChars) {
                return { ok: false, code: 'help-budget-exceeded', error: `op help for ${opHelp.op} exceeded character budget` };
            }
            return { ok: true, value: payload };
        }
        // Level 3a: action detail — includes required params, original schema, preconditions, example, legacy alias, and op index (not full op texts).
        const roleNote = found.handler.help.roleNotes?.[roleLabel];
        const payload = {
            ...header,
            level: 'action',
            domain: found.entry.domain,
            action: found.entry.action,
            legacy: found.entry.legacyName,
            summary: found.handler.help.summary || found.entry.summary,
            requiredParams: found.handler.help.requiredParams,
            paramsSchema: found.handler.help.paramsSchema,
            ...(found.handler.help.preconditions !== undefined ? { preconditions: found.handler.help.preconditions } : {}),
            ...(found.handler.help.sideEffects !== undefined ? { sideEffects: found.handler.help.sideEffects } : {}),
            ...(roleNote !== undefined ? { roleNote } : {}),
            ...(found.handler.help.example !== undefined ? { example: found.handler.help.example } : {}),
            ...(found.handler.help.ops !== undefined ? {
                ops: found.handler.help.ops.map(op => ({ op: op.op, summary: op.summary })),
                opHelp: { domain: found.entry.domain, action: 'help', params: { action: found.entry.action, op: '<op>' } },
            } : {}),
        };
        if (JSON.stringify(payload).length > A2A_BUDGETS.helpActionChars) {
            return { ok: false, code: 'help-budget-exceeded', error: `action help for ${found.entry.domain}/${found.entry.action} exceeded character budget` };
        }
        return { ok: true, value: payload };
    }
    /**
     * Dispatch a single `a2a` root-envelope call through identity resolution, live authorization,
     * durable before/after `ActionJournal` barriers, and canonical execution.
     */
    async dispatch(ctx, rawInput, token) {
        const resolved = resolveActionIdentity({
            transportName: ctx.transportName ?? A2A_ROOT_TOOL_NAME,
            rawInput,
            callId: ctx.callId,
            rootCallId: ctx.rootCallId,
            parentCallId: ctx.parentCallId,
            subCallId: ctx.subCallId,
            executorSession: ctx.executorSession,
            authoritySession: ctx.authoritySession ?? ctx.executorSession,
            teamRef: ctx.teamRef,
        });
        const { identity, parsed, entry } = resolved;
        if (token !== undefined)
            this.identityRegistry.bind(token, identity);
        if (!ctx.authenticated) {
            return { ok: false, kind: 'denied', code: 'unauthenticated', error: 'missing authenticated session identity', identity };
        }
        if (parsed !== undefined && !parsed.ok) {
            return { ok: false, kind: 'denied', code: parsed.code, error: parsed.error, identity };
        }
        if (identity.kind === 'help' && parsed !== undefined && parsed.ok && parsed.kind === 'help') {
            const help = this.buildHelpResponse(ctx, parsed);
            if (!help.ok) {
                return { ok: false, kind: 'denied', code: help.code, error: help.error, identity };
            }
            const journalSession = ctx.executorSession ?? ctx.authoritySession;
            if (this.journal !== undefined && journalSession !== undefined && journalSession !== '') {
                try {
                    this.journal.recordStart(journalSession, identity);
                    this.journal.recordOutcome(journalSession, identity, { phase: 'settled', ok: true, peerContent: false });
                }
                catch (error) {
                    return { ok: false, kind: 'error', code: 'journal-start-failed', error: `ActionJournal help barrier failed: ${String(error)}`, identity };
                }
            }
            return {
                ok: true,
                kind: 'help',
                identity,
                value: help.value,
                presentationMeta: {
                    a2aActionRef: {
                        formatVersion: ACTION_IDENTITY_FORMAT_VERSION,
                        dispatchContract: identity.dispatchContract,
                        executionId: identity.executionId,
                        kind: 'help',
                    },
                    a2aPeerContent: false,
                    a2aOutboundBody: false,
                },
            };
        }
        if (identity.kind !== 'action' || entry === undefined || parsed === undefined || !parsed.ok || parsed.kind !== 'action') {
            return { ok: false, kind: 'denied', code: 'unknown-action', error: 'unknown domain/action in a2a-tools/1 manifest', identity };
        }
        const slot = this.enrolled.get(entry.capabilityId);
        if (slot === undefined) {
            return { ok: false, kind: 'denied', code: 'not-enrolled', error: `${entry.domain}/${entry.action} is not enrolled on a2a yet; use ${entry.legacyName}`, identity };
        }
        if (slot.handler.available !== undefined && !slot.handler.available(ctx)) {
            return { ok: false, kind: 'denied', code: 'unavailable', error: `${entry.domain}/${entry.action} is unavailable on this host`, identity };
        }
        const refusal = this.authorizeFn(ctx, entry, parsed.params);
        if (refusal !== undefined) {
            return { ok: false, kind: 'denied', code: 'unauthorized', error: refusal, identity };
        }
        const paramError = validateActionParams(parsed.params, slot.handler.help);
        if (paramError !== undefined) {
            return {
                ok: false,
                kind: 'denied',
                code: 'invalid-params',
                error: `${paramError}; call a2a with domain="${entry.domain}", action="help", params={"action":"${entry.action}"}`,
                identity,
            };
        }
        const journalSession = ctx.executorSession ?? ctx.authoritySession;
        if (this.journal !== undefined) {
            if (journalSession === undefined || journalSession === '') {
                return { ok: false, kind: 'error', code: 'journal-session-missing', error: 'cannot persist ActionJournal start without session id', identity };
            }
            try {
                this.journal.recordStart(journalSession, identity);
            }
            catch (error) {
                return { ok: false, kind: 'error', code: 'journal-start-failed', error: `ActionJournal start barrier failed; action not executed: ${String(error)}`, identity };
            }
        }
        let result;
        try {
            result = await slot.handler.execute(parsed.params, ctx, identity);
        }
        catch (error) {
            if (this.journal !== undefined && journalSession !== undefined) {
                try {
                    this.journal.recordOutcome(journalSession, identity, { phase: 'uncertain', ok: false, errorCode: 'handler-threw' });
                }
                catch { /* best-effort record after throw */ }
            }
            return { ok: false, kind: 'error', code: 'handler-error', error: error instanceof Error ? error.message : String(error), identity };
        }
        const resolvedProv = this.resolveProvenance !== undefined
            ? this.resolveProvenance(entry.legacyName, parsed.params, result.value, result.ok)
            : undefined;
        const peerContent = result.peerContent ?? resolvedProv?.peerContent ?? (entry.peerContent === 'remote-capable' ? true : entry.peerContent === 'outbound-body' ? true : false);
        const outboundBody = result.outboundBody ?? (result.presentationMeta?.a2aOutboundBody === true || resolvedProv?.outboundBody === true);
        if (this.journal !== undefined && journalSession !== undefined) {
            const outcomeFacts = {
                phase: 'settled',
                ok: result.ok,
                peerContent,
                ...(outboundBody ? { outboundBody: true } : {}),
                ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
            };
            try {
                this.journal.recordOutcome(journalSession, identity, outcomeFacts);
            }
            catch (error) {
                // B1 contract: if outcome persistence fails after execution, withhold body and do NOT auto-replay.
                return {
                    ok: false,
                    kind: 'error',
                    code: 'journal-outcome-failed',
                    error: `ActionJournal outcome barrier failed; result withheld without replay: ${String(error)}`,
                    identity,
                };
            }
        }
        const presentationMeta = {
            ...(result.presentationMeta ?? {}),
            a2aActionRef: {
                formatVersion: ACTION_IDENTITY_FORMAT_VERSION,
                dispatchContract: identity.dispatchContract,
                executionId: identity.executionId,
                capabilityId: identity.capabilityId,
                domain: identity.domain,
                action: identity.action,
            },
            a2aPeerContent: peerContent,
            ...(outboundBody ? { a2aOutboundBody: true } : {}),
        };
        if (!result.ok) {
            const value = result.value !== null && typeof result.value === 'object' && !Array.isArray(result.value)
                ? result.value
                : undefined;
            return {
                ok: false,
                kind: 'error',
                code: result.errorCode ?? 'action-failed',
                error: typeof result.value === 'string' ? result.value : JSON.stringify(result.value),
                ...(value !== undefined ? { value } : {}),
                presentationMeta,
                identity,
            };
        }
        return { ok: true, kind: 'action', identity, value: result.value, presentationMeta };
    }
}
/** Create an immutable host-owned credential-card binding directly from an audited `ActionIdentity` (or non-A2A tool name). */
export function credentialBindingFromIdentity(opts) {
    if (opts.identity !== undefined) {
        const resolved = opts.identity.kind === 'action' && opts.identity.capabilityId !== undefined && !isRootGrantRefusedName(opts.identity.capabilityId);
        return Object.freeze({
            formatVersion: ACTION_IDENTITY_FORMAT_VERSION,
            manifestRevision: opts.identity.manifestRevision,
            teamRef: opts.teamRef,
            authoritySession: opts.authoritySession,
            executorSession: opts.executorSession,
            traceRef: opts.traceRef,
            targetKind: resolved ? 'canonical-a2a' : 'unresolved',
            targetId: resolved ? opts.identity.capabilityId : undefined,
            policyScope: 'member',
        });
    }
    const native = opts.nativeToolName;
    if (typeof native !== 'string' || native === '' || isRootGrantRefusedName(native)) {
        return Object.freeze({
            formatVersion: ACTION_IDENTITY_FORMAT_VERSION,
            manifestRevision: A2A_MANIFEST_REVISION,
            teamRef: opts.teamRef,
            authoritySession: opts.authoritySession,
            executorSession: opts.executorSession,
            traceRef: opts.traceRef,
            targetKind: 'unresolved',
            targetId: undefined,
            policyScope: 'member',
        });
    }
    const mapped = resolveLegacyCapability(native);
    return Object.freeze({
        formatVersion: ACTION_IDENTITY_FORMAT_VERSION,
        manifestRevision: A2A_MANIFEST_REVISION,
        teamRef: opts.teamRef,
        authoritySession: opts.authoritySession,
        executorSession: opts.executorSession,
        traceRef: opts.traceRef,
        targetKind: mapped !== undefined ? 'canonical-a2a' : 'native-tool',
        targetId: mapped !== undefined ? mapped.capabilityId : native,
        policyScope: 'member',
    });
}
/**
 * Resolve the exact canonical block target for a credential card BLOCK action (#909 §2.3 B2).
 * Never falls back to root `a2a`, never guesses across ambiguous legacy names, and preserves `blockableTool` protection.
 */
export function resolveCredentialBlockTarget(opts) {
    const role = opts.role ?? 'member';
    if (opts.binding !== undefined) {
        if (opts.binding.formatVersion !== ACTION_IDENTITY_FORMAT_VERSION) {
            return { ok: false, blocked: false, code: 'ambiguous-target', error: 'unsupported credential binding formatVersion' };
        }
        if (opts.binding.teamRef !== opts.expectedTeamRef) {
            return { ok: false, blocked: false, code: 'team-mismatch', error: 'credential card binding belongs to another team' };
        }
        if (opts.binding.targetKind === 'unresolved' || opts.binding.targetId === undefined || isRootGrantRefusedName(opts.binding.targetId)) {
            return { ok: false, blocked: false, code: 'ambiguous-target', error: 'credential card has no unambiguous action target; confirm the specific action' };
        }
        if (!isCanonicalBlockable(role, opts.binding.targetId)) {
            return { ok: false, blocked: false, code: 'unblockable', error: `${opts.binding.targetId} cannot be blocked for ${role}` };
        }
        return { ok: true, capabilityId: opts.binding.targetId, targetKind: opts.binding.targetKind };
    }
    // Legacy card migration path: only allowed when a single exact non-root tool name is unambiguously known.
    const raw = opts.legacyToolName?.trim();
    if (raw === undefined || raw === '' || isRootGrantRefusedName(raw)) {
        return { ok: false, blocked: false, code: 'ambiguous-target', error: 'legacy card names no specific blockable tool (root a2a is never blocked)' };
    }
    const slash = raw.indexOf('/');
    const canonical = slash > 0
        ? resolveCanonicalAction(raw.slice(0, slash), raw.slice(slash + 1))
        : resolveLegacyCapability(raw);
    const targetId = canonical !== undefined ? canonical.capabilityId : raw;
    if (isRootGrantRefusedName(targetId) || !isCanonicalBlockable(role, targetId)) {
        return { ok: false, blocked: false, code: 'unblockable', error: `${targetId} cannot be blocked for ${role}` };
    }
    return { ok: true, capabilityId: targetId, targetKind: canonical !== undefined ? 'canonical-a2a' : 'native-tool' };
}
