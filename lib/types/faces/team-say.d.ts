/**
 * HTTP faces for a sentence of the owner's to some of a team (`src/team-say.ts`):
 * - `POST /__dsh_a2a/user/team/say` `{ team, to, text, request_id, speaker, mode?, browser? }`
 * - `GET /__dsh_a2a/user/team/said?id=`: how far it has come with each of them
 * - `POST /__dsh_a2a/user/team/recall` `{ id, to?, speaker, browser? }`: take it back from those that have not read it
 *
 * To each member it goes as `POST /__dsh_a2a/user/session/prompt` would take it there, with what that asks of whoever calls.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/team-say
 */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ReqIds } from '../held-session-control.ts';
import type { CliMail } from '../cli-deposit.ts';
import type { EventsPage } from '../session-events-page.ts';
import { type DeferredOwnerProof } from '../superagent/host/owner-proof.ts';
import { type Outcome, type SaidBook } from '../team-say.ts';
import type { Team } from '../team-roster.ts';
export interface TeamSayHost {
    readonly book: SaidBook;
    /** The plain teams of this host as they are now. */
    readonly teams: () => Promise<readonly Team[]>;
    /** Whether a CLI has its mailbox here; what it holds; lay a message into it; take one back. */
    readonly deposited: (handle: string) => boolean;
    readonly mailOf: (handle: string) => readonly CliMail[];
    readonly mail: (handle: string, task: string, text: string) => Promise<Outcome>;
    readonly unmail: (handle: string, task: string) => 'recalled' | 'read' | 'gone';
    readonly homeOf: (handle: string) => Promise<string | undefined>;
}
/** `unsure`: it did not go well, and yet the words may have arrived. */
interface Came {
    readonly status: number;
    readonly response: object;
    readonly auditRefused?: true;
    readonly unsure?: true;
}
export interface TeamSayFaceDeps extends TeamSayHost {
    readonly ctx: Context;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Readonly<Record<string, unknown>>) => void, maxBytes?: number) => void;
    /** Whether words reach this session of another machine. */
    readonly speaks: (session: string) => boolean;
    /** @param still - whether who asked is still let in: the session may have to be loaded first. */
    readonly say: (proof: DeferredOwnerProof, fields: Record<string, unknown>, asked: ReqIds, still: () => boolean) => Promise<Came>;
    readonly recall: (proof: DeferredOwnerProof, fields: Record<string, unknown>, asked: ReqIds) => Promise<Came>;
    /** The newest page of a session, or the one that ends before `before`. */
    readonly page: (session: string, before?: number) => Promise<EventsPage | undefined>;
}
export declare function registerTeamSayFaces(server: WebServer, d: TeamSayFaceDeps): void;
export {};
