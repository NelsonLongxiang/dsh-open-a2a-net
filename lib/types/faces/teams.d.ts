/**
 * HTTP faces for the owner's page of a team; both only read:
 * - `GET /__dsh_a2a/user/teams`: the plain teams of this host, and who is in them (`src/team-roster.ts`)
 * - `GET /__dsh_a2a/user/team?name=&after=&limit=`: what was said in one of them, and what became of it (`src/team-talk.ts`)
 *
 * For the owner at the host's own login, and for a delegate whose scope names `session.list`, or `session.read` for what was said.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/teams
 */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Said } from '../team-talk.ts';
import type { Team } from '../team-roster.ts';
export interface TeamFaceDeps {
    readonly ctx: Context;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    /** The plain teams of this host as they are now. */
    readonly teams: () => Promise<readonly Team[]>;
    readonly talk: (team: Team) => readonly Said[];
    readonly now?: () => number;
}
export declare function registerTeamFaces(server: WebServer, d: TeamFaceDeps): void;
