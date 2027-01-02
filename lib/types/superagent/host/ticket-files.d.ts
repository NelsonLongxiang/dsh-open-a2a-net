import { type BlobGrant, type BlobStore } from '../../blob-store.ts';
export interface TicketFileContext {
    readonly ticketId: string;
    readonly assignmentId: string;
    readonly team: string;
    readonly sender: string;
    readonly senderBinding: string;
    readonly recipient: string;
    readonly recipientBinding: string;
    readonly peerGrantId: string;
    readonly workspace: string;
    readonly repo?: string;
}
export interface TicketArtifact {
    readonly sha256: string;
    readonly size: number;
    readonly name: string;
    readonly ref: string;
}
export interface TicketDelivery {
    readonly id: string;
    readonly context: TicketFileContext;
    readonly files: readonly TicketArtifact[];
    readonly contentHash: string;
    readonly reportHash: string;
    readonly accepted: boolean;
}
export type TicketFileState = 'not-authorized' | 'granted' | 'fetched';
export interface TicketDeliveryView {
    readonly referenceGenerated: true;
    readonly id: string;
    readonly state: TicketFileState;
    readonly complete: boolean;
    readonly reportAccepted: boolean;
    readonly ticketId: string;
    readonly assignmentId: string;
    readonly recipient: string;
    readonly files: ReadonlyArray<TicketArtifact & {
        readonly state: TicketFileState;
        readonly storedGrant: boolean;
        readonly expiresAt?: number;
    }>;
}
export interface TicketFileLifecycle {
    readonly current: (context: TicketFileContext) => boolean;
    readonly recipient: (context: TicketFileContext) => boolean;
    readonly receipt: (delivery: TicketDelivery) => boolean;
}
export interface TicketFileChannel {
    readonly store: BlobStore;
    readonly origin: () => string;
}
export interface TicketFileReservation {
    readonly ok: true;
    readonly delivery: TicketDelivery;
    readonly rollbackFresh: () => void;
}
export declare const NO_TICKET_FILE_REFERENCE: Readonly<{
    state: "not-authorized";
    referenceGenerated: false;
}>;
export interface TicketFileRefusal {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
    readonly delivery: TicketDeliveryView | typeof NO_TICKET_FILE_REFERENCE;
}
export declare const ticketFileReportHash: (state: string, summary: string) => string;
/** No scan or automatic resend on restore. A corrupt journal grants nothing and stays in place. */
export declare class TicketFiles {
    private readonly path;
    private readonly channel;
    private readonly life;
    private value;
    ready: boolean;
    constructor(path: string, channel: TicketFileChannel | undefined, life: TicketFileLifecycle);
    private commit;
    private accepted;
    private visible;
    private grant;
    view(r: TicketDelivery): TicketDeliveryView;
    summary(r: TicketDelivery, summary: string): string;
    prepare(context: TicketFileContext, paths: readonly string[], state: string, summary: string, deliveryKey?: string): TicketFileReservation | TicketFileRefusal;
    acceptedReport(r: TicketDelivery): boolean;
    /** Local file_fetch only. The public HTTP face deliberately cannot admit this audience. */
    admits(recipient: string, grant: BlobGrant): boolean;
    get(id: string): TicketDelivery | undefined;
    forTicket(ticketId: string): readonly TicketDeliveryView[];
    /** Root dispatch selects the already granted identity; it never grants a new audience. */
    link(ticketId: string, recipient: string, id: string): boolean;
    assignmentLines(ticketId: string, recipient: string): string[];
}
