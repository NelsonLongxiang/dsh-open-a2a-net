import type { Context } from '@deepseek-ai/cordis';
/**
 * Register the a2a-network skill (runtime contribution) once the host's skill registry is up.
 *
 * The plugin does not declare `skills` among the services it needs, so `ctx.skills` read at apply time was undefined and the
 * skill silently never registered. Waiting for the service through `ctx.inject` registers it when the registry exists, and
 * the registration goes when either side does. The registry supplies the runtime provider and the default invocation policy
 * only when they are left out; a made-up provider name would own no loader for the skill's body. `source` is not defaulted.
 * @param ctx - the plugin's context.
 */
export declare function registerA2aNetworkSkill(ctx: Context): void;
