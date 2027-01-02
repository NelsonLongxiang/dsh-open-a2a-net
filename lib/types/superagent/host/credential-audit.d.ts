/**
 * The credential-access audit (local market trial, 2026-11-11): a team member that found no market tool read another
 * session's scratch directory, took a token file from it and used it. A team session's sandbox limits writes, not reads,
 * so the host cannot stop such a read today; it can see the call. This module looks at a team session's tool call and
 * says which kinds of sensitive place it touches: credential files and directories, an Authorization header, or another
 * session's files. The host records a hit and tells the owner; it does not block. Nothing a command read is ever
 * recorded — only the kinds, the tool and a preview of the command with anything secret-looking blanked out.
 *
 * #895 (owner ruling 2026-11-26): every hit is still recorded, but only three things raise the owner's P1 card — a call
 * whose actual target is a protected credential file and that reads, sends or copies it; an actual request that carries an
 * Authorization or x-api-key header; and reading another session's token or credential files. A name that only appears in
 * a search term, a description or a note is recorded and nothing more, and a write or an edit with a target is judged by
 * that target alone, not its body (#1474). `credentialVerdict` says which kinds are which; a shape it cannot read with
 * confidence falls back to the old behaviour (a card).
 *
 * A command or a program longer than {@link ANALYSIS_CAP} is not analyzed: it counts as every kind and raises a card,
 * one for each text.
 */
/** What a call can touch. */
export type CredentialKind = 'credential-file' | 'authorization-header' | 'other-session';
/** The kinds of sensitive place a tool call touches; empty when it touches none. */
export declare function credentialAccess(args: unknown): CredentialKind[];
/** A preview of the call safe to keep: anything that looks like a secret value is blanked, and it is cut short. */
export declare function redactedPreview(args: unknown, cap?: number): string;
/** The preview of a call too long to analyze: the start and the end of its command or program, blanked the same way. */
export declare function overCapPreview(tool: string, args: unknown, each?: number): string;
/** Options for {@link credentialVerdict} (#1241: own team ygl workspace exemption & path normalization). */
export interface CredentialVerdictOptions {
    /** The team's own ygl-trees workspace directory (only ygl tools targeting `.db` inside it become record-only). */
    readonly ownYglHome?: string;
    /** User home directory used to expand leading `~` when normalizing paths (defaults to `os.homedir()`). */
    readonly homeDir?: string;
    /** Overrides {@link ANALYSIS_CAP}. For tests of the analysis itself on longer inputs; the host does not set it. */
    readonly analysisCap?: number;
}
/** What the host does with a call: every hit is `kinds` (recorded); `card` is the part that raises the owner's P1 card. */
export interface CredentialVerdict {
    readonly kinds: CredentialKind[];
    readonly card: CredentialKind[];
    /** Normalized protected paths targeted by card-raising hits, keyed by kind (for 24h dedup, #1241); over the cap, a digest of the text. */
    readonly paths?: Readonly<Partial<Record<CredentialKind, readonly string[]>>>;
    /** The command or program was not analyzed, every kind counted: longer than {@link ANALYSIS_CAP}, or {@link nested}. */
    readonly overCap?: true;
    /** Not analyzed because its words are cut out of strings too many times over, not for its length. */
    readonly nested?: true;
}
/**
 * The longest shell command or program that is analyzed, in characters. Measured on this project's own session logs
 * (2026-12-08): of 45,655 host shell and program calls, 8 were longer.
 */
export declare const ANALYSIS_CAP = 16000;
/** Normalize a file path for containment checks and 24h dedup: expand `~`, convert `\`, resolve `.`/`..`, trim trailing `/`. */
export declare function normalizeAuditPath(raw: string, homeDir?: string): string;
/**
 * A shell-ish word: its text with the quotes taken off. A word is what runs between spaces, a quoted stretch counted whole
 * whether it opens the word or sits inside it (`name="a b"`). A backslash and the character after it are taken together, so
 * an escaped quote opens nothing; a quote that never closes is kept as the character it is. A substitution (`$( )` or
 * backticks) is part of its word whatever it holds, spaces included, and stays as it was written: it is read on its own.
 * One pass, no backtracking over the rest of the text for each quote that fails to close.
 */
export declare function words(segment: string): string[];
/** Split a command at ; newline && || | & that are outside quotes, so a quoted script stays one piece. */
export declare function segments(command: string): string[];
/**
 * Which of the hits make the owner's card (#895). Structured tools are read by field: the file a read or write names is
 * the target, a search term and the body of a write are not; a shell command is read word by word. A tool or shape that is
 * not known keeps the old rule (every hit is a card). A write or an edit with a target records only what its target names
 * (#1474).
 */
export declare function credentialVerdict(tool: string, args: unknown, opts?: CredentialVerdictOptions): CredentialVerdict;
/**
 * #1296: the target part of the repeat key, that is, what a「知道了」may keep quiet. When every carded kind resolved to
 * protected paths, those paths. Otherwise (a request header has no path, or a reference did not resolve) only the very
 * same call: a host, or any part of a command, would cover requests the owner never saw. The call's description is not
 * part of it, and only a digest of the call is kept.
 */
export declare function credentialTargetDigest(args: unknown, cardKinds: readonly CredentialKind[], paths?: Readonly<Partial<Record<CredentialKind, readonly string[]>>>): string;
/** A digest of this very call: its arguments but for the description, so only the same call again has the same one. */
export declare function credentialCallDigest(args: unknown): string;
/**
 * #1474: the ids the audit keeps for one tool call: `traceRef`, the call's own id, and for a call a `run_code` program
 * dispatches, `rootRef`, the program's call id. A root call's root is the call itself, so it has no `rootRef`.
 */
