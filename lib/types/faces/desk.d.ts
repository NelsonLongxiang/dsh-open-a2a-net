/**
 * HTTP faces for reception desks:
 * - `POST /__dsh_a2a/desk/ask` (SSE streaming `text` -> `done` / `error`, 15s heartbeat; JSON for pre-stream refusals)
 * - `GET  /__dsh_a2a/desk/talk?desk=&colleague=` (recent 50 colleague/desk turns today, never page text, never wakes)
 *
 * Strictly gated by an explicit `desk.ask:<name>` owner delegate scope (never inherited by unscoped legacy tokens or
 * any other scope; never opens any other route).
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/desk
 */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type DeskService } from '../desk.ts';
export interface DeskFaceDeps {
    readonly ctx: Context;
    readonly controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Record<string, unknown>) => unknown, maxBytes?: number) => void;
    readonly deskService: DeskService;
    readonly heartbeatMs?: number;
}
export declare function registerDeskFaces(server: WebServer, d: DeskFaceDeps): void;
