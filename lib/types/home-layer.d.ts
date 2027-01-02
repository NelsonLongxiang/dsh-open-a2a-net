/**
 * The home layer's settings file (`<DSH_HOME>/cordis.patch.yml`) on the disk, for the one that writes it
 * (owner-settings.ts) and for the network check. What stands in it is read, and put over the layers before it, by the
 * host's own functions, the ones it starts with.
 * @module @nelsonlongxiang/dsh-open-a2a-net/home-layer
 */
import type { HomeFiles, Taken } from './owner-settings.ts';
/**
 * What the host takes from a settings file.
 * @returns an Error when it does not start with it: the message is where its reader stopped (`line:column`), or empty;
 *   undefined when the host's functions are not at hand.
 */
export declare function takesFrom(path: string): Taken | Error | undefined;
export declare const HOME_FILES: HomeFiles;
