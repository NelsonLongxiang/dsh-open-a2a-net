/** #eb6d20df: the owner voids orphan task deliveries that hold the receipt-protected gate; owner only (the browser, or an unscoped owner delegate token), audited. */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TaskLedger } from '../task-ledger.ts';
interface ReceiptCapacityFaceDeps {
    ctx: Context;
    controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => void, maxBytes?: number) => void;
    ledger: Pick<TaskLedger, 'voidOrphanDeliveries' | 'receiptCapacityState'>;
    logger: {
        info: (format: string, ...args: unknown[]) => void;
    };
}
/**
 * #282 S1: one next step for each refusal of `/__dsh_a2a/receipt-capacity/void`, keyed by the refusal's `code`.
 * Names no token, path or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export declare function receiptCapacityRefusalNext(code: string): string;
export declare function registerReceiptCapacityFace(server: WebServer, d: ReceiptCapacityFaceDeps): void;
export {};
