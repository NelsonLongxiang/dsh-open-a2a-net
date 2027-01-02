export interface Localized {
    zh: string;
    en: string;
}
export interface ThreadRef {
    source: string;
    id: string;
}
export interface ChannelRef {
    source: string;
    thread: string;
    address: Record<string, string>;
}
/** One message of the mailbox as superagent takes it in; `text` and `meta` are untrusted data. */
export interface Trigger {
    id: string;
    source: string;
    threads: ThreadRef[];
    actor: {
        source: string;
        id: string;
    };
    human: boolean;
    addressed?: 'mention' | 'direct';
    at: string;
    text: string;
    channel?: ChannelRef;
    url?: string;
    meta: Record<string, unknown>;
}
export type ScopeResult = {
    listened: true;
    observed: boolean;
    row?: string;
} | {
    listened: false;
    reason: string;
};
export interface OutboundMessage {
    id: string;
    channel: ChannelRef;
    text: string;
    kind: 'acknowledgement' | 'reply' | 'notice';
    ticketId?: string;
}
export type ReceiveResult = 'stored' | 'duplicate' | 'filtered';
export interface Commands {
    withSignal(signal?: AbortSignal): Commands;
    run(program: string, args: string[], cwd?: string): Promise<string>;
}
/** Only the codes the a2a Source reports with. */
export type HealthCode = 'setupPending' | 'sourceOff' | 'pollFailures';
export interface Health {
    state: 'starting' | 'ready' | 'paused' | 'error';
    detail: string;
    at?: string;
    code?: HealthCode;
    values?: Record<string, string>;
}
export interface SchemaLike<T> {
    parse(value: unknown): T;
    safeParse(value: unknown): {
        success: true;
        data: T;
    } | {
        success: false;
    };
}
export type FieldSpec = {
    key: string;
    label: Localized;
    advanced?: true;
    type: 'number';
    min: number;
    max: number;
} | {
    key: string;
    label: Localized;
    advanced?: true;
    type: 'select';
    options: {
        value: string;
        label: Localized;
    }[];
} | {
    key: string;
    label: Localized;
    type: 'rows';
    columns: {
        key: string;
        label: Localized;
        type: 'text';
        optional?: boolean;
    }[];
};
export interface ContextMessage {
    id: string;
    from: string;
    at: string;
    text: string;
    bot?: true;
}
export interface ContextPart {
    messages: ContextMessage[];
    next?: string;
    body: Record<string, unknown>;
}
/** How a ticket ended (upstream TicketOutcome / TicketEndBy); the a2a Source maps it to a receipt outcome (p3 design P3-6). */
export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped';
export type TicketEndBy = 'executor' | 'human';
/** The part of a ticket the a2a Source reads: whether and how it ended. */
export interface TicketView {
    id: string;
    ended?: {
        at: string;
        by: TicketEndBy;
        outcome: TicketOutcome;
        reason?: string;
    };
    /** The ticket's open question for a person; its reply's message id is key('attention-reply', attention.id). */
    attention?: {
        id: string;
    };
}
/** What the a2a Source uses of the context superagent hands a Source plugin. */
export interface SourceContext {
    readonly commands: Commands;
    readonly ready: Promise<void>;
    configured(): boolean;
    config<C extends Record<string, unknown>>(kind: string): C | undefined;
    receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>;
    state: {
        get<V>(key: string): V | undefined;
        set<V>(key: string, value: V | undefined): void;
    };
    threads: {
        describe(key: string, description: {
            label?: string;
            url?: string;
        }): void;
    };
    tickets: {
        get(id: string): TicketView | undefined;
    };
    report(entry: string, health: Health): void;
}
/** What the a2a Source uses of superagent's host service (`orchestrator`). */
export interface SourceHost {
    readonly sources: {
        register<C extends Record<string, unknown>>(kind: SourceKind<C>): () => void;
    };
    context(kind: {
        kind: string;
        health: readonly string[];
    }): SourceContext;
}
/** The kind descriptor the a2a Source registers. */
export interface SourceKind<C extends Record<string, unknown>> {
    kind: string;
    title: Localized;
    description: Localized;
    schema: SchemaLike<C>;
    fields: FieldSpec[];
    health: string[];
    scope(input: {
        meta: Record<string, unknown>;
    }, config: C): ScopeResult;
    channel: {
        allowed(address: Record<string, string>, config: C): boolean;
        send(host: {
            commands: Commands;
        }, message: OutboundMessage): Promise<'sent' | 'gone'>;
        link(address: Record<string, string>, links: unknown): {
            url: string;
            label: Localized;
        };
    };
    threadContext: {
        messageId(trigger: Trigger): string;
        read(commands: Commands, trigger: Trigger, part: 'thread' | 'root' | 'parent', cursor: string | undefined, config: C): Promise<ContextPart>;
    };
    policy: {
        schema: SchemaLike<Record<string, unknown> & {
            allowed: {
                id: string;
                name?: string;
            }[];
        }>;
        fields: FieldSpec[];
        explicit: Localized;
        rows(config: Record<string, unknown>): {
            id: string;
            label: string;
            note: Localized;
            cells: {
                listedUnaddressed: boolean;
                unlistedAddressed: boolean;
                unlistedUnaddressed: boolean;
            };
        }[];
    };
    environment: {
        variables: readonly {
            key: string;
            description: Localized;
        }[];
        values(input: {
            config: C;
            trigger?: Trigger;
        }): Record<string, string>;
    };
}
/** superagent's content-derived id: the same inputs always give the same 32-hex id (contract-checked against upstream). */
export declare function key(...values: string[]): string;
/** superagent's Thread key, `<source>:<id>`. */
export declare const threadKey: (ref: ThreadRef) => string;
/** superagent's fixed health entry for `code`; the panel localizes it by code. */
export declare function health(state: Health['state'], code: HealthCode, values?: Record<string, string>): Health;
