/**
 * superagent: the team's health reminders (docs/design/superagent-reliability.md, R7).
 *
 * The host looks at its health every 15 minutes. A problem that is new raises one decision card (P2: 去处理 or 先忽略
 * 24 小时); the same problem while it lasts raises nothing more, a problem that goes away takes its undecided card back,
 * and a decision holds the reminder off (24 h for 忽略, an hour otherwise). The boot grace period raises nothing.
 * receipt-unsettled is the exception: after one successful delivery, unchanged repeats are only recorded.
 * Each team's host keeps its own reminders. The card carries its problem's key in `reason`, so a restart rebuilds the
 * pairing from the open cards and a problem that went away while the host was down still takes its card back.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/health-reminders
 */
import { createHash } from 'node:crypto';
/** How often the host looks (reliability R7: 对照上游的每小时,这里 15 分钟). */
export const HEALTH_TICK_MS = 15 * 60_000;
/** How long a decided hold-off lasts: a day for 先忽略, an hour otherwise. */
export const HOLD_IGNORE_MS = 24 * 3_600_000, HOLD_OTHER_MS = 3_600_000;
/**
 * How long the observer has to act on a health problem before it reaches the owner (workbench-market 18 §八: the same
 * one-hour quiet period as the health check).
 */
export const OBSERVER_SILENCE_MS = 3_600_000;
/** The token an observer's request or card carries so the host can see it acted on one problem. */
export const healthToken = (key) => `[健康 ${key}]`;
/** What the observer is told about a problem it sees first. */
export const observerNotice = (problem, key) => `[superagent health] 健康自检：${problemText(problem)}。宿主先交给你（观察者），${problem.code === 'receipt-unsettled' ? '相同告警后续仅记录，不再重复通知或自动升级属主；状态或内容变化后再通知。' : '一小时内没有处理就直接交属主。'}处理指：针对它开一张单（a2a_ticket_request），或提一张决策卡（a2a_decision_propose），正文里写上 ${healthToken(key)}；只读或只在会话里说过都不算。`;
/** Outbound/review task id of a `receipt-unsettled` problem (#1022). */
export const receiptUnsettledTask = (problem) => problem.task ?? (/task\s+([^\s：:]+)/.exec(problem.detail ?? '')?.[1] ?? '');
/** Content digest of a `receipt-unsettled` alert for deduplication (#1022). */
export const receiptUnsettledDigest = (problem) => createHash('sha256').update(`${problem.title ?? ''}\0${problem.detail ?? ''}`).digest('hex').slice(0, 16);
/** Deduplication key = (ticketId, outbound task id, alert code, content digest) (#1022). */
export const receiptUnsettledDedupKey = (problem) => `${problem.ticketId ?? ''}|${receiptUnsettledTask(problem)}|${problem.code}|${receiptUnsettledDigest(problem)}`;
/** The problems a reminder card is about, one key each. */
export const problemKey = (problem) => problem.code === 'extra-tool-unresolved'
    ? `${problem.code}:${problem.reason ?? ''}:${problem.title ?? ''}`
    : problem.code === 'tickets-queued'
        // One card per thing the tickets wait for: the oldest ticket in the group changes as tickets launch, the member does not.
        ? `${problem.code}:${problem.reason ?? ''}:${problem.session ?? problem.repo ?? ''}`
        : problem.code === 'receipt-unsettled' && receiptUnsettledTask(problem) !== ''
            ? `${problem.code}:${problem.ticketId ?? ''}:${receiptUnsettledTask(problem)}`
            : problem.code === 'origin-claim-unbound-window-hit'
                ? problem.code
                : problem.code === 'host-package-version-mismatch'
                    ? `${problem.code}:${problem.reason ?? ''}`
                    : problem.code === 'session-log-total-oversized'
                        ? problem.code
                        : problem.code === 'orphan-subprocess-scopes'
                            ? `${problem.code}:${problem.title ?? ''}`
                            // Old tools' one host row (#1538) and the row for tools with no code-mode API (`member-code-mode-off:`) differ in cause and
                            // remedy: a card or hold on one must not stand for the other (review of #1538, S1).
                            : problem.code === 'member-code-mode-off' && problem.reason === 'tools-row-mode'
                                ? `${problem.code}:${problem.reason}`
                                : `${problem.code}:${problem.session ?? problem.ticketId ?? problem.title ?? ''}`;
