import type { BlobGrant } from '../../blob-store.ts';
import { PeerChannelBook } from './peer-channel.ts';
import { TicketFiles, type TicketFileChannel } from './ticket-files.ts';
export declare const FILE_DELIVERY_RECIPIENT_REFUSAL: {
    readonly ok: false;
    readonly code: "file-delivery-recipient";
    readonly error: "Use an existing complete delivery for its approved local receiver. To proceed without attachments, omit delivery_from and retry.";
};
export interface TicketFileHostPorts {
    readonly path: string;
    readonly channel?: TicketFileChannel;
    readonly peers: PeerChannelBook;
    readonly sync: () => void;
    readonly on: () => boolean;
    readonly team: () => string | undefined;
    readonly now: () => number;
    readonly local: (member: string) => boolean;
    readonly reporter: (member: string) => boolean;
    readonly resolve: (member: string) => string | undefined;
    readonly assignment: (member: string, ticket: string) => string | undefined;
    readonly workspace: (member: string, ticket: string) => string | undefined;
    readonly cwd: (member: string) => string | undefined;
    readonly repo: (ticket: string) => string | undefined;
    readonly receipt: (ticket: string, assignment: string) => {
        state: string;
        summary: string;
    } | undefined;
    readonly report: (member: string, report: {
        state: 'progress' | 'ready';
        summary: string;
        deliverable?: unknown;
        answers?: string;
        question?: null;
        deliveryEvidence?: {
            readonly head?: string;
            readonly base?: string;
            readonly tree?: string;
            readonly verdict?: string;
        };
    }, ticket: string, pullRequest?: string, run?: string) => Record<string, unknown>;
    readonly assign: (ticket: string, member: string) => Record<string, unknown>;
    readonly notify: (member: string, text: string) => boolean | Promise<boolean>;
}
/** All authority comes from Host-owned bindings; the caller supplies only an untrusted receiver selector. */
export declare class TicketFileHost {
    private readonly p;
    readonly files: TicketFiles;
    constructor(p: TicketFileHostPorts);
    private grant;
    private receiving;
    private current;
    private receipted;
    private context;
    report(sender: string, ticketId: string, state: string, summary: string, paths: unknown, to: unknown, deliveryKey?: unknown, pullRequest?: string, answers?: string, question?: null, deliverable?: unknown, run?: string, deliveryEvidence?: {
        readonly head?: string;
        readonly base?: string;
        readonly tree?: string;
        readonly verdict?: string;
    }): Promise<Record<string, unknown>>;
    admits(member: string, grant: BlobGrant): boolean;
    private dispatchRecord;
    canDispatch(memberName: string, deliveryId: string): boolean;
    linkAccepted(ticketId: string, memberName: string, deliveryId: string): boolean;
    /** Link the identical recorded artifact only to its approved receiver, after a successful Root assignment. */
    assign(ticketId: string, memberName: string, deliveryId: string): Record<string, unknown>;
}
