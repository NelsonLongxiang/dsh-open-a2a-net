/**
 * docs/design/superagent-builder.md TB5: the built-in rule templates (规则模板) the team builder starts a draft from. Text
 * only — not job templates (岗位模板, #626 W4), which carry a preset, a model and a checkout.
 *
 * Distilled from teams that ran (owner 2026-11-13: not invented): the ops team on the test host (its router rule
 * `ops-doc-check`, and its members' repository split between dsh-open-a2a-net and agent-atelier), the market-trial team
 * (`market-dispatch`, `market-rework`), a root team's children (`root-dispatch`), and the member card's own line on work
 * that does not fit. The members' own intake texts of that run were not kept, so the member templates come from the
 * repository split and the card line. Lessons kept: a rule never asks a session to parse a request's header or dispatch
 * line (#627/#629: the host reads `[A2A dispatch]` and rework returns itself), and a rule says what to take, not how the
 * host routes.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/rule-templates
 */
export interface RuleTemplate {
    readonly id: string;
    /** Which rule set it fills: the router's intake rules, the dispatch text, or a member's intake rules. */
    readonly scope: 'team' | 'dispatch' | 'member';
    readonly title: string;
    /** Where it comes from, so the owner can see it was used before. */
    readonly source: string;
    /** For `team` and `member`: rules; for `dispatch`: one text. `<…>` marks what the builder fills in with the owner. */
    readonly rules?: ReadonlyArray<{
        readonly name: string;
        readonly text: string;
    }>;
    readonly text?: string;
}
export declare const RULE_TEMPLATES: readonly RuleTemplate[];
