import { type KeyObject } from 'node:crypto';
export declare const PEER_CHANNEL_APPROVE = "\u6279\u51C6\u4E03\u5929\u961F\u5185\u4EA4\u6D41";
export declare const PEER_CHANNEL_DECLINE = "\u62D2\u7EDD";
export declare const PEER_CHANNEL_LIFETIME: number;
export interface PeerChannelTarget {
    readonly kind: 'peer-channel';
    readonly team: string;
    readonly ticketId: string;
    readonly assignment: string;
    readonly sender: string;
    readonly senderBinding: string;
    readonly recipient: string;
    readonly recipientBinding: string;
    readonly receivingBinding?: string;
    readonly senderReceivingBinding?: string;
}
export interface PeerGrant extends PeerChannelTarget {
    readonly id: string;
    readonly cardId: string;
    readonly by: string;
    readonly approvedAt: number;
    readonly revoked?: {
        readonly by: string;
        readonly at: number;
        readonly reason: string;
    };
}
export interface PeerGrantView {
    readonly id: string;
    readonly ticketId: string;
    readonly recipient: string;
    readonly expiresAt: number;
}
export declare const peerGrantView: (row: PeerGrant) => PeerGrantView;
export declare function validPeerGrantView(raw: unknown): raw is PeerGrantView;
export interface PeerFile {
    readonly path: string;
    readonly sha256: string;
}
export interface PeerMessage {
    readonly id: string;
    readonly grantId: string;
    readonly team: string;
    readonly ticketId: string;
    readonly sender: string;
    readonly recipient: string;
    readonly receivingBinding?: string;
    readonly at: number;
    readonly text?: string;
    readonly file?: PeerFile;
}
export type PeerMessageStatus = 'unknown' | 'queued' | 'refused';
export interface PeerStatusQuery {
    readonly id: string;
    readonly grantId: string;
    readonly receivingBinding: string;
    readonly nonce: string;
}
export declare function readPeerStatusQuery(raw: unknown): PeerStatusQuery | undefined;
export declare function signPeerStatus(team: string, member: string, query: PeerStatusQuery, status: string, key: KeyObject): string;
export declare function verifyPeerStatus(team: string, member: string, query: PeerStatusQuery, answer: Record<string, unknown>, key: string): 'queued' | 'refused' | undefined;
export declare function peerDeliveryId(message: PeerMessage, binding: string): string;
export declare function peerMessageText(message: PeerMessage): string;
type Entry = {
    readonly owner: string;
    readonly payload: PeerMessage;
    readonly status: PeerMessageStatus;
};
export declare const peerObject: (raw: unknown) => Record<string, unknown> | undefined;
export declare const peerMessageId: (raw: unknown) => raw is string;
export declare function validPeerTarget(raw: unknown): raw is PeerChannelTarget;
export declare function peerFile(raw: unknown): PeerFile | undefined;
export declare function peerPayload(raw: unknown): Pick<PeerMessage, 'text' | 'file'> | undefined;
export declare function readPeerMessage(raw: unknown): PeerMessage | undefined;
/** A commit becomes visible only after its snapshot replacement succeeds. An unreadable journal grants nothing. */
export declare class PeerChannelBook {
    private readonly path;
    private value;
    ready: boolean;
    constructor(path: string);
    private commit;
    syncMembers(members: ReadonlyMap<string, string>): void;
    binding(member: string): string | undefined;
    grants(): readonly PeerGrant[];
    approve(target: PeerChannelTarget, id: string, cardId: string, by: string, at: number): void;
    revoke(id: string, by: string, at: number, reason: string): boolean;
    find(owner: string, id: string): Entry | undefined;
    reserve(owner: string, payload: PeerMessage): void;
    finish(owner: string, id: string, status: Exclude<PeerMessageStatus, 'unknown'>): void;
    audit(ticketId: string): readonly Entry[];
}
export {};
