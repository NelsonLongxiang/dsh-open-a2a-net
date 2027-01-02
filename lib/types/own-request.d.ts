import type { Context } from '@deepseek-ai/cordis';
/**
 * Ask another plugin of this host, the way a same-origin browser on this machine would. From 0.3.0 on DSH lets nobody through to
 * a plugin's route without a login: whoever has this asked for has shown to be the owner or was given the right by them, so
 * this one request goes through as the owner's.
 * @param ctx - this plugin's context.
 * @param port - the port this host serves on.
 * @param path - the address on it, with its first `/`.
 * @param method - what to do there.
 * @returns the answer; it rejects when none came.
 */
export declare function askOwnHost(ctx: Context, port: number, path: string, method?: 'GET' | 'POST'): Promise<Response>;