/** Why queued tickets wait, as a person reads it (field report 2026-11-19). */
export function queuedText(problem, name = s => s) {
    const who = problem.session !== undefined ? name(problem.session) : '';
    const waits = problem.reason === 'member-busy' ? `在等成员 ${who}，它手上的工单没结束；可让总工用 superagent_assign 改派给空闲成员`
        : problem.reason === 'member-absent' ? `在等成员 ${who}，它已不在团队里；请总工改派`
            : problem.reason === 'no-repo-member' ? `只能派给负责仓库 ${problem.repo ?? ''} 的成员，团队里没有这样的成员；在设置里给成员填仓库，或请总工改派`
                : problem.reason === 'repo-busy' ? `只能派给负责仓库 ${problem.repo ?? ''} 的成员，他们都在忙`
                    : problem.reason === 'delivery-refused' ? `派给成员 ${who} 时被拒绝，还在重试；看看这个成员的会话或它所在主机是否接收，或请总工改派`
                        : problem.reason === 'launch-stalled' ? '有空闲成员，但这些工单一直没派出去，原因不明；可请总工改派，或查看主机日志'
                            : problem.reason === 'all-excluded' ? `可派的成员都被排除了：属主在凭据访问审计卡上把这项工作从 ${who} 手上停掉，宿主不会再派给它；请给团队加成员，或手动处理这张工单`
                                : problem.reason === 'at-cap' ? '团队已到同时运行的上限'
                                    : '所有成员都在忙';
    return `${String(problem.count ?? 1)} 张工单排队超过 ${String(problem.minutes ?? 0)} 分钟（最久的是「${problem.title ?? problem.ticketId ?? ''}」）：${waits}`;
}
/** What a problem's card says, in the words the health banner already uses (no internal codes). */
/** The member a problem is about: its seat name or title when the host has one, else the session id. */
/** The longest member name a health problem shows: the banner's `detail` is cut at the same length. */
export const NAME_MAX = 120;
/**
 * A member's name as it is shown (follow-up of the #846 review): the name comes from the session's own metadata and was printed
 * as it is. Only the display changes, never the problem's key (that is the session id). An empty result means "no name".
 */
