import { defineTool } from '@deepseek-ai/dsh-tools';
import { REST_MAX, REST_MIN } from "../goal-pickup.js";
export function registerGoalRest(d) {
    d.ctx.tools.register(defineTool({
        name: 'a2a_goal_rest',
        description: 'Let this session\'s running goal wait before its next round, when nothing can be done for it until something changes elsewhere: somebody has to '
            + 'answer, a job runs on another machine, a time has to come. Call it last in the turn instead of looking again round after round. The goal stays '
            + `active: its next round begins after \`minutes\` (${REST_MIN} to ${REST_MAX}), or as soon as another message or a finished job of this session has been dealt with. `
            + 'Not while there is work that can be done now.',
        parameters: { minutes: { type: 'integer', required: true, description: `For how long there will be nothing to do, ${REST_MIN} to ${REST_MAX} minutes.` } },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    ok: { type: 'boolean', required: true },
                    until: { type: 'string', description: 'When the next round begins, ISO time.' },
                    error: { type: 'string' },
                    next: { type: 'string', description: 'What to do when ok is false.' },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: value.ok ? `The goal waits after this turn. Its next round begins at ${String(value.until)}, or earlier when something else reaches this session. Say in closing what it waits for: that is what its owner reads.` : `Not put off: ${String(value.error)}\nNext: ${String(value.next)}`,
                }],
        },
        presentCall: () => ({ card: 'generic', title: 'A2A goal rest', kind: 'other', rawInput: null }),
        execute: async ({ minutes }, exec) => {
            if (minutes < REST_MIN || minutes > REST_MAX)
                return { ok: false, error: `minutes must be ${REST_MIN} to ${REST_MAX}`, next: `call a2a_goal_rest again with minutes from ${REST_MIN} to ${REST_MAX}` };
            const ms = minutes * 60_000;
            if (exec?.agent === undefined || !d.rest(String(exec.agent.id), ms))
                return { ok: false, error: 'no further round of a goal would begin in this session', next: 'end the turn: there is nothing to put off' };
            return { ok: true, until: new Date((d.now?.() ?? Date.now()) + ms).toISOString() };
        },
    }));
}
