import type { IncomingMessage } from 'node:http';
declare const ACTIONS: readonly ["state.read", "session.list", "session.report", "session.read", "session.files", "session.handed", "session.prompt", "session.owner-voice", "session.owner-deputy", "session.stop", "session.queue", "session.reset", "session.model", "member.accept", "team.read", "decision.decide", "deliverable.score", "lesson.read", "builder.read", "builder.request", "builder.review", "builder.withdraw"];
export declare const DESK_NAME_RE: RegExp;
export declare const DESK_ASK_PREFIX = "desk.ask:";
export type DeskAskAction = `${typeof DESK_ASK_PREFIX}${string}`;
export type OwnerAction = typeof ACTIONS[number] | DeskAskAction;
/** Whether an action string names a single reception desk (`desk.ask:<name>`). */
export declare function isDeskAskScope(value: unknown): value is DeskAskAction;
/** Whether a delegate scope is strictly a single reception-desk scope (`['desk.ask:<name>']`). */
export declare function isDeskOnlyScope(scope: readonly OwnerAction[] | undefined): scope is readonly [DeskAskAction];
/** Whether an HTTP request targets a reception-desk route (`/desk/ask` or `/desk/talk`). */
export declare function isDeskRoute(req: Partial<Pick<IncomingMessage, 'method' | 'url'>>): boolean;
/** Read-only view of all mapped owner-scope routes (`METHOD /path` -> `OwnerAction`), shared with tests so new routes are automatically covered. */
export declare const OWNER_SCOPE_ROUTES: ReadonlyMap<string, OwnerAction>;
/** Omission retains legacy authority. An invalid present scope must fail closed. A `desk.ask:<name>` scope stands alone for that one desk only. */
export declare function validOwnerScope(value: unknown): value is readonly OwnerAction[];
/** The actions that open a route's door: one, or any of those the body may ask for; none for an unmapped route. */
export declare function ownerRouteActions(req: Partial<Pick<IncomingMessage, 'method' | 'url'>>): readonly OwnerAction[];
/** The action a builder POST body asks for; undefined for an action the face does not serve (it answers 400). */
export declare function builderBodyAction(action: unknown): OwnerAction | undefined;
/** Match the literal HTTP method and path. A query cannot change the action. */
export declare function ownerRouteAction(req: Partial<Pick<IncomingMessage, 'method' | 'url'>>): OwnerAction | undefined;
export declare const scopeRefusal: {
    readonly ok: false;
    readonly status: 403;
    readonly code: "owner-delegate-scope";
    readonly error: "此操作不在属主委托的动作范围内。";
};
export declare const ON_BEHALF_OF_HEADER = "x-dsh-on-behalf-of";
export interface OnBehalfOf {
    readonly id: string;
    readonly name: string;
}
/** Somebody's number and name, without what would not show in them; null when one of them is missing or too long. */
export declare function personIn(value: Partial<Record<keyof OnBehalfOf, unknown>> | null): OnBehalfOf | null;
/** An agent's number and name, for the line that says it speaks: also without what would end that line, or the quotes around the name in it. */
export declare function agentIn(value: Partial<Record<keyof OnBehalfOf, unknown>> | null): OnBehalfOf | null;
/** Stands before the words of an agent that the owner lets speak to a session, as its session reads them. */
export declare const agentLead: (name: string) => string;
/** Decode a delegate's declared attribution. This value has no authorization effect. */
export declare function readOnBehalfOf(raw: string | string[] | undefined): OnBehalfOf | undefined | null;
/** The number a request brings, under which it is done once however often it is sent. */
export declare const OWNER_REQUEST_ID: RegExp;
/** Whose words a prompt brings: the owner's own (optionally via a named deputy), those of a colleague, or an agent's that speaks for somebody. */
export interface Speaker extends Partial<OnBehalfOf> {
    readonly kind: 'owner' | 'colleague' | 'agent';
    readonly via?: OnBehalfOf;
}
/** Who speaks, as a request or a message's source says it. An agent may stay without a number and a name, a person may not; `via` stands only on `owner`. Undefined when nobody is named, null when it cannot be read. */
export declare function readSpeaker(raw: unknown): Speaker | undefined | null;
export {};
