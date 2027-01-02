import type { ServerResponse } from 'node:http';
/** Add structured fields to any JSON response exit and recompute its Content-Length. */
export declare function withResponseFields(res: ServerResponse, fields: Readonly<Record<string, unknown>>): void;
