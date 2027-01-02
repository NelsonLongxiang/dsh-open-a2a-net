/** Required PTC for the general preset; reuse the optional team adapter behind a fail-closed selection. */
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "a2a-net-ptc";
export declare const inject: string[];
/** Missing/denied/late PTC must never expose an inherited native executor. */
export declare function apply(ctx: Context): Promise<void>;
