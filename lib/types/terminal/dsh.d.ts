import { type TerminalDeps } from './service.ts';
type Tool = 'terminal_open' | 'terminal_list' | 'terminal_read' | 'terminal_send' | 'terminal_signal' | 'terminal_close';
interface Tools {
    execute(input: {
        agent: object;
        signal: AbortSignal;
        calls: {
            type: 'tool-call';
            id: string;
            name: Tool;
            arguments: string;
        }[];
    }): Promise<{
        results: {
            result: {
                isError?: boolean;
                value?: unknown;
            };
        }[];
    }>;
}
interface Backend {
    type: string;
    spawn(spec: {
        owner: object;
        cwd: string;
    }): Promise<unknown>;
}
interface Registry {
    registerBackend(backend: Backend): () => void;
    list(owner: object): {
        sessionId: string;
        type: string;
    }[];
}
export interface DshHost {
    context: object;
    registry(): Registry | undefined;
    tools(): Tools | undefined;
    /** Existing live root only. Never wake or switch a member. */
    agent(team: string, id: string): object | undefined;
    directory: string;
}
export declare function dshOpen(host: DshHost): TerminalDeps['open'];
export {};