export const cleanName = (name) => {
    if (name === undefined)
        return undefined;
    // Line breaks and tabs become one space; other control characters, bidirectional controls and invisible marks are dropped.
    // The joiners U+200C and U+200D stay: composite emoji (a family) and several scripts (Persian) need them. Tag characters
    // (U+E0000..) stay too: subdivision-flag emoji are made of them, and a name comes from the session's own metadata.
    // eslint-disable-next-line no-control-regex
    const clean = name.replace(/[\n\r\t\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '').replace(/ {2,}/g, ' ').trim();
    if (clean === '')
        return undefined;
    const chars = Array.from(clean);
    return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : clean;
};
const whoOf = (problem) => cleanName(problem.name) ?? problem.session ?? '';
export const problemText = (problem) => problem.code === 'router-not-loaded' ? `总工会话 ${whoOf(problem)} 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），需求送不到它：让它重新入网，或给团队换一个总工`
    : problem.code === 'receipt-unsettled' ? `工单「${problem.title ?? ''}」收到的回执（${problem.detail ?? ''}）没有被网络台账正向结算，没有写进工单；请求仍在等待结果，请人工查看`
        : problem.code === 'outbound-note-pending' ? `工单「${problem.title ?? ''}」对外请求（${problem.detail ?? ''}）的回执已收到并保存，但写进工单的备注还没写成，系统会继续重试`
            : problem.code === 'outbound-note-ticket-ended' ? `工单「${problem.title ?? ''}」已结束后才收到对外请求（${problem.detail ?? ''}）的回执：没有重开工单，也不会重发原请求，回执已保存，请人工查看`
                : problem.code === 'reply-undelivered' ? `给 ${whoOf(problem)} 的 ${String(problem.count ?? 1)} 条请求回复尚未送达${problem.title !== undefined ? `（含「${problem.title}」）` : ''}，会话未加载或远端未接收，系统会继续重试`
                    : problem.code === 'decision-push-refused' ? `决策卡 ${problem.title ?? ''} 没有推到市场：${problem.detail ?? ''}；市场上这张卡会停在原来的状态，请在本机工作台上处理`
                        : problem.code === 'origin-claim-unbound-window-hit' ? `OriginClaim 未绑定过渡窗（originClaimUnboundWindow）已命中 ${String(problem.count ?? 1)} 次${problem.detail !== undefined ? `（${problem.detail}）` : ''}；关窗前请定位并清理仍走 v1 未绑定签名的调用方`
                            : problem.code === 'host-package-version-mismatch' ? `宿主包 ${problem.title ?? '@deepseek-ai/dsh'} 启动位置的磁盘版本与运行中宿主不一致（${problem.detail ?? ''}），可能导致 run_code 报 bootstrap protocol mismatch；只读检测不会自动回装，请按回装命令对齐版本`
                                : problem.code === 'member-code-mode-off' && problem.reason === 'native-tools' ? `成员会话 ${whoOf(problem)} 最近一次请求用的是原生工具（${problem.detail ?? ''}），而它的预设本该带 code mode。原因看宿主日志里以 superagent: 开头的警告（optional PTC activation skipped、waiting for a compatible provider 等），见 docs/design/superagent-ptc-activation.md；它下一次请求带上 run_code 后，这一行自动消失`
                                    : problem.code === 'member-code-mode-off' && problem.reason === 'tools-row-mode' ? `本团队 ${String(problem.count ?? 1)} 个预设本该带 code mode 的席位，最近一次请求用的是原生工具（${problem.detail ?? ''}）。这一版宿主（DSH 0.2.1）的工具按宿主配置里 tools 行的 mode 给所有会话呈现工具，默认是 native。推荐换到 DSH 0.2.2 或 0.3.0：本插件在那里只给成员、办公模式成员和观察者开 code mode，宿主要有相容的 PTC runtime。tools 行设成 ptc 会让总工、组队顾问在内的所有会话都换成 code mode，没有 PTC runtime 时这些会话建不出请求。见 docs/design/superagent-ptc-activation.md；这些席位下一次请求都带上 run_code 后，这一行自动消失`
                                        : problem.code === 'member-code-mode-off' ? `团队席位用的是原生工具，code mode 没开：宿主的工具服务没有本插件认得的 code mode 接口（${problem.detail ?? ''}）。换装支持这一版宿主的 a2a-net，或换回本插件支持的宿主（DSH 0.2.2 的 setExecutor、0.3.0 的 setRoot，见 docs/guides/a2a-ptc.md）`
                                            : problem.code === 'session-log-oversized' ? `会话 ${whoOf(problem)} 日志过大（${problem.detail ?? `${String(problem.count ?? 0)} MiB`}），长期加载会推高宿主 V8 堆内存并引发 OOM`
                                                : problem.code === 'session-log-total-oversized' ? `宿主已加载会话日志总量过高（${problem.detail ?? `${String(problem.count ?? 0)} MiB`}），多个中型长活会话叠加会推高宿主 V8 堆内存并引发 OOM`
                                                    : problem.code === 'orphan-subprocess-scopes' ? `已退出的宿主 ${problem.title ?? ''} 遗留了 ${String(problem.count ?? 0)} 个 run_code 子进程 scope（${problem.detail ?? ''}）；只读检测不会自动清理，请确认无会话在用后人工处理`
                                                        : problem.code === 'router-turn-failed' ? `总工会话 ${whoOf(problem)} 上一回合失败（${problem.detail ?? '未知原因'}），需求在等它判断；常见原因是模型额度用完或服务中断`
                                                            : problem.code === 'mcp-no-seat' ? `团队 MCP 服务器 ${problem.title ?? ''} 还用不了：团队里还没有带席位 id 的成员，市场只给名册里的席位发令牌`
                                                                : problem.code === 'mcp-token-unavailable' ? `团队 MCP 服务器 ${problem.title ?? ''} 换不到席位令牌，成员对它的调用会失败：${problem.detail ?? ''}`
                                                                    : problem.code === 'extra-tool-unresolved' ? (problem.reason === 'tool-registry-unavailable' ? `extraTools 工具 ${problem.title ?? ''} 尚未确认生效：宿主工具注册表不可用（${problem.detail ?? ''}）；请核对宿主工具发现并重新读取团队状态，不据此判断 MCP 配置或连接状态`
                                                                        : problem.reason === 'mcp-server-unregistered' ? `extraTools 引用的 MCP 服务器 ${problem.title ?? ''} 没有已注册工具（${problem.detail ?? ''}）；配置与连接状态未知，请核对本机 DSH MCP 配置（cordis.yml / MCP 连接器）及工具发现状态`
                                                                            : problem.reason === 'team-mcp-server-missing' ? `extraTools 引用了未配置的团队 MCP 服务器 ${(problem.title ?? '').replace(/^team:/, '')}（${problem.detail ?? ''}）；请在团队设置的 mcp 列表添加该服务器，或改用已注册的公开工具名`
                                                                                : problem.reason === 'not-in-session-scope' ? `extraTools 工具 ${problem.title ?? ''} 已注册但不在成员会话作用域（${problem.detail ?? ''}）；请核对会话工具绑定`
                                                                                    : problem.reason === 'session-scope-unknown' ? `extraTools 工具 ${problem.title ?? ''} 的会话作用域未知，尚未确认为生效（${problem.detail ?? ''}）；请加载会话后核验`
                                                                                        : problem.reason === 'not-grantable' || problem.reason === 'blocked-by-policy' ? `extraTools 工具 ${problem.title ?? ''} 被现有角色或团队策略拒绝（${problem.detail ?? ''}）；请核对配置中的工具名`
                                                                                            : `extraTools 中的工具 ${problem.title ?? ''} 未在宿主注册（${problem.detail ?? ''}）；请核对已注册的工具公开名`)
                                                                        : problem.code === 'member-not-loaded' ? `成员会话 ${whoOf(problem)} 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），工单派不给它：让它重新入网，或请总工改派`
                                                                            : problem.code === 'member-wake-refused' ? `会话 ${whoOf(problem)} 睡着，来活时唤醒失败（${problem.detail ?? ''}），它的活可能还在等。失败 10 分钟后的下一次交接会再试：内存类原因要等宿主内存回落，单是它的日志就超过上限的，要请属主调大 wakeMemoryBudgetMiB 或宿主的堆；派给成员的活，也可以请总工改派给已加载的成员`
                                                                                : problem.code === 'ticket-orphaned' ? `工单「${problem.title ?? problem.ticketId ?? ''}」没有持票席：最近一次派单还在进行，却没有成员在做`
                                                                                    : problem.code === 'ticket-quiet' ? `工单「${problem.title ?? problem.ticketId ?? ''}」已经 ${String(problem.minutes ?? 0)} 分钟没有动静`
                                                                                        : problem.code === 'tickets-queued' ? queuedText(problem, session => cleanName(problem.name) ?? session)
                                                                                            : problem.code === 'session-wait-overdue' ? `成员会话 ${whoOf(problem)} 登记的等待已过期限（${problem.detail ?? ''}，已过 ${String(problem.minutes ?? 0)} 分钟），还没有被叫醒；工单「${problem.title ?? problem.ticketId ?? ''}」`
                                                                                                : problem.code === 'session-orphan-stop' ? `成员会话 ${whoOf(problem)} 上一次停下是孤儿停（没做完，也没登记任何会叫它回来的东西）；工单「${problem.title ?? problem.ticketId ?? ''}」`
                                                                                                    : problem.code === 'session-no-selfcheck' ? `成员会话 ${whoOf(problem)} 持单 ${String(problem.minutes ?? 0)} 分钟，一条收尾自查记录都没有（可能出错、中断或没加载）；工单「${problem.title ?? problem.ticketId ?? ''}」`
                                                                                                        : problem.code === 'deliverable-conflict' ? `拆分工单「${problem.title ?? problem.ticketId ?? ''}」的各子单声明的交付在结果、收件方或成员上不一致（${problem.detail ?? ''}），要总工整合：总工用 superagent_reply 发最终结果（purpose 为 result，带这张工单的 ticket_id 和整合后的 deliverable）；各子单出自同一成员时，交付表记下整合后的交付`
                                                                                                            + (problem.archiveAt === undefined ? '' : `。父单结束满保留期（superagentStateKeepDays，默认 2 天）后会归档，约 ${problem.archiveAt.slice(0, 16).replace('T', ' ')} UTC 起，整合要在这之前做`)
                                                                                                            : problem.ticketId !== undefined ? `问题 ${problem.code}（工单「${problem.title ?? problem.ticketId}」）`
                                                                                                                : `问题 ${problem.code}`;
/**
 * What a team raises and takes back, as its health changes.
 */
export class HealthReminders {
    raise;
    takeBack;
    openCards;
    at;
    observer;
    dedup;
    holdStore;
    open = new Map();
    held = new Map();
    /** Problems the observer was told about and has not acted on yet; kept through `observer.persist` across restarts. */
    pending = new Map();
    /** #1022: delivered `receipt-unsettled` alerts keyed by problemKey, storing their dedupKey + duplicate count. */
    deliveredDedup = new Map();
    loaded = false;
    constructor(raise, takeBack, openCards, at, observer, dedup, holdStore) {
        this.raise = raise;
        this.takeBack = takeBack;
        this.openCards = openCards;
        this.at = at;
        this.observer = observer;
        this.dedup = dedup;
        this.holdStore = holdStore;
    }
    /** Eagerly load persisted observer/dedup/hold state on host start so upgrade-bootstrapped holds are persisted immediately (#1410). */
    hydrate() {
        this.load();
    }
    /** One look: rebuild the pairing from the open cards, take back what went away, raise cards for what is new. */
    /** Read the kept observer hours, dedup rows, and hold-off windows once; a broken store starts empty rather than failing the look. */
    load() {
        if (this.loaded)
            return;
        this.loaded = true;
        try {
            for (const row of this.observer?.persist?.load() ?? []) {
                if (typeof row.key === 'string' && typeof row.observer === 'string' && Number.isFinite(row.since))
                    this.pending.set(row.key, { observer: row.observer, since: row.since });
            }
        }
        catch { /* start empty */ }
        try {
            for (const row of this.dedup?.persist?.load() ?? []) {
                if (typeof row.key === 'string' && typeof row.dedupKey === 'string' && typeof row.code === 'string' && Number.isFinite(row.firstDeliveredAt) && Number.isFinite(row.duplicates) && Number.isFinite(row.lastSeenAt)) {
                    this.deliveredDedup.set(row.key, {
                        key: row.key,
                        dedupKey: row.dedupKey,
                        ticketId: typeof row.ticketId === 'string' ? row.ticketId : '',
                        task: typeof row.task === 'string' ? row.task : '',
                        code: row.code,
                        firstDeliveredAt: row.firstDeliveredAt,
                        duplicates: row.duplicates,
                        lastSeenAt: row.lastSeenAt,
                    });
                }
            }
        }
        catch { /* start empty */ }
        try {
            for (const row of this.holdStore?.persist?.load() ?? []) {
                if (typeof row.key === 'string' && row.key !== '' && Number.isFinite(row.until)) {
                    const prev = this.held.get(row.key);
                    if (prev === undefined || row.until > prev.until)
                        this.held.set(row.key, { until: row.until });
                }
            }
        }
        catch { /* start empty */ }
    }
    /** Keep the observer hours; a failed write leaves them in memory for this run. */
    save() {
        try {
            this.observer?.persist?.save(this.observerHolds());
        }
        catch { /* memory still holds them */ }
    }
    /** Keep the deduplicated `receipt-unsettled` records; a failed write leaves them in memory for this run. */
    saveDedup() {
        try {
            this.dedup?.persist?.save(this.dedupRecords());
        }
        catch { /* memory still holds them */ }
    }
    /** Keep decided/observer-acted hold-off windows across restarts (#1410); a failed write leaves them in memory for this run. */
    saveHolds() {
        try {
            this.holdStore?.persist?.save(this.activeHolds());
        }
        catch { /* memory still holds them */ }
    }
    tick(problems, now) {
        this.load();
        const before = JSON.stringify(this.observerHolds());
        const beforeDedup = JSON.stringify(this.dedupRecords());
        const beforeHolds = JSON.stringify(this.activeHolds());
        for (const [key, hold] of [...this.held])
            if (now >= hold.until)
                this.held.delete(key);
        // A restart empties the map: the open cards say which problems still have a card (the key rides in reason).
        if (this.open.size === 0)
            for (const card of this.openCards())
                if (card.reason !== undefined)
                    this.open.set(card.reason, card.id);
        const keys = new Set(problems.map(problemKey));
        for (const [key, cardId] of [...this.open]) {
            if (keys.has(key))
                continue;
            this.takeBack(cardId);
            this.open.delete(key);
            this.held.delete(key);
        }
        for (const key of [...this.pending.keys()])
            if (!keys.has(key))
                this.pending.delete(key);
        for (const key of [...this.deliveredDedup.keys()])
            if (!keys.has(key))
                this.deliveredDedup.delete(key);
        for (const problem of problems) {
            const key = problemKey(problem);
            const isReceiptUnsettled = problem.code === 'receipt-unsettled';
            const dedupKey = isReceiptUnsettled ? receiptUnsettledDedupKey(problem) : undefined;
            if (isReceiptUnsettled && dedupKey !== undefined) {
                const prev = this.deliveredDedup.get(key);
                if (prev !== undefined) {
                    if (prev.dedupKey === dedupKey) {
                        const updated = { ...prev, duplicates: prev.duplicates + 1, lastSeenAt: now };
                        this.deliveredDedup.set(key, updated);
                        this.dedup?.onDuplicate?.(updated);
                        continue;
                    }
                    // Content or status changed: clear old dedup/hold/open card so the updated alert is delivered normally.
                    this.deliveredDedup.delete(key);
                    this.held.delete(key);
                    this.pending.delete(key);
                    const oldCard = this.open.get(key);
                    if (oldCard !== undefined) {
                        this.takeBack(oldCard);
                        this.open.delete(key);
                    }
                }
            }
            if (this.open.has(key))
                continue;
            const hold = this.held.get(key);
            if (hold !== undefined && now < hold.until)
                continue;
            this.held.delete(key);
            // R7a: the observer sees it first; the owner gets it when there is none, it is not loaded, or it did not act in time.
            const told = this.pending.get(key);
            let observer;
            let why = '';
            try {
                observer = this.observer?.pick(problem);
            }
            catch {
                why = '（观察者状态无法读取，转交属主）';
            }
            if (told !== undefined) {
                if (observer === told.observer && now - told.since < OBSERVER_SILENCE_MS)
                    continue;
                this.pending.delete(key);
                why ||= observer === told.observer ? '（观察者一小时内没有处理）' : '（观察者会话没有加载）';
            }
            else if (observer !== undefined) {
                if (isReceiptUnsettled && dedupKey !== undefined) {
                    let delivered = false;
                    try {
                        delivered = this.observer.tell(observer, observerNotice(problem, key)) === true;
                    }
                    catch {
                        why = '（观察者通知交付未确认，转交属主）';
                    }
                    if (delivered) {
                        this.deliveredDedup.set(key, {
                            key,
                            dedupKey,
                            ticketId: problem.ticketId ?? '',
                            task: receiptUnsettledTask(problem),
                            code: problem.code,
                            firstDeliveredAt: now,
                            duplicates: 0,
                            lastSeenAt: now,
                        });
                        continue;
                    }
                    why ||= '（观察者通知未送达，转交属主）';
                }
                else {
                    // Reserve before the callback: an observer that acts synchronously must not lose that accepted action.
                    const reservation = { observer, since: now };
                    this.pending.set(key, reservation);
                    let delivered = false;
                    try {
                        delivered = this.observer.tell(observer, observerNotice(problem, key)) === true;
                    }
                    catch {
                        why = '（观察者通知交付未确认，转交属主）';
                    }
                    if (delivered)
                        continue;
                    if (this.pending.get(key) === reservation)
                        this.pending.delete(key);
                    why ||= '（观察者通知未送达，转交属主）';
                }
            }
            const cardId = this.raise(`健康自检：${problemText(problem)}。${why}`, key, this.at());
            if (cardId !== undefined) {
                this.open.set(key, cardId);
                if (isReceiptUnsettled && dedupKey !== undefined) {
                    this.deliveredDedup.set(key, {
                        key,
                        dedupKey,
                        ticketId: problem.ticketId ?? '',
                        task: receiptUnsettledTask(problem),
                        code: problem.code,
                        firstDeliveredAt: now,
                        duplicates: 0,
                        lastSeenAt: now,
                    });
                }
            }
        }
        if (JSON.stringify(this.observerHolds()) !== before)
            this.save();
        if (JSON.stringify(this.dedupRecords()) !== beforeDedup)
            this.saveDedup();
        if (JSON.stringify(this.activeHolds()) !== beforeHolds)
            this.saveHolds();
    }
    /** Deduplicated `receipt-unsettled` alert records, for state inspection and tests (#1022). */
    dedupRecords() { return [...this.deliveredDedup.values()]; }
    /** Active decided/observer-acted hold-off windows, for persistence and tests (#1410). */
    activeHolds() { return [...this.held].map(([key, hold]) => ({ key, until: hold.until })); }
    /**
     * The observer filed a request or raised a card (R7a): each problem it was told about whose token the text carries is
     * handled, and held off for an hour like a decided card; if it lasts, the observer is told again.
     */
    observerActed(observer, text, at) {
        this.load();
        let changed = false;
        for (const [key, told] of [...this.pending]) {
            if (told.observer !== observer || !text.includes(healthToken(key)))
                continue;
            this.pending.delete(key);
            this.held.set(key, { until: at + HOLD_OTHER_MS });
            changed = true;
        }
        if (changed) {
            this.save();
            this.saveHolds();
        }
    }
    /** The problems the observer holds now, for the state and tests. */
    observerHolds() { return [...this.pending].map(([key, told]) => ({ key, ...told })); }
    /** The owner decided a reminder: hold its problem off, a day for 忽略, an hour otherwise; persists across restarts (#1410). */
    decided(cardId, chosen, at, fallbackKey) {
        this.load();
        if (this.open.size === 0)
            for (const card of this.openCards())
                if (card.reason !== undefined)
                    this.open.set(card.reason, card.id);
        let matchedKey;
        for (const [key, id] of [...this.open]) {
            if (id !== cardId)
                continue;
            this.open.delete(key);
            matchedKey = key;
            break;
        }
        const key = matchedKey ?? (fallbackKey !== undefined && fallbackKey !== '' ? fallbackKey : undefined);
        if (key === undefined)
            return;
        if (this.pending.delete(key))
            this.save();
        this.held.set(key, { until: at + (chosen.includes('忽略') ? HOLD_IGNORE_MS : HOLD_OTHER_MS) });
        this.saveHolds();
    }
}
