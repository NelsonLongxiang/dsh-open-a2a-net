import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { CanvasStore } from '../canvas-store.ts';
import type { CliDepositStore } from '../cli-deposit.ts';
import type { OriginClaimVerdict } from '../origin-claim.ts';
import { type DshHost } from '../terminal/dsh.ts';
import { TerminalService, type Principal } from '../terminal/service.ts';
interface Admission {
    key(req: IncomingMessage): boolean;
    deposited(url: string): boolean;
    verifyOriginClaim(req: IncomingMessage, options: {
        cli: true;
        rawBody: Uint8Array;
    }): Promise<OriginClaimVerdict>;
}
export declare function terminalHandler(auth: Admission, service: Pick<TerminalService, 'request'>): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
interface Roster {
    canvas(team: string): string | undefined;
    members: Pick<CanvasStore, 'membersOf' | 'seatKeyOf'>;
    deposits: Pick<CliDepositStore, 'get' | 'heldKey'>;
}
/** Only current members with a live local deposit. A seat with a pinned key must still match it. */
export declare function terminalRoster(d: Roster): {
    present: (team: string, handle: string, signedKey?: string) => boolean;
    admits: (team: string, who: Principal) => boolean;
};
interface TerminalFaceDeps extends Admission, Roster {
    ctx: Context;
    home: string;
    hosts: Set<Pick<TerminalService, 'hosts'>>;
    warn(message: string): void;
    agent: DshHost['agent'];
}
export declare function registerTerminalFace(server: WebServer, d: TerminalFaceDeps): void;
export {};
