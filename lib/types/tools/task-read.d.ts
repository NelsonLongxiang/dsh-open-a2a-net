import type { Context } from '@deepseek-ai/cordis';
import type { TaskBodies } from '../task-bodies.ts';
import type { DescriptionAlias } from '../superagent/host/tool-manifest.ts';
export interface TaskReadDeps {
    readonly ctx: Context;
    readonly taskBodies: Pick<TaskBodies, 'read'>;
    readonly markConsumed: (taskId: string, by: string) => void;
    readonly alias?: DescriptionAlias;
}
export declare function registerTaskRead(d: TaskReadDeps): void;
