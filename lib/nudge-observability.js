export function safeObservationCode(error, fallback) {
    let code;
    try {
        code = error?.code;
    }
    catch {
        return fallback;
    }
    return typeof code === 'string' && ['EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'ENOENT', 'EIO', 'EROFS', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ABORT_ERR'].includes(code) ? code : fallback;
}
export class NudgeObservability {
    warn;
    now;
    value = { queued: 0, unavailable: 0, failed: 0 };
    constructor(warn, now = Date.now) {
        this.warn = warn;
        this.now = now;
    }
    snapshot() { return { ...this.value }; }
    note(result, team, ref, error) {
        this.value[result]++;
        this.value.lastAt = this.now();
        if (result === 'queued') {
            delete this.value.lastError;
            return;
        }
        const code = result === 'unavailable' ? 'PROMPT_UNAVAILABLE' : safeObservationCode(error, 'NUDGE_QUEUE_FAILED');
        this.value.lastError = code;
        try {
            this.warn('a2a: nudge escalation ' + result + ' team=' + team.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 256) + ' nudgeRef=' + ref + ' code=' + code);
        }
        catch { /* Observation must not affect delivery. */ }
    }
}
