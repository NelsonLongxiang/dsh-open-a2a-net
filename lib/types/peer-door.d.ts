/**
 * A port of A2A's own (`peerPort`): what other hosts and command-line clients call, served apart from the host's web server.
 *
 * A login in front of the host's web server (a PIN proxy, a portal) is for people. It turns the other hosts away as well:
 * they bring a signature, not a password, so with the login on nobody can read this host's card, check what it signs or
 * deliver to it, and with the login off the whole of DSH stands open. This port takes the other hosts, and the pages and the
 * control addresses stay behind the login.
 *
 * What is served here is what checks its caller itself. Where a request comes from proves nothing on this port, not even
 * this machine (`cameByPeerDoor`; the control guard in index.ts reads it). So a control address is here for a request alone
 * that brings the owner's delegate or the control key; the pages never are.
 * @module @nelsonlongxiang/dsh-open-a2a-net/peer-door
 */
import { type IncomingMessage } from 'node:http';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
/** Whether an address of this plugin is for other hosts and their clients. */
export declare const forOtherHosts: (path: string) => boolean;
/** Whether a request came by the own port. */
export declare const cameByPeerDoor: (req: object) => boolean;
/** How long a port that could not be opened is left alone before the next try. */
export declare const PEER_DOOR_RETRY_MS = 5000;
/** The HTTP answer of an address that did not give another host what it asked for; `moved` is the address of that host it leads on to. */
export interface Shut {
    readonly status: number;
    readonly moved?: string;
}
/** The same of an address of this host. */
export interface AddressShut extends Shut {
    readonly url: string;
}
/** Read such an answer. To the same path elsewhere (http to https, a new name) is a move: a login sends to a page of its own. */
export declare function shutBy(asked: string, status: number, location?: string | null): Shut;
/** What a login answers to one who brings no password, and this plugin never does to a card read or a link check. */
export declare const isLoginAnswer: (shut: Shut | undefined) => boolean;
export declare class PeerDoor {
    readonly port: number;
    readonly host: string;
    private readonly log;
    private readonly mayControl;
    private readonly routes;
    private readonly control;
    private listening;
    private failure;
    /**
     * @param port - the port to open; 0 leaves the door shut and everything as it was.
     * @param host - the interface to open it on.
     * @param log - what is worth a line in the host's log.
     * @param mayControl - whether a request brings something that could open a control address; the address's own guard decides.
     */
    constructor(port: number, host: string, log: {
        info(text: string): void;
        warn(text: string): void;
    }, mayControl?: (req: IncomingMessage) => boolean);
    /** The web server as the faces register on it: what is for other hosts is served at the own port as well. */
    beside(webServer: WebServer): WebServer;
    /** The base URL other hosts reach the port at, as far as this host can tell. */
    url(lanIp: string): string | undefined;
    /** For the state face and the network check; undefined with no port set. */
    report(): {
        readonly port: number;
        readonly host: string;
        readonly open: boolean;
        readonly why?: string;
    } | undefined;
    /** The web server's own match order: exact, then the longest prefix. */
    private routeFor;
    private answer;
    /**
     * Open the port and keep trying while it cannot be opened (a proxy that still has it, a restart that overlaps).
     * @returns closes it. What is under way is still answered, and its connection goes with the answer.
     */
    open(): () => void;
}
