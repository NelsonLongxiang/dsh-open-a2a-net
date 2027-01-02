/** How the profile should declare the package: its npm version, or `file:` the tarball that was installed. */
export type DeclareAs = 'npm' | 'file';
/** The new declaration, worked out before anything is written. */
export interface Declaration {
    readonly spec: string;
    readonly manifest: string;
    readonly lock?: string;
}
/**
 * The profile directory of a package root: the directory holding the first `node_modules` on its path.
 * @param root - the package root.
 * @returns the profile directory, or undefined when the root is not under node_modules.
 */
export declare function profileDirOf(root: string): string | undefined;
/** The lockfile's integrity string of a tarball (sha512, base64), as npm and pnpm write it. */
export declare const integrityOf: (tgz: Buffer) => string;
/**
 * The profile's package.json with this plugin declared as `spec`; formatting otherwise kept (indent, final newline).
 * @returns the new text, or why it cannot be rewritten.
 */
export declare function rewriteManifest(text: string, spec: string): {
    ok: true;
    text: string;
} | {
    ok: false;
    why: string;
};
/**
 * The lockfile with this plugin's three entries moved to the new package (lockfile v9: the importer's specifier and
 * version, the `packages` entry with its resolution, the `snapshots` entry). Anything not exactly in that shape is refused.
 * @param text - the lockfile.
 * @param spec - what package.json now declares.
 * @param ref - the importer's new version: the npm version, or `file:<path relative to the profile>`.
 * @param integrity - the installed tarball's integrity.
 * @param version - the installed package's version.
 * @returns the new text, or why it was not rewritten.
 */
export declare function rewriteLock(text: string, spec: string, ref: string, integrity: string, version: string): {
    ok: true;
    text: string;
} | {
    ok: false;
    why: string;
};
/**
 * #937 re-review: the dependencies the lockfile's `snapshots` entry lists for this plugin at `ref`, name to resolved
 * version, or undefined when there is no such entry. Only the `dependencies` block counts; a peer suffix is dropped.
 */
export declare function lockedDependencies(text: string, ref: string): Record<string, string> | undefined;
/**
 * #937 re-review B4: whether a locked version satisfies a dependency's spec, for the plain forms only — an exact version,
 * `^`, `~` and `*`. Anything else (other ranges, pre-releases, tags, URLs) is undefined: not confirmed, never guessed.
 */
export declare function versionSatisfies(version: string, spec: string): boolean | undefined;
/**
 * #937 re-review: why the lockfile does not describe a package's dependencies — a missing or extra name, a locked version
 * outside the package's spec, or a spec that cannot be checked. Empty when it does.
 */
export declare function dependencyGaps(locked: Record<string, string>, dependencies: readonly (readonly [string, string])[]): string[];
/**
 * The new declaration for a package just installed, worked out in full before anything is written.
 * @param profile - the profile directory.
 * @param as - npm version or file:.
 * @param version - the installed version.
 * @param integrity - the installed tarball's integrity.
 * @param tarball - for `file`: where the installed tarball is kept.
 * @returns both texts (the lockfile only when the profile has one), or why the declaration is left as it is.
 */
export declare function planDeclaration(profile: string, as: DeclareAs, version: string, integrity: string, tarball?: string, dependencies?: readonly (readonly [string, string])[]): {
    ok: true;
    plan: Declaration;
} | {
    ok: false;
    why: string;
};
/**
 * Whether the profile's declaration, its lockfile and the installed package agree (`node status`).
 * @param profile - the profile directory.
 * @param installed - the version node_modules holds.
 * @returns what each says, and `drift` with the reasons when they disagree.
 */
export declare function declarationStatus(profile: string | undefined, installed: string, dependencies?: readonly (readonly [string, string])[]): Record<string, unknown>;