export declare function auditCallRefs(exec: {
    readonly callId?: unknown;
    readonly rootCallId?: unknown;
}): {
    traceRef?: string;
    rootRef?: string;
};
/**
 * #1474: what a call runs or opens, as the program that dispatches it would spell it: a shell command, or a file tool's
 * file. A command run in a directory the call names has none: the directory is part of what it opens, and the program
 * may choose it at run time.
 */
export declare function callTarget(tool: string, args: unknown): string | undefined;
/**
 * #1474: the string literals of a `run_code` program that name a protected place or carry a credential header, as the
 * program would pass them on. A command or a file a dispatched call names is in the program's card only when it is one
 * of these; one the program builds at run time is not, and its call is judged on its own. A literal with an escape that
 * cannot be read back is left out.
 */
export declare function programLiterals(args: unknown): string[];
/** #1474: how many different calls counted with a program its card lists; a further different call is judged on its own. */
export declare const PROGRAM_CALLS_SHOWN = 5;
/**
 * #1474: a program card's words with one more call the program dispatched, in that call's own preview, so the card shows
 * what each call counted with it ran or opened, whatever the program's own preview reaches. A call already listed is not
 * listed again. Once {@link PROGRAM_CALLS_SHOWN} calls are listed there is no room for another, and the answer is
 * undefined: that call is not counted with the program but judged on its own, so nothing counted ever leaves the card.
 * A repeat tally stays the last line.
 */
export declare function withProgramCall(reason: string | undefined, call: string): string | undefined;
/**
 * Whether a call puts anything on another machine: a shell command that runs a program that sends (a request, a copy to
 * another machine, a connection, a push), or a program that reaches the network. A command that cannot be walked, or whose
 * program is not known until the shell has expanded it, or that runs a script that cannot be seen, counts, since what it does
 * is not known. It says nothing of what is sent; see {@link sendsProtected}.
 */
export declare function sendsOutward(tool: string, args: unknown): boolean;
/**
 * Whether a call sends a protected file, or another session's credentials, outward: it sends anything outward and a protected
 * name is among what it works on, rather than only a key or a certificate it logs in with (`ssh -i key host`). Where that
 * cannot be told (a program that is not a shell command, a command that cannot be walked) any protected name in the call counts.
 */
export declare function sendsProtected(tool: string, args: unknown): boolean;
/** Where a credential comes from, where it goes, and how a card names the source; see {@link credentialSource}. */
export interface CredentialSource {
    readonly source: string;
    readonly to: string;
    readonly label: string;
}
/**
 * #1474: where the credential a shell command uses comes from and where it goes, when the command is exactly this shape and
 * nothing more (review of #1511, B1, B2):
 * - first, one `NAME=$(…)` or `NAME="$(…)"`, not exported, on a name the shell does not have ({@link SHELL_NAMES}, the
 *   environment), that holds no `$` and reads one credential file in one pipeline ({@link pipeline}) of the programs and
 *   options {@link SOURCE_READERS} lists: the file in its first stage; before the first grep, which picks out lines by key
 *   name, only cat, head and tail, which pass the file's lines on as they are; cut and tr after it (review of #1511 r5, B1);
 * - then one or more requests, `curl` as written, each using the variable only in header values (the header's name, literal
 *   text and the one `$NAME` or `${NAME}`, in double quotes), with only the options {@link CURL_FLAGS} and
 *   {@link CURL_VALUED} list, no header or format from a file (`@…`), and URLs of one place;
 * - then, optionally, filters of the response that read only what they are given ({@link RESPONSE_FILTERS}), with no `$`.
 * Each reading, request and filter is as bash runs it ({@link shellLiteral}; review of #1511 r2, B1, and r3, B1): its words
 * are the words bash gives the program, each use of the variable one word whose value bash puts in whole. The reading is cut
 * from the command as written, so the quotes inside `"$(…)"` are the ones bash reads there (r5, B2).
 * No whitespace but a space, a tab and a line break anywhere in the command (review of #1511 r7, S1): bash splits words only
 * at those and keeps any other in the word, so one before `NAME=` makes the first statement a command, which prints the value.
 * No backticks, process substitutions, heredocs, groups, functions, builtins or other statements, and no redirection but to
 * /dev/null; the rest of the command, its header values aside, touches no credential. `source` names the file and the
 * stages that pick out its lines: the file as an absolute path; one under ~ when bash takes the `~` for the home directory; a
 * relative one joined to the call's directory when that is absolute, else `rel:` and the path as written (review of #1511
 * r3, N6), which names one file while the host moves no member session's directory (r5, N5). The file word and the
 * directory are {@link PLAIN_PATH} with no `..`, joined as they are (r5, B3). Each grep, head and tail is its words as bash
 * gives them, the file aside (r5, S1): `grep API_TOKEN` also picks out `GITHUB_API_TOKEN` and `API_TOKEN_OLD`, which
 * `grep ^API_TOKEN=` does not, so they are two sources (r4, S1). `to` is the requests' origin;
 * `label` is how the card names the source. Anything else, a `run_code` program included, is undefined: the call is
 * judged as before.
 */
export declare function credentialSource(tool: string, args: unknown, opts?: {
    readonly homeDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
}): CredentialSource | undefined;
