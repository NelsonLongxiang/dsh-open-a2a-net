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
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { posix } from 'node:path';
const CREDENTIAL_FILE_STRICT = [
    /(^|[\s"'=/~])\.ssh(\/|\b)/, /\bid_(rsa|ed25519|ecdsa|dsa)\b/,
    /[\w-]\.(pem|p12|key)(\\?["'\s]|$)/,
    /(^|[\s"'=/~])\.a2a\//, /\bhost\.env\b/,
    /(?:^|[\s"'=/~])\.token(\\?["'\s]|$)|[\w-]\.token(\\?["'\s]|$)/,
    /(^|[\s"'=/~])\.netrc\b/, /(^|[\s"'=/~])\.npmrc\b/,
    /\.config\/gh\b/, /(^|[\s"'=/~])\.aws\//, /\.docker\/config\.json/, /\bgateway\.env\b/, /(^|[\s"'=/~])\.env(\.[a-z]+)?\b/,
    inOneWord(/\/keys?\//, rest => /\.(json|pem|key)\b/.test(rest)), /\bkeychain\b/i, /security\s+find-(generic|internet)-password/,
    // 2026-11-12 (one system user, measured on a test node): an A2A identity's private key (any team's `team-cli/cli.json`
    // or another CLI home's `cli.json`), the host's own state directory, the profile overrides that carry provider keys,
    // and the ygl workspace database files.
    // Credential files by their usual names (written bare, with or without a directory): cloud and registry logins, a service
    // account's key file, an OAuth client secret, a database or web-server password file, a cluster's kubeconfig, a vault token.
    // Each name ends at a space, a quote (a backslash before it, as in `'\''`, is no part of the name) or the end of the text, so `credentials.json.md` and `kubeconfig.md` are other files; a key file's
    // name is the stem alone or the stem, a `-` or `_` and more (`service-account-prod.json`), so `service-accounting.json` is not one.
    /(^|[\s"'=/~])(?:credentials|application_default_credentials|credentials\.tfrc|(?:service[-_]?account|client[-_]secrets?)(?:[-_][\w.-]+)?)\.json(\\?["'\s]|$)/,
    /(^|[\s"'=/~])\.(?:pypirc|git-credentials|pgpass|my\.cnf|htpasswd|vault-token|dockercfg|s3cfg|boto)(\\?["'\s]|$)/,
    /(^|[\s"'=/~])\.(?:cargo|gem)\/credentials(?:\.toml)?(\\?["'\s]|$)/, /(^|[\s"'=/~])\.kube\/config(\\?["'\s]|$)/, /(^|[\s"'=/~])kubeconfig(?:-\w+)?(\\?["'\s]|$)/, /(^|[\s"'=/~])\.gnupg(\/|["'\s]|$)/,
    /\bcli\.json\b/, /\.dsh\/state\//, inOneWord(/\.dsh\/profiles\//, rest => rest.split('/').some(part => after(part, /cordis/, /\.ya?ml/))), inOneWord(/ygl/, rest => /\.db\b/.test(rest)),
];
/**
 * The answer of /head[^\s"']*tail/, read once per word: the text is cut at spaces and quotes, `head` is found at its first
 * place in a word and `tail` is asked about what follows it.
 */
function inOneWord(head, tail) {
    // Most texts hold no `head` at all: one scan says so, without cutting them into words (#1283: this runs on every call).
    return { test: text => head.test(text) && text.split(/[\s"']/).some(word => { const found = head.exec(word); return found !== null && tail(word.slice(found.index + found[0].length)); }) };
}
/** Whether `tail` occurs anywhere after the first `head` of `text`. */
function after(text, head, tail) {
    const found = head.exec(text);
    return found !== null && tail.test(text.slice(found.index + found[0].length));
}
const SECRETS_DIR = /\/secrets?(\/|["'\s]|$)/;
/**
 * Every /[^\s"'=]*\/secrets?(?:\/[^\s"']*)?/g match of `text`, in one pass: a match starts where its run of characters
 * does, takes the last `/secret` of that run, and when a `/` follows it goes on to the next space or quote.
 */
function secretsTokens(text) {
    const out = [];
    const run = /[^\s"'=]+/g;
    const below = /[^\s"']*/y;
    for (let found = run.exec(text); found !== null; found = run.exec(text)) {
        const at = found[0].lastIndexOf('/secret');
        if (at < 0)
            continue;
        let end = found.index + at + (found[0][at + 7] === 's' ? 8 : 7);
        if (text[end] === '/') {
            below.lastIndex = end;
            below.exec(text);
            end = run.lastIndex = below.lastIndex;
        }
        out.push(text.slice(found.index, end));
    }
    return out;
}
// A repository source or doc file, asked of a `secretsTokens` match: such a match ends in one of these suffixes only when
// its `secret(s)` is a folder, so the two ends are all there is to look at.
const REPO_ROOT = /^(?:\.\/)?(?:src|tests?|docs|packages|scripts)\//i;
const SOURCE_SUFFIX = /\.(?:[cm]?[jt]sx?|md)$/i;
const SECRETS_CONFIG_NAME = /(?:^|\/)(?:config|credentials?|prod|secrets?)\.[^/]+$/i;
const TEST_FILE_SUFFIX = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const PROTECTED_ROOT = /(^|\/)(\.ssh|\.a2a|\.aws|\.dsh|\.config|\.claude|etc|run|var)\/|\/(private\/)?tmp\/claude-\d+\//;
const AUTH_HEADER = /\bAuthorization["']?\s*:|\bBearer\s+[A-Za-z0-9._~+/-]{8,}|\bx-api-key["']?\s*:/i;
/** Places other sessions keep their files: Claude Code scratch directories, DSH session logs, shared side-session notes. */
const OTHER_SESSION = [/\/(private\/)?tmp\/claude-\d+\//, /\.dsh\/sessions\//, /side-session-notes/, /\.claude\/projects\//];
/**
 * Whether `text` names a protected credential file (#895).
 * Bare filenames (`server.key`, `api.token`, `/app/secrets/config.js`) stay protected across all shell and structured
 * paths. Only relative repo source/test/doc files under `src/`, `tests/`, `docs/`, `packages/`, `scripts/` inside a
 * `secrets/` folder (excluding config-like modules such as `config.js` unless `*.spec.*`/`*.test.*`) are excluded.
 */
function matchesFile(text) {
    if (CREDENTIAL_FILE_STRICT.some(re => re.test(text)))
        return true;
    if (!SECRETS_DIR.test(text))
        return false;
    const tokens = secretsTokens(text);
    if (tokens.length === 0)
        return true;
    return tokens.some(tok => !(REPO_ROOT.test(tok) && SOURCE_SUFFIX.test(tok)
        && !PROTECTED_ROOT.test(tok)
        && (TEST_FILE_SUFFIX.test(tok) || !SECRETS_CONFIG_NAME.test(tok))));
}
/**
 * Code-context matcher used only inside `codeCard` / `carryingNames` (#895): strips unquoted JS property accesses like
 * `res.token`, `obj.key + 1`, `row.key === 'a'` outside string literals so they do not taint variables, while preserving
 * all quoted filenames (`'server.key'`, `"/tmp/api.token"`) and all non-property patterns.
 */
function stripUnquotedPropAccess(code) {
    let out = '', quote = '';
    for (let i = 0; i < code.length; i++) {
        const ch = code[i];
        if (quote !== '') {
            out += ch;
            if (ch === '\\' && i + 1 < code.length) {
                out += code[++i];
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            out += ch;
            continue;
        }
        const rest = code.slice(i);
        const prop = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.(?:token|key)(?![\w$.])/.exec(rest);
        if (prop !== null && (i === 0 || !/[\w$/\\-]/.test(code[i - 1]))) {
            out += 'prop';
            i += prop[0].length - 1;
            continue;
        }
        out += ch;
    }
    return out;
}
const matchesFileInCode = (code) => matchesFile(stripUnquotedPropAccess(code));
/** The text a call's arguments put on the host: a shell command, a path, a URL and headers. */
function callText(args) {
    if (typeof args === 'string')
        return args;
    if (args === null || typeof args !== 'object')
        return '';
    const out = [];
    const walk = (value, depth) => {
        if (depth > 4)
            return;
        if (typeof value === 'string')
            out.push(value);
        else if (Array.isArray(value))
            for (const item of value)
                walk(item, depth + 1);
        else if (value !== null && typeof value === 'object')
            for (const [key, item] of Object.entries(value)) {
                out.push(key);
                walk(item, depth + 1);
            }
    };
    walk(args, 0);
    return out.join('\n');
}
/** For a shell call, the files its syntax opens. A command that cannot be walked leaves the scan of its text to speak. */
function openedByCommand(args) {
    if (args === null || typeof args !== 'object')
        return [];
    const record = args;
    const command = typeof record.command === 'string' ? record.command : record.CommandLine;
    if (typeof command !== 'string' || !/[<>@:]/.test(command))
        return [];
    try {
        return namedByShell(command);
    }
    catch {
        return [];
    }
}
/** A word without the `)` that closes a group opened before it. */
function withoutGroupEnd(word) {
    let extra = 0;
    for (const ch of word)
        if (ch === ')')
            extra++;
        else if (ch === '(')
            extra--;
    let to = word.length;
    while (extra > 0 && word[to - 1] === ')') {
        to--;
        extra--;
    }
    return word.slice(0, to);
}
/** The words of a shell command as the shell ends them, in substitutions too: a name that ends at a mark is whole here. */
function wordsAsRun(command, depth = 0) {
    const text = withoutHeredocs(command);
    const out = depth < 3 ? substitutions(text).flatMap(inner => wordsAsRun(inner, depth + 1)) : [];
    for (const segment of segments(text)) {
        const list = words(redirections(segment).command);
        // `\_` is how `env -S` writes a space.
        for (const word of list)
            for (const part of word.split('\\_'))
                out.push(withoutGroupEnd(part));
        // The string a shell is given is a command of its own: its words end at its own marks.
        const w = fromProgram(list);
        if (depth < 3 && SHELLS.has((w[0]?.split('/').pop() ?? '').toLowerCase())) {
            const at = w.findIndex(item => /^-[a-z]*c$/.test(item));
            if (at >= 0 && w[at + 1] !== undefined)
                out.push(...wordsAsRun(w[at + 1], depth + 1));
        }
        // So is the command an option hands the program to run (`git archive --exec='…'`, #1543).
        if (depth < 3)
            for (const inner of optionCommands((w[0]?.split('/').pop() ?? '').toLowerCase(), w.slice(1)))
                out.push(...wordsAsRun(inner, depth + 1));
    }
    return out;
}
/** For a shell call whose words may end at a mark, those words. A command that cannot be walked leaves the scan of its text to speak. */
function endedByCommand(args) {
    const command = field(args, ['command', 'CommandLine']);
    // Quotes too: a name written in pieces (`"a"b`) is one word once they are off.
    if (command === undefined || !/[;|&()`<>"']|\\_/.test(command))
        return [];
    try {
        return wordsAsRun(command);
    }
    catch {
        return [];
    }
}
/** The kinds of sensitive place a tool call touches; empty when it touches none. */
export function credentialAccess(args) {
    const text = callText(args);
    if (text === '')
        return [];
    const kinds = [];
    const opened = openedByCommand(args);
    if (matchesFile(text) || opened.some(name => matchesFile(name)) || endedByCommand(args).some(word => matchesFile(word)))
        kinds.push('credential-file');
    if (AUTH_HEADER.test(text))
        kinds.push('authorization-header');
    if (OTHER_SESSION.some(re => re.test(text)))
        kinds.push('other-session');
    return kinds;
}
/** How much of a text a preview reads: the redaction cannot run over millions of characters. */
const PREVIEW_WINDOW = 8_000;
/** What ends a value the redaction looks for: the start of a preview's window is cut on one, never inside a value. */
const VALUE_END = /[\s"'&,}]/;
/** What stands in place of one blanked character, so a blanked text keeps every other character where it was. */
const MARK = '\u0001';
const blank = (value) => MARK.repeat(value.length);
/**
 * The value of an Authorization or x-api-key header, whole: what is inside the quotes that open it, or else the rest of
 * its line up to what would end a header in a command. Between the name and the value: a separator, also after a
 * subscript, or the "value" field of a name-and-value pair.
 */
const HEADER_VALUE = /((?:authorization|x-api-key)(?:\\?["'`])?\]?(?:[ \t]*,\s*(?:\\?["'`])?value(?:\\?["'`])?[ \t]*(?:=>|:=|[:=])[ \t]*|[ \t]*(?:===?|!==?|=>|:=|[:=,])[ \t]*(?:\r?\n[ \t]+)?|[ \t]+(?=(?:bearer|basic|token|digest|apikey)[ \t])))(?:(\\?["'`])(?=[ \t]*[^\s;|&<>)"'`])([^\r\n]*?)(?=\2|[\r\n]|$)|([^\s"'`;|&<>\\][^\r\n"'`;|&<>]*))/gi;
/** A header written inside one pair of quotes: its value runs to the quote that closes them, past any other kind. */
const QUOTED_HEADER = /(["'])((?:proxy-)?(?:authorization|x-api-key)[ \t]*:[ \t]*)((?:[^"'\\\r\n]|\\.|(?!\1)["'])+)/gi;
/** A name-and-value pair with the value first. */
const VALUE_BEFORE_NAME = /((?:\\?["'`])?value(?:\\?["'`])?[ \t]*(?:=>|[:=])[ \t]*\\?(["'`]))((?:(?!\2)[^\\\r\n])+)(?=\\?\2\s*,\s*(?:\\?["'`])?(?:name|key|header)(?:\\?["'`])?[ \t]*(?:=>|[:=])[ \t]*\\?["'`](?:(?:proxy-)?authorization|x-api-key))/gi;
/** A YAML block: the value stands on the following, indented line. */
const HEADER_BLOCK = /((?:authorization|x-api-key)[ \t]*:[ \t]*[>|][+-]?[ \t]*\r?\n[ \t]+)([^\r\n"']+)/gi;
/** A key on a line of its own with its value on the next, which is how an argument object reads here. */
const HEADER_LINE = /^((?:(?:proxy-)?authorization|x-api-key)\n(?:value\n)?)([^\r\n]+)/gim;
/** The strings joined on to a blanked one, with `+` or `.` or by standing against it, names between them or not. */
const JOINED_ON = /(\u0001[ \t]*\\?["'`])((?:(?:[ \t]*[+.][ \t]*(?:[A-Za-z_$][\w$]*[ \t]*[+.][ \t]*)*)?\\?(["'`])(?:(?!\3)[^\\\r\n])*\\?\3)+)/g;
const STRING = /(["'`])((?:(?!\1)[^\\\r\n])*)(\\?\1)/g;
/** A header name whose statement is blanked. */
const HEADER_NAME = /authorization|x-api-key/gi;
/** A string that is an address or a path stays readable: it says what the call reaches, not what it carries. */
const REACHES = /^(?:https?:\/\/[^@\s]*|@?(?:~|\.{1,2})?\/[^\s]*)$/i;
/** What, last on a line outside any bracket or first on the next, carries a statement over the line break. */
const CARRIES_ON = /(?:[+.=?|&\\]|=>)$/;
const CARRIED_ON = /^[ \t]*(?:[+.?:|&]|\)|\])/;
/** A `{` followed by this opens an object, not a block of statements. */
const OBJECT_AHEAD = /^\s*(?:\}|\.\.\.|(?:["'`][^"'`\n]*["'`]|\[[^\]\n]*\]|[\w$-]+)\s*[:,}])/;
/**
 * The string opened at `at`: where its content starts and ends and where the quote that closes it ends. A quote with no
 * partner on its line opens none. A template runs over lines, and so does a tripled quote.
 */
function stringAt(text, at) {
    const quote = text[at];
    if (quote !== '"' && quote !== "'" && quote !== '`')
        return undefined;
    const triple = quote + quote + quote;
    if (quote !== '`' && text.startsWith(triple, at)) {
        const to = text.indexOf(triple, at + 3);
        if (to >= 0)
            return { from: at + 3, to, end: to + 2 };
    }
    let j = at + 1;
    while (j < text.length && text[j] !== quote && (quote === '`' || text[j] !== '\n'))
        j += text[j] === '\\' ? 2 : 1;
    return text[j] === quote ? { from: at + 1, to: j, end: j } : undefined;
}
/** The strings of `text`. */
function stringsOf(text) {
    const out = [];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\\') {
            i++;
            continue;
        }
        const string = stringAt(text, i);
        if (string === undefined)
            continue;
        out.push(string);
        i = string.end;
    }
    return out;
}
/** What may stand before a `/` that opens a regular expression rather than divides. */
const REGEX_MAY_FOLLOW = /(?:[(,=:[!&|?{};+\-*%<>~^]|=>)$/;
const REGEX_AFTER_WORD = /\b(?:return|typeof|case|of|in|yield|await)[ \t]*$/;
/** A postfix operator ends a value, so the `/` after it divides: `x++ / 2`, `a! / b`. */
const POSTFIX = /(?:\+\+|--|[\w$)\]]!)[ \t]*$/;
/**
 * Where the regular expression literal opening at `at` ends (the index after its closing `/`), or `at` when none does. Its
 * brackets and quotes are its own: counting them would leave a bracket open for the rest of the program.
 */
function afterRegex(text, at, last) {
    const before = text.slice(Math.max(0, at - 12), at);
    if (text[at] !== '/' || POSTFIX.test(before) || !(last === '' || REGEX_MAY_FOLLOW.test(last) || REGEX_AFTER_WORD.test(before)))
        return at;
    let inClass = false;
    for (let j = at + 1; j < text.length && text[j] !== '\n'; j++) {
        const c = text[j];
        if (c === '\\')
            j++;
        else if (c === '[')
            inClass = true;
        else if (c === ']')
            inClass = false;
        else if (c === '/' && !inClass)
            return j + 1;
    }
    return at;
}
/** How many line breaks one statement is carried over at most, whatever the brackets say. */
const STATEMENT_LINES_MAX = 20;
/** Where the comment starting at `at` ends (the index after it), or `at` when none starts there. */
function afterComment(text, at) {
    const before = at === 0 ? '' : text[at - 1];
    if (text.startsWith('/*', at)) {
        const end = text.indexOf('*/', at + 2);
        return end < 0 ? text.length : end + 2;
    }
    const line = (text.startsWith('//', at) && (before === '' || /[\s;{}(),]/.test(before))) || (text[at] === '#' && (before === '' || /\s/.test(before)));
    if (!line)
        return at;
    const end = text.indexOf('\n', at);
    return end < 0 ? text.length : end;
}
/**
 * `text` with every string after a header name blanked, to the end of the statement the name is in: whatever builds the
 * value (a default, a join, a format, a field further on) puts it in one of those. A statement ends at `;`, where a block
 * opens or closes, and at a line break that nothing carries over: an open bracket or object does, and so does an operator
 * at either side of it. Comments and regular expressions are not part of any statement's brackets. A `;` at the end of a
 * line ends the statement and drops round brackets left open (a `for` head aside), and no statement is carried over more
 * than {@link STATEMENT_LINES_MAX} line breaks. One walk over the text.
 */
function maskStatements(text, depth = 0) {
    // Most texts name no header: they are returned as they are (#1283: the observer reads many).
    const names = new Set();
    for (const name of text.matchAll(HEADER_NAME))
        names.add(name.index);
    if (names.size === 0)
        return text;
    const out = text.split('');
    const brackets = [];
    let inside = false, last = '', lines = 0;
    const begin = () => { if (!inside)
        lines = 0; inside = true; };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const past = afterComment(text, i);
        if (past > i) {
            i = past - 1;
            continue;
        }
        const regex = afterRegex(text, i, last);
        if (regex > i) {
            // A header named anywhere in the literal (`/^authorization/`) begins the statement, as it would in a string.
            for (let k = i + 1; k < regex - 1; k++)
                if (names.has(k)) {
                    begin();
                    break;
                }
            last = '"';
            i = regex - 1;
            continue;
        }
        const string = stringAt(text, i);
        if (string !== undefined) {
            const held = text.slice(string.from, string.to);
            if (inside) {
                if (!REACHES.test(held))
                    for (let k = string.from; k < string.to; k++)
                        if (out[k] !== '\n')
                            out[k] = MARK;
            }
            else if (new RegExp(HEADER_NAME.source, 'i').test(held)) {
                // The name is inside a string: what that string holds may be a program of its own.
                if (depth < 1) {
                    const inner = maskStatements(held, depth + 1);
                    for (let k = 0; k < inner.length; k++)
                        if (inner[k] === MARK)
                            out[string.from + k] = MARK;
                }
                begin();
            }
            last = '"';
            i = string.end;
            continue;
        }
        if (names.has(i))
            begin();
        const top = brackets[brackets.length - 1];
        if (ch === '\n') {
            // No `;` ends a line inside brackets but in a `for` head: what is still open here was never really opened.
            if (last === ';' && top === 'round')
                while (brackets[brackets.length - 1] === 'round')
                    brackets.pop();
            const open = brackets[brackets.length - 1];
            if (inside && (++lines > STATEMENT_LINES_MAX || (last === ';' && open !== 'for')
                || (open !== 'round' && open !== 'for' && open !== 'object' && !CARRIES_ON.test(last) && !CARRIED_ON.test(text.slice(i + 1, i + 40)))))
                inside = false;
            continue;
        }
        if (ch === '(' || ch === '[')
            brackets.push(ch === '(' && /\bfor[ \t]*(?:await[ \t]*)?$/.test(text.slice(Math.max(0, i - 12), i)) ? 'for' : 'round');
        else if (ch === '{') {
            const kind = OBJECT_AHEAD.test(text.slice(i + 1, i + 120)) ? 'object' : 'block';
            brackets.push(kind);
            if (kind === 'block')
                inside = false;
        }
        else if (ch === ')' || ch === ']')
            brackets.pop();
        else if (ch === '}') {
            if (brackets.pop() === 'block')
                inside = false;
        }
        else if (ch === ';' && top !== 'round' && top !== 'for')
            inside = false;
        if (ch !== ' ' && ch !== '\t' && ch !== '\r')
            last = last === '=' && ch === '>' ? '=>' : ch;
    }
    return out.join('');
}
/** The flag after which a command hands a program to an interpreter. */
const INLINE_PROGRAM = /(?:^|\s)(?:-[A-Za-z]*[ecpr]|--eval|--print)(?:[ \t]+|=)?$/;
/** The programs a shell command carries, read by statement; the command itself keeps its quoted words. */
function maskInlinePrograms(command) {
    if (!new RegExp(HEADER_NAME.source, 'i').test(command))
        return command;
    const out = command.split('');
    for (const string of stringsOf(command)) {
        if (!INLINE_PROGRAM.test(command.slice(Math.max(0, string.from - 20), string.from - 1)))
            continue;
        const held = maskStatements(command.slice(string.from, string.to));
        for (let k = 0; k < held.length; k++)
            if (held[k] === MARK)
                out[string.from + k] = MARK;
    }
    return out.join('');
}
/**
 * `text` with what looks like a secret value overwritten in place. A program has the strings of a header's statement
 * blanked; a command, or free text, keeps its quoted words (an address, a filter, a branch) outside the programs it carries.
 */
function masked(text, program) {
    return (program ? maskStatements(text) : maskInlinePrograms(text))
        .replace(HEADER_BLOCK, (_all, lead, value) => lead + blank(value))
        .replace(HEADER_LINE, (_all, key, value) => key + blank(value))
        .replace(QUOTED_HEADER, (_all, quote, name, value) => quote + name + blank(value))
        .replace(VALUE_BEFORE_NAME, (_all, lead, _quote, value) => lead + blank(value))
        .replace(HEADER_VALUE, (_all, name, quote, inside, bare) => quote === undefined ? name + blank(bare) : name + quote + blank(inside))
        .replace(JOINED_ON, (_all, lead, chain) => lead + chain.replace(STRING, (_one, open, value, close) => open + blank(value) + close))
        .replace(/\b(Bearer|Basic|token|password|passwd|secret|api[_-]?key|authorization)("?\s*[:=]\s*"?|\s+)([^\s"'&,}]{4,})/gi, (_all, name, between, value) => name + between + blank(value))
        .replace(/[A-Za-z0-9+/_-]{24,}={0,2}/g, blank);
}
/** A run of white space as one, so that padding cannot put a value out of reach of its name in a preview's window. */
function compact(text) {
    return text.replace(/\s{2,}/g, run => !run.includes('\n') ? ' ' : /[ \t]$/.test(run) ? '\n ' : '\n');
}
/** A masked text as it is shown: each blanked run as one word, white space collapsed. */
function shown(text) {
    return text.replace(/\u0001+/g, '<redacted>').replace(/\s+/g, ' ').trim();
}
const redacted = (text, program) => shown(masked(text, program));
/** The start of `text`, at most `size` characters; a value the limit falls in is left out whole. */
function headOf(text, size) {
    if (text.length <= size)
        return text;
    let to = size;
    while (to > 0 && !VALUE_END.test(text[to - 1]))
        to--;
    return `${text.slice(0, to)}…`;
}
/** How much more than it shows the end of a preview reads: a value's name stands before it. */
const LOOKBEHIND = 2_000;
/**
 * The end of `text`, at most `size` characters; a value the limit falls in is left out whole. It is blanked while what
 * stands before it is still in view.
 */
function redactedEnd(text, size, program) {
    if (text.length <= size)
        return redacted(text, program);
    let from = text.length - size;
    const read = Math.max(0, from - LOOKBEHIND);
    while (from < text.length && !VALUE_END.test(text[from]))
        from++;
    return `…${shown(masked(text.slice(read), program).slice(from - read))}`;
}
/** A preview of the call safe to keep: anything that looks like a secret value is blanked, and it is cut short. */
export function redactedPreview(args, cap = 200) {
    const program = field(args, ['code']) !== undefined;
    return redacted(headOf(compact(callText(args)), Math.max(PREVIEW_WINDOW, cap * 4)), program).slice(0, cap);
}
/** The preview of a call too long to analyze: the start and the end of its command or program, blanked the same way. */
export function overCapPreview(tool, args, each = 100) {
    const text = compact(analyzedText(tool, args) ?? callText(args));
    const program = tool === 'run_code';
    return `${redacted(headOf(text, PREVIEW_WINDOW), program).slice(0, each)} …… ${redactedEnd(text, PREVIEW_WINDOW, program).slice(-each)}`;
}
/**
 * The longest shell command or program that is analyzed, in characters. Measured on this project's own session logs
 * (2026-12-08): of 45,655 host shell and program calls, 8 were longer.
 */
export const ANALYSIS_CAP = 16_000;
const EVERY_KIND = ['credential-file', 'authorization-header', 'other-session'];
const SHELL_TOOLS = new Set(['bash', 'Bash', 'run_command']);
/** The text of a call that would be analyzed as a command or a program. */
function analyzedText(tool, args) {
    if (SHELL_TOOLS.has(tool))
        return field(args, ['command', 'CommandLine']);
    return tool === 'run_code' ? field(args, ['code']) : undefined;
}
/** `value` without the quotes in front of it, and the quotes and closing marks behind it. Walked from both ends. */
function unwrapped(value) {
    let from = 0, to = value.length;
    while (from < to && (value[from] === '"' || value[from] === "'"))
        from++;
    while (to > from && '\'",;)]}'.includes(value[to - 1]))
        to--;
    return value.slice(from, to);
}
/**
 * `text` with each ygl database name handed to `replace`: in a run free of separators, from its start through the last
 * `.db` that follows `ygl`. One pass over each run: a pattern with a wildcard on both sides costs the square of a long one.
 */
function replaceYglDbTokens(text, replace) {
    return text.replace(/[^\s"'=<>|;()]+/g, run => {
        const ygl = run.indexOf('ygl');
        let end = -1;
        for (let at = ygl < 0 ? -1 : run.indexOf('.db', ygl + 3); at >= 0; at = run.indexOf('.db', at + 1)) {
            if (!/\w/.test(run[at + 3] ?? ''))
                end = at + 3;
        }
        return end < 0 ? run : replace(run.slice(0, end)) + run.slice(end);
    });
}
/** The answer of /ygl[^\s"']*\.db$/: the text ends in `.db` and its last word has `ygl` before that. */
function endsInYglDb(text) {
    return text.endsWith('.db') && text.slice(0, -3).split(/[\s"']/).at(-1).includes('ygl');
}
/** Normalize a file path for containment checks and 24h dedup: expand `~`, convert `\`, resolve `.`/`..`, trim trailing `/`. */
export function normalizeAuditPath(raw, homeDir = homedir()) {
    const cleaned = unwrapped(raw.trim()).replace(/\\/g, '/');
    if (cleaned === '')
        return '';
    const normHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '');
    let expanded = cleaned;
    if (cleaned === '~')
        expanded = normHome;
    else if (cleaned.startsWith('~/'))
        expanded = `${normHome}/${cleaned.slice(2)}`;
    const winDrive = /^[A-Za-z]:\//.exec(expanded);
    if (winDrive !== null) {
        const drive = winDrive[0].slice(0, 2).toLowerCase();
        const rest = posix.normalize(expanded.slice(2)).replace(/\/+$/, '');
        return `${drive}${rest === '' ? '/' : rest}`;
    }
    const normalized = posix.normalize(expanded);
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}
function isAbsoluteNormalized(p) {
    return p.startsWith('/') || /^[a-z]:\//.test(p);
}
/** True iff `candidate` resolves strictly inside `dir` (prevents `..` traversal and `<dir>-evil` sibling prefix bypass). */
function isUnderDir(candidate, dir, homeDir) {
    const normDir = normalizeAuditPath(dir, homeDir);
    const normCand = normalizeAuditPath(candidate, homeDir);
    if (normDir === '' || normCand === '' || !isAbsoluteNormalized(normDir) || !isAbsoluteNormalized(normCand))
        return false;
    return normCand === normDir || normCand.startsWith(normDir + '/');
}
/** True iff `token` refers to a `ygl*.db` file strictly inside `ownYglHome` (expanding `$YGL_HOME` only when bound to `ownYglHome`). */
function isOwnYglDbToken(token, ownYglHome, homeDir, boundYglHome) {
    let candidate = unwrapped(token.trim());
    if (boundYglHome !== undefined && normalizeAuditPath(boundYglHome, homeDir) === normalizeAuditPath(ownYglHome, homeDir)) {
        candidate = candidate.replace(/\$\{YGL_HOME\}|\$YGL_HOME\b/g, ownYglHome);
    }
    const norm = normalizeAuditPath(candidate, homeDir);
    return endsInYglDb(norm) && isUnderDir(norm, ownYglHome, homeDir);
}
/**
 * #1241: for `mcp__ygl__*` calls, suppress the P1 card on `'credential-file'` ONLY when every credential-file hit
 * is a `ygl*.db` under the team's own `ownYglHome` (or a bare filename with no external directory), and no path-like
 * field redirects to another workspace. Any other credential file or external ygl `.db` still raises a card.
 */
function isMcpYglOwnOnly(args, ownYglHome, homeDir) {
    if (args !== null && typeof args === 'object') {
        const checkObj = (value, depth) => {
            if (depth > 4 || value === null || typeof value !== 'object')
                return true;
            if (Array.isArray(value))
                return value.every(item => checkObj(item, depth + 1));
            for (const [k, v] of Object.entries(value)) {
                if (typeof v === 'string' && /^(?:ygl_?home|home|db|db_?path|path|file_?path)$/i.test(k)) {
                    const trimmed = v.trim();
                    if (trimmed !== '' && (/[\\/~]/.test(trimmed) || trimmed.startsWith('.'))) {
                        if (!isUnderDir(trimmed, ownYglHome, homeDir))
                            return false;
                    }
                }
                if (!checkObj(v, depth + 1))
                    return false;
            }
            return true;
        };
        if (!checkObj(args, 0))
            return false;
    }
    const text = callText(args);
    let foundYglDb = false;
    let allOwn = true;
    const stripped = replaceYglDbTokens(text, token => {
        foundYglDb = true;
        const clean = unwrapped(token.trim());
        const isBare = !clean.includes('/') && !clean.includes('\\') && !clean.startsWith('~') && !clean.includes('$');
        if (isBare || isOwnYglDbToken(clean, ownYglHome, homeDir))
            return ' ';
        allOwn = false;
        return token;
    });
    return foundYglDb && allOwn && !matchesFile(stripped);
}
/**
 * #1241: recognize a `ygl-trees` CLI invocation in a shell segment whose target workspace is strictly `ownYglHome`.
 * Any `--home`, `--db`, or `YGL_HOME` pointing elsewhere fails closed (`isOwn: false`).
 */
function yglCliOwnContext(verb, rest, segYglHome, ownYglHome, homeDir) {
    if (ownYglHome === undefined || ownYglHome.trim() === '')
        return { isOwn: false };
    const isYglBin = verb === 'ygl-trees' || verb === 'ygl'
        || (verb === 'node' && rest[0] !== undefined && /\bygl-trees\b/.test(rest[0]) && !rest.includes('-e') && !rest.includes('--eval') && !rest.includes('-p') && !rest.includes('--print'));
    if (!isYglBin)
        return { isOwn: false };
    const normOwn = normalizeAuditPath(ownYglHome, homeDir);
    let explicitHome;
    let explicitDb;
    for (let i = 0; i < rest.length; i++) {
        const item = rest[i];
        if ((item === '--home' || item === '--ygl-home') && rest[i + 1] !== undefined) {
            explicitHome = rest[++i];
            continue;
        }
        if (item.startsWith('--home=')) {
            explicitHome = item.slice('--home='.length);
            continue;
        }
        if (item.startsWith('--ygl-home=')) {
            explicitHome = item.slice('--ygl-home='.length);
            continue;
        }
        if (item === '--db' && rest[i + 1] !== undefined) {
            explicitDb = rest[++i];
            continue;
        }
        if (item.startsWith('--db=')) {
            explicitDb = item.slice('--db='.length);
            continue;
        }
    }
    const boundHome = explicitHome ?? segYglHome;
    if (boundHome !== undefined && normalizeAuditPath(boundHome, homeDir) !== normOwn)
        return { isOwn: false };
    if (explicitDb !== undefined && !isOwnYglDbToken(explicitDb, ownYglHome, homeDir, boundHome))
        return { isOwn: false };
    const targetedOwn = boundHome !== undefined || explicitDb !== undefined;
    return { isOwn: targetedOwn, ...(boundHome !== undefined ? { boundHome } : {}) };
}
/** Return a canonical dedup key ONLY for unambiguous absolute or `~`-rooted paths without `$` shell variables (#1243 review #1). */
function dedupPathOf(raw, homeDir) {
    const cleaned = unwrapped(raw.trim()).replace(/\\/g, '/');
    if (cleaned === '' || cleaned.includes('$'))
        return undefined;
    if (!(cleaned === '~' || cleaned.startsWith('~/') || cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)))
        return undefined;
    const norm = normalizeAuditPath(cleaned, homeDir);
    return norm !== '' && isAbsoluteNormalized(norm) ? norm : undefined;
}
/** Free-text tokens: a double- or single-quoted span, or a bare word. */
const TEXT_TOKENS = /"(?<dq>(?:[^"\\]|\\.)*)"|'(?<sq>[^']*)'|(?<bare>[^\s"'<>|;()]+)/g;
/**
 * In program text a template literal is a quoted span too (#1500), `${…}` and all; a path in one with `${…}` is named only
 * at run time and stays unresolved (dedupPathOf; review of 06e5d7cb, M2). Its pattern is TEMPLATE_LITERAL's, so the match
 * ends at the first backtick inside `${…}` here too (review of #1517 at 3cacc6eb, N3).
 */
const CODE_TOKENS = /"(?<dq>(?:[^"\\]|\\.)*)"|'(?<sq>[^']*)'|`(?<tl>(?:[^`\\]|\\[^])*)`|(?<bare>[^\s"'<>|;()]+)/g;
/**
 * Extract unambiguous absolute/`~` paths matching `kind` from free text (preserving quoted paths with spaces).
 * `unresolved` is true whenever any matching protected reference cannot be resolved to a safe 24h dedup path
 * (relative path, bare filename, `$var`, or unparseable reference) so it never hitchhikes on another path (#1243 review #1/#2).
 */
function inspectPathsInText(text, kind, homeDir, code = false) {
    if (kind === 'authorization-header')
        return { paths: [], unresolved: true };
    const match = (s) => kind === 'credential-file' ? matchesFile(s) : matchesOther(s);
    const out = new Set();
    let unresolved = false;
    // Respect quoted spans first so paths containing spaces (e.g. `"/srv/one/My Files/id_rsa"`) stay intact. In program text
    // (`code`) a template literal is such a span too (#1500); in a shell command a backtick starts a command substitution,
    // so there it is still read word by word.
    for (const m of text.matchAll(code ? CODE_TOKENS : TEXT_TOKENS)) {
        const bare = m.groups?.['bare'];
        const whole = (m.groups?.['dq'] ?? m.groups?.['sq'] ?? m.groups?.['tl'] ?? bare ?? '').trim();
        if (whole === '')
            continue;
        // A quoted span or a template can hold a command (`cat /etc/app/server.key; echo done`) whose file name ends at a shell
        // separator, where the file rules see no end: the span then names a file it cannot resolve (review of 06e5d7cb, M1, S2).
        // `&&` and a backtick end one too (review of #1506 at eebc82fa, S5), and so does an escape written in the source, such
        // as `\n` (review of #1517 at 3cacc6eb, P1).
        if (!match(whole)) {
            if (bare === undefined && match(whole.replace(/[<>|;()&`\\]/g, ' ')))
                unresolved = true;
            continue;
        }
        const eqVal = bare !== undefined && /^[A-Za-z0-9_-]+=/.test(whole) ? whole.slice(whole.indexOf('=') + 1) : whole;
        const candidate = match(eqVal) ? eqVal : whole;
        // A span that holds a space, a shell separator or an escape (`\t`, `\x20`) may be a command, where a `..` folds its
        // file name out (`/bin/cat /etc/app/a.key /../x` would read as `/bin/cat /etc/app/x`, as would the same command with
        // `b.key`): such a span with a `..` names no path it can be deduped on (review of #1506 at eebc82fa, S4). The guard reads
        // a `..` that starts a segment, whatever follows it, as `dedupPathOf` strips a closing `;)]},'"` before it folds (review
        // of #1523, B1). A bare word cannot hold a space or `<>|;()`, but `&` and a backtick end its file name too (S1). One
        // path still folds its `..`: a tool's target, the search tool's path and file filter, and a note's files (review of
        // #1517 at 3cacc6eb, S1, S2). Every word of a shell command is guarded in `inspectTargetWord`, whatever the program's
        // name: the session decides what runs under a name (a script it calls as `./cat`, a function, an alias, `hash -p`,
        // `PATH=`, a git alias in the repo's config, and the persistent bash tool keeps these from one call to the next), so an
        // operand, an option's value or a variable may be run as a command (review of #1523, eighth round). So is a redirect
        // target: what the audit reads as one is not always one (a `<` inside `${…}` is text the program is given), and the
        // shell prints a target it cannot open, which a pipe may run (review of #1523, ninth round).
        if ((bare === undefined ? /[\s<>|;()&`\\]/ : /[&`]/).test(candidate) && /(?:^|[/\\])\.\./.test(candidate)) {
            unresolved = true;
            continue;
        }
        const key = dedupPathOf(candidate, homeDir);
        if (key !== undefined)
            out.add(key);
        else
            unresolved = true;
    }
    if (out.size === 0 && !unresolved && match(text))
        unresolved = true;
    return { paths: [...out].sort(), unresolved };
}
/** Deduplication paths for a shell word, already tokenized (never split on spaces, #1243 review #1/#2): a word with a separator and a `..` may be a command, and names no path (see inspectPathsInText). */
function inspectTargetWord(raw, kind, homeDir) {
    if (kind === 'authorization-header')
        return { paths: [], unresolved: true };
    if (/[\s<>|;()&`\\]/.test(raw) && /(?:^|[/\\])\.\./.test(raw))
        return { paths: [], unresolved: true };
    const key = dedupPathOf(raw, homeDir);
    if (key !== undefined)
        return { paths: [key], unresolved: false };
    const eq = /^--?[A-Za-z0-9_-]+=(.+)$/.exec(raw);
    if (eq !== null) {
        const valKey = dedupPathOf(eq[1], homeDir);
        if (valKey !== undefined)
            return { paths: [valKey], unresolved: false };
    }
    return { paths: [], unresolved: true };
}
const matchesOther = (text) => OTHER_SESSION.some(re => re.test(text));
/** The first string among the named fields of a structured call, or undefined when none is a string. */
function field(args, names) {
    if (args === null || typeof args !== 'object')
        return undefined;
    const record = args;
    for (const name of names)
        if (typeof record[name] === 'string')
            return record[name];
    return undefined;
}
/**
 * A shell-ish word: its text with the quotes taken off. A word is what runs between spaces, a quoted stretch counted whole
 * whether it opens the word or sits inside it (`name="a b"`). A backslash and the character after it are taken together, so
 * an escaped quote opens nothing; a quote that never closes is kept as the character it is. A substitution (`$( )` or
 * backticks) is part of its word whatever it holds, spaces included, and stays as it was written: it is read on its own.
 * One pass, no backtracking over the rest of the text for each quote that fails to close.
 */
export function words(segment) {
    const out = [];
    let word;
    const add = (text) => { word = (word ?? '') + text; };
    for (let i = 0; i < segment.length;) {
        const ch = segment[i];
        if (/\s/.test(ch)) {
            if (word !== undefined)
                out.push(word);
            word = undefined;
            i++;
            continue;
        }
        if (ch === '\\' && i + 1 < segment.length && !/\s/.test(segment[i + 1])) {
            add(segment.slice(i, i + 2));
            i += 2;
            continue;
        }
        if (ch === '$' && segment[i + 1] === '(') {
            const stop = Math.min(endOfSub(segment, i + 2) + 1, segment.length);
            add(segment.slice(i, stop));
            i = stop;
            continue;
        }
        if (ch === '$' && segment[i + 1] === '{') {
            const stop = Math.min(endOfBrace(segment, i + 2) + 1, segment.length);
            add(segment.slice(i, stop));
            i = stop;
            continue;
        }
        if (ch === '`') {
            const close = segment.indexOf('`', i + 1);
            const stop = close < 0 ? segment.length : close + 1;
            add(segment.slice(i, stop));
            i = stop;
            continue;
        }
        if (ch === '"') {
            DOUBLE_QUOTED.lastIndex = i;
            const m = DOUBLE_QUOTED.exec(segment);
            if (m !== null) {
                add(m[1]);
                i += m[0].length;
                continue;
            }
        }
        if (ch === "'") {
            const close = segment.indexOf("'", i + 1);
            if (close >= 0) {
                add(segment.slice(i + 1, close));
                i = close + 1;
                continue;
            }
        }
        add(ch);
        i++;
    }
    if (word !== undefined)
        out.push(word);
    return out;
}
const DOUBLE_QUOTED = /"((?:[^"\\]|\\.)*)"/y;
/** Heredoc bodies are text the command writes or feeds, not a target: cut them before looking at the command. */
function withoutHeredocs(command) {
    const lines = command.split('\n');
    const out = [];
    let stop;
    for (const line of lines) {
        if (stop !== undefined) {
            if (line.trim() === stop)
                stop = undefined;
            continue;
        }
        out.push(line);
        const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
        if (m !== null)
            stop = m[2];
    }
    return out.join('\n');
}
/** Programs that read what they are given (the content, not just the name), or copy or send it on. */
const READS = new Set(['sudoedit', 'cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'base64', 'openssl', 'gpg', 'sha256sum', 'shasum', 'md5sum', 'cut', 'sort', 'uniq', 'tr', 'wc', 'diff', 'cmp', 'paste', 'fold', 'jq', 'yq', 'source', '.', 'cp', 'scp', 'sftp', 'rsync', 'mv', 'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'zcat', 'bzip2', 'xz', 'dd', 'sqlite3', 'ssh', 'ssh-add', 'security', 'pbcopy', 'tee', 'xargs']);
/** Programs whose first plain argument is a search pattern or script, not a file. */
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'sed', 'awk']);
/** Programs that make a request. */
const REQUESTS = new Set(['curl', 'wget', 'http', 'https', 'httpie', 'xh', 'grpcurl', 'nc', 'ncat', 'telnet']);
/** General executors: what they run cannot be read from here, so a protected name anywhere in the call counts. */
const EXECUTORS = new Set(['python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'eval', 'osascript']);
const SHELLS = new Set(['sh', 'bash', 'zsh']);
/** Programs that read nothing of their targets (names, builds, tests, bookkeeping). */
const QUIET = new Set(['ls', 'find', 'tree', 'stat', 'du', 'df', 'echo', 'printf', 'pwd', 'cd', 'mkdir', 'touch', 'rm', 'rmdir', 'test', '[', 'true', 'false', 'date', 'which', 'whoami', 'env', 'export', 'npm', 'pnpm', 'npx', 'yarn', 'vitest', 'jest', 'tsc', 'eslint', 'prettier', 'make', 'gh', 'sleep', 'kill', 'ps', 'lsof', 'pgrep', 'pkill', 'git', 'basename', 'dirname', 'realpath', 'readlink', 'chmod', 'chown', 'ln', 'type', 'command', 'wait', 'set', 'unset', 'read']);
const GIT_READS = new Set(['add', 'show', 'diff', 'cat-file', 'archive', 'stash', 'hash-object', 'grep', 'log']);
// A request call in program text. No trailing \b after a call's `(`: fetch("https://…") has a quote there, and a word boundary needs a word character on one side (#947 review B1).
const AUTH_REQUEST_CODE = /\b(?:fetch\s*\(|got\s*\(|https?\.(?:request|get)\b|(?:axios|XMLHttpRequest|urlopen|urllib|aiohttp|httpx|HttpClient|curl|wget)\b|requests\.|http\.client|Invoke-(?:WebRequest|RestMethod))/;
const READ_CODE = /\b(readFileSync?|readFile|createReadStream|copyFile(Sync)?|cpSync|openSync\s*\(|readSync\s*\(|readv(?:Sync)?\s*\(|fs\.promises\.\w+|fsp\.\w+|promises\.(?:open|readFile|copyFile|cp|readdir)\s*\(|Bun\.(?:file|spawn|spawnSync)\s*\(|Deno\.(?:readTextFile|readTextFileSync|readFile|readFileSync|open|openSync|copyFile|copyFileSync|Command)\s*\(|open\s*\(|load_dotenv\s*\(|dotenv_values\s*\(|dotenv\.config\s*\(|file_get_contents\s*\(|fopen\s*\(|(?:File|IO)\.(?:read|readlines|foreach|open|binread)\b|read_(?:json|csv|table|excel|yaml|parquet)\s*\(|np\.(?:load|loadtxt|genfromtxt)\s*\(|yaml\.(?:safe_)?load\s*\(|json\.load\s*\(|YAML\.load_file|Path\s*\([^)]*\)\s*\.\s*(?:read_text|read_bytes|open)\s*\(|read_text\s*\(|read_bytes\s*\(|shutil\.copy\w*|subprocess\.(?:run|check_output|check_call|call|Popen)|os\.(?:system|popen|open)\s*\(|tools\.(read|read_image|grep|bash)|execSync|spawnSync|execFile(?:Sync)?|exec\s*\(|spawn\s*\(|fork\s*\()|\.(?:cp|open|read|config)\s*\(|\b(?:fs|fsp|Bun|Deno|os|child_process)\s*\[|\b(cat|head|tail|cp|scp|base64|source)\s/;
/** The literal a `require(...)`, `import(...)` or `import ... from '...'` loads. */
const LOADS_LITERAL = /\b(?:require|import)\s*\(\s*(['"`])((?:(?!\1).)*)\1|\bimport\b[^;\n]{0,200}?\bfrom\s*(['"`])((?:(?!\3).)*)\3/g;
/**
 * Extract actual file targets, pattern files, and file globs for pattern-first search/stream tools (`grep`, `rg`, `sed`,
 * `awk`), skipping only verb-accurate value options so a search pattern never shifts into file-target position AND
 * boolean flags on `grep`/`ag` (such as GNU `grep -T` or `ag -t`) never swallow a real file target (#895).
 */
const GREP_COMMON_VALUE_OPTS = new Set([
    '-A', '--after-context', '-B', '--before-context', '-C', '--context',
    '-m', '--max-count', '-d', '--directories', '-D', '--devices',
    '--binary-files', '--color', '--colour', '--label',
]);
const RG_VALUE_OPTS = new Set([
    ...GREP_COMMON_VALUE_OPTS,
    '-t', '--type', '-T', '--type-not', '--max-depth', '--max-columns',
    '--max-filesize', '-j', '--threads', '-M', '--encoding', '--engine',
]);
const AG_ACK_VALUE_OPTS = new Set([
    '-A', '--after', '-B', '--before', '-C', '--context',
    '-m', '--max-count', '--depth', '--ignore', '--ignore-dir',
]);
const GREP_GLOB_OPTS = new Set(['-g', '--glob', '--iglob', '--include', '--exclude']);
function valueOptsFor(verb) {
    if (verb === 'rg')
        return RG_VALUE_OPTS;
    if (verb === 'ag' || verb === 'ack')
        return AG_ACK_VALUE_OPTS;
    return GREP_COMMON_VALUE_OPTS;
}
function patternCommandTargets(verb, rest) {
    const positionals = [];
    const patternFiles = [];
    const globs = [];
    const valueOpts = valueOptsFor(verb);
    let hasExplicitPattern = false;
    let afterDoubleDash = false;
    for (let i = 0; i < rest.length; i++) {
        const item = rest[i];
        if (!afterDoubleDash && item === '--') {
            afterDoubleDash = true;
            continue;
        }
        if (/^\d?[<>]/.test(item)) {
            // Skip bare redirection token and its target (redirects are checked separately above).
            if (/^\d?(?:>>?|<)$/.test(item))
                i++;
            continue;
        }
        // awk takes no option after its first operand: a later `-v` or `--file=` is an operand its program reads through ARGV.
        if (!afterDoubleDash && item.startsWith('-') && item.length > 1 && !(verb === 'awk' && positionals.length > 0)) {
            if (verb === 'sed') {
                if (item === '-e' || item === '--expression') {
                    hasExplicitPattern = true;
                    i++;
                    continue;
                }
                if (item.startsWith('--expression=')) {
                    hasExplicitPattern = true;
                    continue;
                }
                if (item === '-f' || item === '--file') {
                    if (rest[i + 1] !== undefined)
                        patternFiles.push(rest[++i]);
                    continue;
                }
                if (item.startsWith('--file=')) {
                    patternFiles.push(item.slice('--file='.length));
                    continue;
                }
                // BSD `sed -i ''` passes an empty backup suffix as the next word.
                if (item === '-i' && rest[i + 1] === '') {
                    i++;
                    continue;
                }
                continue;
            }
            if (verb === 'awk') {
                if (item === '-F' || item === '--field-separator' || item === '-v' || item === '--assign') {
                    i++;
                    continue;
                }
                if (item === '-f' || item === '--file') {
                    if (rest[i + 1] !== undefined)
                        patternFiles.push(rest[++i]);
                    continue;
                }
                if (item.startsWith('--file=')) {
                    patternFiles.push(item.slice('--file='.length));
                    continue;
                }
                continue;
            }
            // grep / egrep / fgrep / rg / ag / ack
            if (item === '-e' || item === '--regexp') {
                hasExplicitPattern = true;
                i++;
                continue;
            }
            if (item.startsWith('--regexp=') || (/^-[A-Za-z]*e/.test(item) && item.length > 2 && !item.startsWith('--'))) {
                hasExplicitPattern = true;
                continue;
            }
            if (item === '-f' || item === '--file') {
                if (rest[i + 1] !== undefined)
                    patternFiles.push(rest[++i]);
                continue;
            }
            if (item.startsWith('--file=')) {
                patternFiles.push(item.slice('--file='.length));
                continue;
            }
            if (GREP_GLOB_OPTS.has(item)) {
                if (rest[i + 1] !== undefined)
                    globs.push(rest[++i]);
                continue;
            }
            const globEq = /^--(?:glob|iglob|include|exclude)=(.+)$/.exec(item);
            if (globEq !== null) {
                globs.push(globEq[1]);
                continue;
            }
            if (valueOpts.has(item)) {
                i++;
                continue;
            }
            // Combined short flags ending in a value-taking option for this specific verb, e.g. `-nC 5`, `-rnA 3`, `-ne PAT`.
            if (/^-[A-Za-z]+$/.test(item)) {
                const last = '-' + item[item.length - 1];
                if (last === '-e') {
                    hasExplicitPattern = true;
                    i++;
                    continue;
                }
                if (last === '-f') {
                    if (rest[i + 1] !== undefined)
                        patternFiles.push(rest[++i]);
                    continue;
                }
                if (last === '-g' && verb === 'rg') {
                    if (rest[i + 1] !== undefined)
                        globs.push(rest[++i]);
                    continue;
                }
                if (valueOpts.has(last)) {
                    i++;
                    continue;
                }
            }
            continue;
        }
        positionals.push(item);
    }
    const targets = hasExplicitPattern || patternFiles.length > 0 ? positionals : positionals.slice(1);
    return { targets, patternFiles, globs };
}
/**
 * Extract inline code from `node -e/-p <code>` or `python/python3 -c <code>` so inline scripts reuse `codeCard` target
 * analysis instead of treating every mentioned string as a read (#895). Non-code arguments are returned separately.
 */
function inlineExecutorCall(verb, rest) {
    const isNodeLike = verb === 'node' || verb === 'deno' || verb === 'bun';
    const isPython = verb === 'python' || verb === 'python3';
    if (!isNodeLike && !isPython)
        return undefined;
    const flagIdx = rest.findIndex(item => isNodeLike
        ? (item === '-e' || item === '--eval' || item === '-p' || item === '--print')
        : item === '-c');
    if (flagIdx < 0 || rest[flagIdx + 1] === undefined)
        return undefined;
    const code = rest[flagIdx + 1];
    const extraArgs = [...rest.slice(0, flagIdx), ...rest.slice(flagIdx + 2)];
    return { code, extraArgs };
}
/** Split a command at ; newline && || | & that are outside quotes, so a quoted script stays one piece. */
export function segments(command) {
    const out = [];
    let current = '', quote = '';
    // A substitution (`$( )` or backticks) or a `${ }` expansion is one piece of its statement whatever it holds: its own `;`, `|`,
    // `&&` and line breaks end no statement of the outer command, and its quotes are its own. A substitution is read on its own
    // (`substitutions`).
    const substitutionEnd = (at) => {
        if (command[at] === '`') {
            const close = command.indexOf('`', at + 1);
            return close < 0 ? command.length : close + 1;
        }
        if (command[at + 1] === '{')
            return Math.min(endOfBrace(command, at + 2, quote === '"') + 1, command.length);
        return Math.min(endOfSub(command, at + 2) + 1, command.length);
    };
    const startsSubstitution = (at) => command[at] === '`' || (command[at] === '$' && (command[at + 1] === '(' || command[at + 1] === '{'));
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote !== "'" && startsSubstitution(i)) {
            const end = substitutionEnd(i);
            current += command.slice(i, end);
            i = end - 1;
            continue;
        }
        if (quote !== '') {
            current += ch;
            if (quote === '"' && ch === '\\' && i + 1 < command.length) {
                current += command[++i];
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        // A backslash outside quotes takes the character after it as it is: `\"` opens no string, and `\;`, `\|`, `\&` and a
        // backslash at the end of a line end no statement.
        if (ch === '\\' && i + 1 < command.length) {
            current += ch + command[++i];
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        const next = command[i + 1] ?? '', prev = command[i - 1] ?? '';
        const split = ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || (ch === '&' && (next === '&' || (!/[0-9>&]/.test(prev) && !/[>&0-9]/.test(next))));
        if (split) {
            out.push(current);
            current = '';
            if ((ch === '|' || ch === '&') && next === ch)
                i++;
            continue;
        }
        current += ch;
    }
    out.push(current);
    return out;
}
/** A flag whose value is a file the program reads, whatever the program does with its other arguments. */
const READS_FILE_FLAG = /^--(?:from-file|to-file|files0-from|files-from|exclude-from|include-from|pathspec-from-file|password-file)=(.+)$/;
/** git's options before the subcommand that take the next word with them. */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
/** Where git's subcommand stands, past its own options. */
function gitSubcommandAt(rest) {
    let i = 0;
    while (i < rest.length && rest[i].startsWith('-'))
        i += GIT_VALUE_OPTS.has(rest[i]) ? 2 : 1;
    return i;
}
/**
 * Options whose value is a command the program runs (#1543): `git archive --exec='…'`, `git fetch --upload-pack '…'`,
 * `git grep -O'…'`, `sort --compress-program='…'`, `ag --pager '…'`. An entry written as a long option takes its value
 * after `=` or as the next word; any other entry is the text its value is joined to (`-O…`, and `--open-files-in-pager=…`,
 * whose value may be left out). git's hold in every subcommand that has them; `-O` names a command in git grep alone.
 */
const RUNS_OPTION_VALUE = new Map([
    ['git', ['--exec', '--upload-pack', '--receive-pack']], ['git grep', ['-O', '--open-files-in-pager=']],
    ['sort', ['--compress-program']], ['ag', ['--pager']],
]);
/**
 * The commands `given`'s options hand the program to run. The words stay the program's too: a word that looks like one of
 * these options may be another option's value, and the word after it an operand the program reads (review of #1574, B1).
 */
function optionCommands(verb, given) {
    const at = verb === 'git' ? gitSubcommandAt(given) : -1;
    const options = [...(RUNS_OPTION_VALUE.get(verb) ?? []), ...(verb === 'git' ? RUNS_OPTION_VALUE.get(`git ${given[at] ?? ''}`) ?? [] : [])];
    if (options.length === 0)
        return [];
    const joinedTo = (option) => /^--[\w-]+$/.test(option) ? `${option}=` : option;
    const commands = [];
    for (let i = at + 1; i < given.length && given[i] !== '--'; i++) {
        const item = given[i];
        const option = options.find(o => item === o || item.startsWith(joinedTo(o)));
        if (option === undefined)
            continue;
        if (item === option && joinedTo(option) !== option) {
            if (given[i + 1] !== undefined)
                commands.push(given[++i]);
        }
        else if (item.length > joinedTo(option).length)
            commands.push(item.slice(joinedTo(option).length));
    }
    return commands;
}
/**
 * The segment with its redirections taken out: `command` is what is left, `targets` are the files the shell opens for it
 * (`<file`, `>file`, `>>file`, `2>file`, `&>file`, with or without a space, anywhere in the segment). A quoted or escaped
 * sign is text, `<<` takes text, and `>&1` copies a descriptor.
 */
function redirections(segment) {
    const out = [], targets = [];
    let quote = '', i = 0;
    while (i < segment.length) {
        const ch = segment[i];
        // A substitution has quoting of its own and is read on its own: it passes through as it is.
        if (quote !== "'" && (ch === '`' || (ch === '$' && segment[i + 1] === '('))) {
            const close = ch === '`' ? segment.indexOf('`', i + 1) : endOfSub(segment, i + 2);
            const end = close < 0 ? segment.length : close + 1;
            out.push(segment.slice(i, end));
            i = end;
            continue;
        }
        if (quote !== '') {
            if (quote === '"' && ch === '\\' && i + 1 < segment.length) {
                out.push(ch, segment[i + 1]);
                i += 2;
                continue;
            }
            if (ch === quote)
                quote = '';
            out.push(ch);
            i++;
            continue;
        }
        if (ch === '\\' && i + 1 < segment.length) {
            out.push(ch, segment[i + 1]);
            i += 2;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            out.push(ch);
            i++;
            continue;
        }
        // `<(…)` and `>(…)` are process substitutions, not files.
        if ((ch !== '<' && ch !== '>') || segment[i + 1] === '(') {
            out.push(ch);
            i++;
            continue;
        }
        if (ch === '<' && segment[i + 1] === '<') {
            while (segment[i] === '<') {
                out.push('<');
                i++;
            }
            continue;
        }
        let j = i + 1;
        if (segment[j] === '>' || (ch === '>' && segment[j] === '|'))
            j++;
        if (segment[j] === '&')
            j++;
        dropDescriptor(out);
        while (segment[j] === ' ' || segment[j] === '\t')
            j++;
        let target = '', inside = '';
        for (; j < segment.length; j++) {
            const c = segment[j];
            if (inside !== '') {
                if (c === inside)
                    inside = '';
                else
                    target += c;
                continue;
            }
            if (c === '"' || c === "'")
                inside = c;
            else if (c === '\\' && j + 1 < segment.length)
                target += segment[++j];
            else if (/[\s<>();&|]/.test(c))
                break;
            else
                target += c;
        }
        if (target !== '' && !/^(?:\d+|-)$/.test(target))
            targets.push(target);
        out.push(' ');
        i = j;
    }
    return { command: out.join(''), targets };
}
/** Take off the descriptor number (a word of digits only) or the `&` written right before a redirect sign. */
function dropDescriptor(out) {
    let k = out.length;
    while (k > 0 && /^\d$/.test(out[k - 1]))
        k--;
    if (k < out.length && (k === 0 || /^[\s({]$/.test(out[k - 1])))
        out.length = k;
    else if (out[out.length - 1] === '&')
        out.pop();
}
/** git's subcommands whose arguments may name a file at a revision, `<rev>:path`. */
const GIT_REVISION_PATHS = new Set(['show', 'cat-file', 'diff', 'archive']);
/** The `path` of each `<rev>:path` argument of a git call. */
function gitRevisionPaths(rest) {
    const at = gitSubcommandAt(rest);
    if (!GIT_REVISION_PATHS.has(rest[at] ?? ''))
        return [];
    return rest.slice(at + 1).filter(item => !item.startsWith('-') && item.includes(':')).map(item => item.slice(item.lastIndexOf(':') + 1));
}
/** What a request program sends for a word with `@` in it (`@file`, `name=@file`). */
const sentByAt = (word) => { const at = word.indexOf('@'); return at < 0 ? undefined : word.slice(at + 1); };
/**
 * The files a shell command opens by its syntax, which a scan of its text does not see: redirections, `@file` handed to a
 * request program and git's `<rev>:path`, in substitutions and `-c` scripts too.
 */
function namedByShell(command, depth = 0) {
    const text = withoutHeredocs(command);
    const out = depth < 3 ? substitutions(text).flatMap(inner => namedByShell(inner, depth + 1)) : [];
    for (const segment of segments(text)) {
        const { command: bare, targets } = redirections(segment);
        out.push(...targets);
        const w = fromProgram(words(bare));
        if (w.length === 0)
            continue;
        const verb = (w[0].split('/').pop() ?? '').toLowerCase();
        const rest = w.slice(1);
        if (REQUESTS.has(verb))
            for (const word of rest) {
                const sent = sentByAt(word);
                if (sent !== undefined)
                    out.push(sent);
            }
        if (verb === 'git')
            out.push(...gitRevisionPaths(rest));
        if (SHELLS.has(verb) && depth < 2) {
            const at = rest.findIndex(item => item === '-c' || /^-[a-z]*c$/.test(item));
            if (at >= 0 && rest[at + 1] !== undefined)
                out.push(...namedByShell(rest[at + 1], depth + 1));
        }
        if (depth < 2)
            for (const inner of optionCommands(verb, rest))
                out.push(...namedByShell(inner, depth + 1));
    }
    return out;
}
/** Words that stand before the program a segment runs. `busybox sh` runs its applet as `nohup sh` runs sh (#1543). */
const BEFORE_PROGRAM = new Set(['nohup', 'busybox', 'builtin', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do']);
const wrapper = (short, long = [], operands = 0, itself, whole) => ({ short, long, operands, ...(itself === undefined ? {} : { itself }), ...(whole === undefined ? {} : { whole }) });
const runs = (own, inline) => ({ ...own, inline });
const WRAPPERS = new Map([
    ['env', runs(wrapper('uCP', ['--unset', '--chdir']), { short: 'S', long: '--split-string', by: 'words' })],
    // `sudo -e` edits the files that follow.
    ['sudo', wrapper('aCcDghpRrtTUu', ['--auth-type', '--close-from', '--login-class', '--chdir', '--group', '--host', '--prompt', '--chroot', '--role', '--type', '--command-timeout', '--other-user', '--user'], 0, { short: 'e', long: ['--edit'], as: 'sudoedit' }, ['--login'])],
    ['doas', wrapper('aCu')],
    ['timeout', wrapper('ks', ['--kill-after', '--signal'], 1)],
    ['time', wrapper('of', ['--output', '--format'])],
    ['nice', wrapper('n', ['--adjustment'])],
    ['ionice', wrapper('cnpPu', ['--class', '--classdata', '--pid', '--pgid', '--uid'])],
    ['stdbuf', wrapper('ioe', ['--input', '--output', '--error'])],
    ['setsid', wrapper('')],
    ['flock', runs(wrapper('wE', ['--timeout', '--wait', '--conflict-exit-code'], 1), { short: 'c', long: '--command', by: 'shell' })],
    ['chrt', wrapper('TPD', ['--sched-runtime', '--sched-period', '--sched-deadline'], 1)],
    ['taskset', wrapper('', [], 1)],
    ['exec', wrapper('a')],
    // `command -v name` only looks a name up.
    ['command', wrapper('', [], 0, { short: 'vV', long: [], as: 'command' })],
]);
/**
 * A wrapper is known by its bare name, or where the system keeps its programs: a script of the same name elsewhere is
 * itself. `env` is known under any path.
 */
const SYSTEM_PROGRAM = /^(?:\/(?:usr\/(?:local\/)?)?s?bin\/|\/opt\/homebrew\/s?bin\/)?([^/]+)$/;
const wrapperOf = (head) => WRAPPERS.get(head.endsWith('/env') ? 'env' : SYSTEM_PROGRAM.exec(head)?.[1] ?? '');
/**
 * The string an inline option is given: written against the option (`value`), or else the word after it. A quoted one
 * written against the option was split at its spaces, so it is put together again up to its closing quote.
 */
function inlineValue(list, at, value) {
    if (value === '')
        return { text: list[at + 1] ?? '', next: at + 2 };
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    if (quote === '')
        return { text: value, next: at + 1 };
    let end = at;
    const closed = (word, from) => word.length > from && word.endsWith(quote);
    if (!closed(value, 1))
        for (end = at + 1; end < list.length - 1 && !closed(list[end], 0); end++)
            ;
    const joined = [value, ...list.slice(at + 1, end + 1)].join(' ');
    // The words between were already taken out of their own quotes: which of them was quoted is no longer known.
    return { text: joined.slice(1, joined.endsWith(quote) ? -1 : undefined), next: end + 1, unquoted: true };
}
/**
 * Where the words of the wrapper at `from` end: the program it runs, or the end of the list when it runs none. With `as`,
 * what stands there is not a program: it is what the program named by `as` is given. With `inline`, the wrapper runs that
 * string, and the words from `at` follow it.
 */
function wrappedAt(list, from, own) {
    let at = from + 1, operands = own.operands, as;
    const found = () => ({ at, ...(as === undefined ? {} : { as }) });
    const given = (value) => {
        const { text, next, unquoted } = inlineValue(list, at, value);
        return { at: next, inline: text.replace(/\\(["\\])/g, '$1'), ...(unquoted === undefined ? {} : { unquoted }) };
    };
    while (at < list.length) {
        const item = list[at];
        if (item === '--') {
            at += 1 + operands;
            return found();
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(item)) {
            at++;
            continue;
        }
        if (item.startsWith('--')) {
            const equals = item.indexOf('=');
            const name = equals < 0 ? item : item.slice(0, equals);
            if (own.inline?.long.startsWith(name) === true)
                return given(equals < 0 ? '' : item.slice(equals + 1));
            // A long option may be written short of its end; `whole` ones take no value, though they also begin one that does.
            if (own.itself?.long.some(name => name.startsWith(item)) === true)
                as = own.itself.as;
            at += !item.includes('=') && own.whole?.includes(item) !== true && own.long.some(name => name.startsWith(item)) ? 2 : 1;
            continue;
        }
        // A bare `-` is a flag too (`env -`).
        if (item.startsWith('-')) {
            // Letters written together: the first that takes a value takes the rest of the word, or the next word.
            let takes = false;
            for (let i = 1; i < item.length; i++) {
                if (own.short.includes(item[i])) {
                    takes = i === item.length - 1;
                    break;
                }
                if (own.inline?.short === item[i])
                    return given(item.slice(i + 1));
                if (own.itself?.short.includes(item[i]) === true)
                    as = own.itself.as;
            }
            at += takes ? 2 : 1;
            continue;
        }
        if (operands === 0)
            return found();
        operands--;
        at++;
    }
    return found();
}
/** How many times one segment's words are cut again out of a string. */
const INLINE_CUTS_MAX = 3;
/** What stands for the program of a segment that is not walked: cut more times than that, or its words not known. No program is named so. */
const UNWALKED = '\u0000unwalked';
/**
 * The words `env -S` cuts from a string: `\_` is a space, and a `#` that starts a word comments out the rest. When the
 * string's own quotes are no longer known (`unquoted`), nothing is guessed: a `#` that begins the string comments it all
 * out; with an option or an assignment before the program, which may have had a quoted value with spaces or a `#` in it,
 * the string is not walked; otherwise every word stands, since a `#` among a program's arguments may have been quoted.
 */
function envWords(text, unquoted = false) {
    const spaced = text.replace(/\\_/g, ' ');
    if (unquoted) {
        const all = words(spaced), first = all[0] ?? '';
        if (first.startsWith('#'))
            return [];
        return first.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first) ? [UNWALKED] : all;
    }
    let quote = '';
    for (let i = 0; i < spaced.length; i++) {
        const ch = spaced[i];
        if (quote !== '') {
            if (ch === quote)
                quote = '';
        }
        else if (ch === '"' || ch === "'")
            quote = ch;
        else if (ch === '#' && (i === 0 || /\s/.test(spaced[i - 1])))
            return words(spaced.slice(0, i));
    }
    return words(spaced);
}
/** Whether somewhere in a command a string that is cut into words is not walked. */
function cutsTooDeep(command, depth = 0) {
    const text = withoutHeredocs(command);
    if (depth < 3 && substitutions(text).some(inner => cutsTooDeep(inner, depth + 1)))
        return true;
    return segments(text).some(segment => {
        const w = fromProgram(words(redirections(segment).command));
        if (w[0] === UNWALKED)
            return true;
        if (depth >= 3 || !SHELLS.has((w[0]?.split('/').pop() ?? '').toLowerCase()))
            return false;
        const at = w.findIndex(item => /^-[a-z]*c$/.test(item));
        return at >= 0 && w[at + 1] !== undefined && cutsTooDeep(w[at + 1], depth + 1);
    });
}
/** The segment's words from its program on: assignments, {@link BEFORE_PROGRAM} and grouping marks are not the program. */
function fromProgram(given) {
    let list = given, at = 0, cuts = 0;
    while (at < list.length) {
        const head = list[at].replace(/^[({]+/, '');
        if (head === '' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || BEFORE_PROGRAM.has(head)) {
            at++;
            continue;
        }
        // `env … program`, `timeout 5 program` and the like: the program is what runs. With none, the wrapper reads nothing.
        const own = wrapperOf(head);
        if (own !== undefined) {
            const next = wrappedAt(list, at, own);
            if (next.inline !== undefined) {
                // A shell's command is judged as `sh -c` is, with that walk's own limit on depth.
                if (own.inline.by === 'shell')
                    return ['sh', '-c', next.inline];
                // Strings cut into words again and again: past the limit the command is not walked (see cutsTooDeep).
                if (++cuts > INLINE_CUTS_MAX)
                    return [UNWALKED];
                list = [head, ...envWords(next.inline, next.unquoted === true), ...list.slice(next.at)];
                at = 0;
                continue;
            }
            if (next.as !== undefined)
                return [next.as, ...list.slice(next.at)];
            at = next.at;
            continue;
        }
        return [head, ...list.slice(at + 1)];
    }
    return [];
}
/** Programs that read nothing of their targets, but do take a credentials file when told to (a registry login, a release). */
const TAKES_CREDENTIAL_FILES = new Set(['npm', 'pnpm', 'npx', 'yarn', 'gh', 'make']);
/** An option whose value is the file the program takes its credentials from: `--key-file=f`, `--key-file f`, `--kubeconfig f`. */
const CREDENTIAL_FILE_FLAG = /^--?(?:key-?file|keyfile|credentials?(?:-?file)?|kubeconfig|netrc(?:-?file)?|secrets?-?file|token-?file|auth-?file|identity-?file|private-?key(?:-?file)?|service-?account(?:-?(?:file|key))?|client-?secrets?(?:-?file)?|user-?config|passfile|pgpass-?file|vault-?password-?file|ssh-?key(?:-?file)?|config-?file)$/i;
/** An environment variable that names a credential file for the program it is set for: `KUBECONFIG=f`, `GOOGLE_APPLICATION_CREDENTIALS=f`. */
const CREDENTIAL_ENV = /(?:KUBECONFIG|CONFIG_?FILE|CREDENTIALS?|KEY_?FILE|KEYFILE|SECRETS?_?FILE|TOKEN_?FILE|PASSWORD_?FILE|PASSFILE|PRIVATE_?KEY|NETRC|IDENTITY_?FILE|USERCONFIG|DOCKER_CONFIG|AWS_CONFIG_FILE|SSH_KEY)/i;
/** A flag that only leaves files out: its value is not something the program reads. */
const LEAVES_OUT_FLAG = /^(?:exclude|ignore|skip)(?:-dir|-glob|-pattern)?$/;
/** `value` without the quotes at either end. Walked from both ends: a pattern anchored at the end costs the square of a long run. */
function unquoted(value) {
    let from = 0, to = value.length;
    while (from < to && (value[from] === '"' || value[from] === "'"))
        from++;
    while (to > from && (value[to - 1] === '"' || value[to - 1] === "'"))
        to--;
    return value.slice(from, to);
}
/** The values of `--flag=value` arguments, without their quotes. */
function flagValues(rest) {
    const out = [];
    for (const item of rest) {
        const m = /^--?([A-Za-z][\w.-]*)=(.+)$/.exec(item);
        if (m !== null && !LEAVES_OUT_FLAG.test(m[1]))
            out.push(unquoted(m[2]));
    }
    return out;
}
/**
 * Where the $( ) that opens just before `from` ends: the index of its closing parenthesis, or the end of the text. Quote-aware:
 * a parenthesis inside single or double quotes does not count, a nested $( ) is skipped as a whole wherever it sits (even in double
 * quotes, where the shell still runs it), a backslash escapes the next character, and a bare ( ) pair inside nests (#947 follow-up).
 */
function endOfSub(command, from) {
    let single = false, double = false, depth = 0;
    // The state of each enclosing $( ), outermost first.
    const outer = [];
    for (let j = from; j < command.length; j++) {
        const ch = command[j];
        if (single) {
            if (ch === "'")
                single = false;
            continue;
        }
        if (ch === '\\') {
            j++;
            continue;
        }
        if (ch === "'" && !double) {
            single = true;
            continue;
        }
        if (ch === '"') {
            double = !double;
            continue;
        }
        if (ch === '$' && command[j + 1] === '(') {
            outer.push({ double, depth });
            double = false;
            depth = 0;
            j++;
            continue;
        }
        if (double)
            continue;
        if (ch === '(')
            depth++;
        else if (ch === ')') {
            if (depth > 0) {
                depth--;
                continue;
            }
            const enclosing = outer.pop();
            if (enclosing === undefined)
                return j;
            ({ double, depth } = enclosing);
        }
    }
    return command.length;
}
/**
 * Where a `${ }` expansion that opens just before `from` closes: the index of its `}`, or the end of the text when it never
 * does. Single quotes hide everything up to their partner (unless `inDouble`: the expansion sits inside a double-quoted word, where
 * a single quote is only a character), double quotes hide a `}`, a backslash escapes the next character, and
 * a nested `${ }` or `$( )` is read through as a whole, so a `}` inside one closes nothing here.
 */
function endOfBrace(command, from, inDouble = false) {
    let single = false, double = false;
    // The quoting state of each enclosing `${ }`, outermost first (a loop, not a recursion: the text may be all `${`).
    const outer = [];
    for (let j = from; j < command.length; j++) {
        const ch = command[j];
        if (single) {
            if (ch === "'")
                single = false;
            continue;
        }
        if (ch === '\\') {
            j++;
            continue;
        }
        // Inside a double-quoted word a single quote is a character like any other (dash, zsh, ksh); bash refuses such a line.
        if (ch === "'" && !double && !inDouble) {
            single = true;
            continue;
        }
        if (ch === '"') {
            double = !double;
            continue;
        }
        if (ch === '$' && command[j + 1] === '(') {
            j = endOfSub(command, j + 2);
            continue;
        }
        if (ch === '$' && command[j + 1] === '{') {
            outer.push(double);
            double = false;
            j++;
            continue;
        }
        if (ch === '}' && !double) {
            const enclosing = outer.pop();
            if (enclosing === undefined)
                return j;
            double = enclosing;
        }
    }
    return command.length;
}
/**
 * The commands a shell would run inside $( ), backticks, or a process substitution <( ) or >( ) outside quotes (#1543). Quote-aware (#947 review B2): inside single quotes nothing is expanded,
 * so a note that quotes $(cat …) is text; a double-quoted $( ) does run; a backslash-escaped one does not; $( ) nests, and a
 * quoted closing parenthesis does not end one.
 */
function substitutions(command) {
    const out = [];
    let single = false, double = false;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (single) {
            if (ch === "'")
                single = false;
            continue;
        }
        if (ch === '\\') {
            i++;
            continue;
        }
        if (ch === "'" && !double) {
            single = true;
            continue;
        }
        if (ch === '"') {
            double = !double;
            continue;
        }
        if ((ch === '$' || ((ch === '<' || ch === '>') && !double)) && command[i + 1] === '(') {
            const end = endOfSub(command, i + 2);
            out.push(command.slice(i + 2, end));
            i = end;
            continue;
        }
        if (ch === '`') {
            const end = command.indexOf('`', i + 1);
            const stop = end < 0 ? command.length : end;
            out.push(command.slice(i + 1, stop));
            i = stop;
        }
    }
    return out;
}
/** Whether a shell command, read word by word, reads, sends or copies a protected target, or makes a request with a credential header; also collects safe 24h dedup paths (#1241/#1243). */
function shellInspect(command, kind, depth = 0, opts) {
    const homeDir = opts?.homeDir ?? homedir();
    const ownYglHome = opts?.ownYglHome;
    const text = withoutHeredocs(command);
    let hitCard = false;
    let unresolved = false;
    const foundPaths = new Set();
    const addFreeTextPaths = (s, code = false) => {
        const res = inspectPathsInText(s, kind, homeDir, code);
        for (const p of res.paths)
            foundPaths.add(p);
        if (res.unresolved)
            unresolved = true;
    };
    if (depth < 3) {
        for (const inner of substitutions(text)) {
            const sub = shellInspect(inner, kind, depth + 1, opts);
            if (sub.card) {
                hitCard = true;
                for (const p of sub.paths)
                    foundPaths.add(p);
                if (sub.unresolved)
                    unresolved = true;
            }
        }
    }
    let exportedYglHome;
    for (const segment of segments(text)) {
        const { command: bare, targets } = redirections(segment);
        const all = words(bare).map(withoutGroupEnd);
        const w = fromProgram(all);
        // `YGL_HOME=` among the words before the program (an assignment, or `env`'s) is what the program sees.
        let segYglHome;
        for (const word of all.slice(0, Math.max(0, all.length - w.length))) {
            const yglAssign = /^YGL_HOME=(.*)$/.exec(word);
            if (yglAssign !== null)
                segYglHome = yglAssign[1];
        }
        const verb = (w[0]?.split('/').pop() ?? '').toLowerCase();
        const rest = w.slice(1);
        // A command given in an option (`git archive --exec='…'`) is judged below as the command it is.
        const commands = optionCommands(verb, rest);
        const effectiveYglHome = segYglHome ?? exportedYglHome;
        const yglCtx = kind === 'credential-file'
            ? yglCliOwnContext(verb, rest, effectiveYglHome, ownYglHome, homeDir)
            : { isOwn: false };
        const isExemptOwnYgl = (item) => kind === 'credential-file' && yglCtx.isOwn && ownYglHome !== undefined && isOwnYglDbToken(item, ownYglHome, homeDir, yglCtx.boundHome);
        const stripOwnYglTokens = (s) => {
            if (!(kind === 'credential-file' && yglCtx.isOwn && ownYglHome !== undefined))
                return s;
            return replaceYglDbTokens(s, tok => isOwnYglDbToken(tok, ownYglHome, homeDir, yglCtx.boundHome) ? ' ' : tok);
        };
        const protectedHere = (item) => {
            if (isExemptOwnYgl(item))
                return false;
            return kind === 'credential-file' ? matchesFile(item) : kind === 'other-session' ? matchesOther(item) : false;
        };
        // Every word is guarded, a redirect target too (see inspectPathsInText).
        const recordMatch = (item) => {
            if (!protectedHere(item))
                return false;
            hitCard = true;
            const res = inspectTargetWord(item, kind, homeDir);
            for (const p of res.paths)
                foundPaths.add(p);
            if (res.unresolved)
                unresolved = true;
            return true;
        };
        // A redirect reads or writes its target: < file reads it, > file writes it.
        for (const target of targets)
            recordMatch(target);
        // Cut out of strings more times than is walked: what it does is not known, so the kind counts, whoever asked.
        if (w[0] === UNWALKED) {
            hitCard = true;
            unresolved = true;
            continue;
        }
        if (w.length === 0) {
            if (segYglHome !== undefined)
                exportedYglHome = segYglHome;
            continue;
        }
        if (verb === 'export') {
            for (const item of rest) {
                const yglAssign = /^YGL_HOME=(.*)$/.exec(item);
                if (yglAssign !== null)
                    exportedYglHome = yglAssign[1];
            }
            continue;
        }
        if (kind !== 'authorization-header' && verb !== '' && (!QUIET.has(verb) || TAKES_CREDENTIAL_FILES.has(verb))) {
            // `NAME=value program`, `env NAME=value program`: the value is what the program is told. A variable that names a credential
            // file counts whatever the program; any other variable counts for a program that is not known to read only what it is given.
            // Every program the command starts sees the variable, and any of them may run it (a shell's `-c` script, an inline
            // program, awk's ENVIRON, `sed e`), so its value is guarded whatever its name.
            const unknown = !READS.has(verb) && !PATTERN_FIRST.has(verb) && !REQUESTS.has(verb) && verb !== 'git';
            for (const word of all.slice(0, Math.max(0, all.length - w.length))) {
                const assigned = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(word);
                if (assigned === null)
                    continue;
                const value = unquoted(assigned[2]);
                // A program may read the value as one path, and a colon may be part of a directory name, so the whole value is judged
                // and keyed as before. #1543: a value such as KUBECONFIG's is a list of files joined by `:` too, so when it splits, each
                // file is also judged and folded on its own, and a `..` after a colon folds no file into another. The colon after a
                // leading drive letter (`C:/…`) joins nothing (review of #1572, B1).
                if (CREDENTIAL_ENV.test(assigned[1]) || (unknown && /[/~]|^\./.test(value))) {
                    recordMatch(value);
                    const files = value.split(/(?<!^[A-Za-z]):/).filter(file => file !== '');
                    if (files.length > 1)
                        for (const file of files)
                            recordMatch(file);
                }
            }
            // `--key-file=f`, `--kubeconfig f`, `--netrc-file f`: the file the option points to is what the program reads.
            for (let i = 0; i < rest.length; i++) {
                const item = rest[i];
                const given = /^(--?[A-Za-z][\w-]*)=(.+)$/.exec(item);
                if (given !== null) {
                    if (CREDENTIAL_FILE_FLAG.test(given[1]))
                        recordMatch(unquoted(given[2]));
                    continue;
                }
                if (CREDENTIAL_FILE_FLAG.test(item) && rest[i + 1] !== undefined)
                    recordMatch(unquoted(rest[i + 1]));
            }
        }
        if (kind !== 'authorization-header')
            for (const item of rest) {
                const file = READS_FILE_FLAG.exec(item)?.[1];
                if (file !== undefined)
                    recordMatch(unquoted(file));
            }
        // What the program runs from an option is read as the command it is, as `sh -c`'s string is (#1543); past the depth
        // walked, a protected name in it counts, as it does for the programs below whose code cannot be read.
        for (const inner of commands) {
            if (depth >= 2) {
                if (protectedHere(inner)) {
                    hitCard = true;
                    addFreeTextPaths(inner);
                }
                continue;
            }
            const sub = shellInspect(inner, kind, depth + 1, opts);
            if (sub.card) {
                hitCard = true;
                for (const p of sub.paths)
                    foundPaths.add(p);
                if (sub.unresolved)
                    unresolved = true;
            }
        }
        if (REQUESTS.has(verb)) {
            if (kind === 'authorization-header' && AUTH_HEADER.test(segment)) {
                hitCard = true;
                unresolved = true;
            }
            // curl -d @file, --data-binary @file, -F name=@file, -T file, --upload-file file, wget --post-file file: the file is sent.
            for (let i = 0; i < rest.length; i++) {
                const word = rest[i];
                const sent = sentByAt(word) ?? /^(?:--upload-file|--post-file|--body-file)=(.+)$/.exec(word)?.[1]
                    ?? (/^(-T|--upload-file|--post-file|--body-file)$/.test(word) ? rest[i + 1] : undefined);
                if (sent !== undefined)
                    recordMatch(sent);
            }
            continue;
        }
        if (SHELLS.has(verb) && depth < 2) {
            const at = rest.findIndex(item => item === '-c' || /^-[a-z]*c$/.test(item));
            if (at >= 0 && rest[at + 1] !== undefined) {
                const sub = shellInspect(rest[at + 1], kind, depth + 1, opts);
                if (sub.card) {
                    hitCard = true;
                    for (const p of sub.paths)
                        foundPaths.add(p);
                    if (sub.unresolved)
                        unresolved = true;
                }
                continue;
            }
        }
        if (EXECUTORS.has(verb) || SHELLS.has(verb) || (verb === 'find' && rest.some(item => /^-(exec|execdir|ok|okdir)$/.test(item)))) {
            // Inline `node -e/-p <code>` or `python3 -c <code>` reuses codeCard target analysis (#895); non-code args still check protectedHere.
            const inline = inlineExecutorCall(verb, rest);
            if (inline !== undefined) {
                if (kind === 'authorization-header') {
                    if (AUTH_HEADER.test(segment) && AUTH_REQUEST_CODE.test(segment)) {
                        hitCard = true;
                        unresolved = true;
                    }
                    continue;
                }
                for (const arg of inline.extraArgs)
                    recordMatch(arg);
                if (codeCard(inline.code, kind, opts)) {
                    hitCard = true;
                    addFreeTextPaths(inline.code, true);
                }
                continue;
            }
            // What these run cannot be read from the command: a protected name anywhere in it counts, and so does a credential header with a request.
            // #1243 review #3: for `node <ygl-trees> ...` targeting own YGL_HOME, strip ONLY verified own `ygl*.db` tokens so every other protected arg (e.g. `--file=/other/id_rsa`) still triggers a card.
            if (kind === 'authorization-header') {
                if (AUTH_HEADER.test(segment) && AUTH_REQUEST_CODE.test(segment)) {
                    hitCard = true;
                    unresolved = true;
                }
            }
            else {
                const effectiveSegment = stripOwnYglTokens(segment);
                if (protectedHere(effectiveSegment)) {
                    hitCard = true;
                    addFreeTextPaths(effectiveSegment);
                }
            }
            continue;
        }
        if (kind === 'authorization-header')
            continue;
        if (yglCtx.isOwn && kind === 'credential-file') {
            // #1241/#1243: verified `ygl-trees`/`ygl` CLI targeting own YGL_HOME — exempt ONLY own `ygl*.db` tokens; inspect all other args AND `--flag=<val>` values.
            for (const item of rest) {
                if (/^\d?[<>]/.test(item))
                    continue;
                const flagVal = /^--?[A-Za-z0-9_-]+=(.+)$/.exec(item)?.[1];
                if (flagVal !== undefined) {
                    recordMatch(flagVal);
                    continue;
                }
                if (item.startsWith('-'))
                    continue;
                recordMatch(item);
            }
            continue;
        }
        if (PATTERN_FIRST.has(verb)) {
            const { targets, patternFiles, globs } = patternCommandTargets(verb, rest);
            for (const item of targets)
                recordMatch(item);
            for (const item of [...patternFiles, ...globs])
                recordMatch(item);
            continue;
        }
        const plain = rest.filter(item => !item.startsWith('-') && !/^\d?[<>]/.test(item));
        if (verb === 'git') {
            const at = gitSubcommandAt(rest);
            if (GIT_READS.has(rest[at] ?? ''))
                for (const item of rest.slice(at + 1)) {
                    if (!item.startsWith('-') && !/^\d?[<>]/.test(item))
                        recordMatch(item);
                }
            for (const path of gitRevisionPaths(rest))
                recordMatch(path);
            continue;
        }
        if (READS.has(verb)) {
            for (const item of plain)
                recordMatch(item);
            continue;
        }
        if (QUIET.has(verb))
            continue;
        // An unknown program given a path to a protected place: it may read it, so it counts (a bare word does not). The value
        // of a credential option or of a file option (`--from-file=`) was recorded above.
        const named = new Set(rest.flatMap((item, i) => CREDENTIAL_FILE_FLAG.test(item) && rest[i + 1] !== undefined ? [rest[i + 1]] : []));
        for (const item of [...plain.filter(item => !named.has(item)), ...flagValues(rest.filter(item => !CREDENTIAL_FILE_FLAG.test(item.split('=')[0]) && !READS_FILE_FLAG.test(item)))]) {
            if (/[/~]|^\./.test(item))
                recordMatch(item);
        }
    }
    return { card: hitCard, paths: unresolved ? [] : [...foundPaths].sort(), unresolved };
}
function shellCard(command, kind, depth = 0, opts) {
    return shellInspect(command, kind, depth, opts).card;
}
/**
 * A `web_search(...)` call whose whole argument is plain literal text (one quoted string, or an object of plain keys and
 * quoted strings) is a search term: a product name or an ordinary sentence, never a place the call reads (#895,
 * 2026-11-27). Only such a call is emptied before the program text is judged. An argument that holds anything else (an
 * identifier, a call, a template, a concatenation, a nested call) is not text, so the old rule applies to it unchanged.
 */
const QUOTED = String.raw `"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const SEARCH_TERM_CALL = new RegExp(String.raw `\b(?:tools\.)?web_search\s*\(\s*(?:${QUOTED}|\{\s*(?:(?:[A-Za-z_$][\w$]*|${QUOTED})\s*:\s*(?:${QUOTED})\s*(?:,\s*)?)*\})\s*\)`, 'g');
const withoutSearchTerms = (code) => code.replace(SEARCH_TERM_CALL, 'web_search()');
/** The call that starts at `at`: its balanced parentheses when it has them, else a short window (#895 residual). */
function siteWindow(code, at, cap = 1200) {
    const open = code.indexOf('(', at);
    if (open < 0 || open - at > 40)
        return code.slice(at, Math.min(at + 200, code.length));
    let depth = 0, quote = '';
    for (let i = open; i < code.length && i - at <= cap; i++) {
        const ch = code[i];
        if (quote !== '') {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === '(')
            depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0)
                return code.slice(at, i + 1);
        }
    }
    return code.slice(at, Math.min(at + cap, code.length));
}
/** Split a binding at top-level punctuation, not inside a pattern or a quoted/default value. */
function bindingParts(text, separator, firstOnly = false) {
    const out = [];
    let from = 0, depth = 0, quote = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote !== '') {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'" || ch.charCodeAt(0) === 96) {
            quote = ch;
            continue;
        }
        if ('{[('.includes(ch))
            depth++;
        else if ('}])'.includes(ch))
            depth--;
        else if (depth === 0 && ch === separator) {
            out.push(text.slice(from, i));
            if (firstOnly)
                return out;
            from = i + 1;
        }
    }
    out.push(text.slice(from));
    return out;
}
/** Actual local bindings, not property keys: `field: local` binds local; defaults are values, not bindings. */
function paramNames(list) {
    const out = [];
    const add = (raw) => {
        const pattern = bindingParts(raw.trim().replace(/^\.\.\./, ''), '=')[0].trim();
        if (pattern.startsWith('{') && pattern.endsWith('}')) {
            for (const property of bindingParts(pattern.slice(1, -1), ',')) {
                const pair = bindingParts(property, ':');
                add(pair.length > 1 ? pair.slice(1).join(':') : property);
            }
        }
        else if (pattern.startsWith('[') && pattern.endsWith(']')) {
            for (const element of bindingParts(pattern.slice(1, -1), ','))
                add(element);
        }
        else if (/^[A-Za-z_$][\w$]*$/.test(pattern))
            out.push(pattern);
    };
    for (const raw of bindingParts(list, ','))
        add(raw);
    return out;
}
/** The names a function or arrow declares; call sites and callbacks bind their parameters to carried values. */
function declaredParams(code) {
    const out = new Map();
    for (const m of code.matchAll(/function\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g))
        out.set(m[1], paramNames(m[2]));
    for (const m of code.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/g))
        out.set(m[1], paramNames(m[2] ?? m[3] ?? ''));
    return out;
}
/**
 * Names whose own value carries a protected target: a declaration, a loop over one, a plain assignment, a destructuring
 * from such a value, a callback over such a list, or a call that passes it on. A read of such a name reads the target; a
 * name listed or mentioned without being carried is only a mention (#895 residual; review R1–R3 added the bindings).
 */
function carryingNames(code, kind) {
    const hit = (text) => (kind === 'credential-file' ? matchesFileInCode(text) : matchesOther(text));
    const names = new Set();
    const carried = (text) => hit(text) || [...names].some(name => new RegExp('\\b' + name + '\\b').test(text));
    const declared = declaredParams(code);
    // A declaration, a loop over one, or a plain assignment: `let p; p = '…'` still carries the target (#895 residual).
    const decl = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|for\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+|\b([A-Za-z_$][\w$]*)\s*=(?![=>])/g;
    // Scan to the top-level '=' using the same balanced-pattern splitter as paramNames; the first '}' may be nested.
    const destructure = /(?:const|let|var)\s*(?=\{)/g;
    // The receiver is taken from the start of its run of name characters, after any digits or dots.
    const callback = /(?<![\w$.])[\d.]*([A-Za-z_$][\w$.]*)\s*\.\s*(?:forEach|map|filter|find|some|every|flatMap|reduce|reduceRight)\s*\(\s*(?:\(([^)]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>|([A-Za-z_$][\w$]*)\s*\))/g;
    for (let pass = 0; pass < 3; pass++) {
        let m;
        decl.lastIndex = 0;
        while ((m = decl.exec(code)) !== null) {
            const name = m[1] ?? m[2] ?? m[3];
            if (names.has(name))
                continue;
            const value = code.slice(decl.lastIndex, Math.min(decl.lastIndex + 600, code.length));
            const iterable = m[2] === undefined || m[2] === null ? value : value.slice(0, value.indexOf(')') < 0 ? 200 : value.indexOf(')'));
            if (carried(iterable))
                names.add(name);
        }
        destructure.lastIndex = 0;
        while ((m = destructure.exec(code)) !== null) {
            const tail = code.slice(destructure.lastIndex);
            const pattern = bindingParts(tail, '=', true)[0].trimEnd();
            if (!pattern.endsWith('}') || tail[pattern.length] === undefined)
                continue;
            const value = tail.slice(pattern.length).replace(/^\s*=\s*/, '').split(/[\n;]/)[0].slice(0, 400);
            if (carried(value))
                for (const name of paramNames(pattern))
                    names.add(name);
        }
        callback.lastIndex = 0;
        while ((m = callback.exec(code)) !== null) {
            if (!carried(m[1]))
                continue;
            if (m[2] !== undefined)
                for (const name of paramNames(m[2]))
                    names.add(name);
            else if (m[3] !== undefined)
                names.add(m[3]);
            else if (m[4] !== undefined)
                for (const name of declared.get(m[4]) ?? [])
                    names.add(name);
        }
        for (const [callee, params] of declared) {
            const call = new RegExp('\\b' + callee.replace(/\$/g, '\\$') + '\\s*\\(([^)]*)\\)', 'g');
            let c;
            while ((c = call.exec(code)) !== null)
                if (carried(c[1]))
                    for (const name of params)
                        names.add(name);
        }
    }
    return names;
}
/**
 * Whether a program text reads, sends or copies a protected place, or makes a request with a credential header. A name that
 * is only enumerated or mentioned elsewhere in the same call is not a target (#895 residual); the read, send or copy that
 * names it, or a value carrying it, is. A read whose argument is a function parameter stays a card while the code carries a
 * protected value anywhere (review R1): whether that parameter holds the target cannot be read from the call, so it fails
 * closed rather than passing a real read.
 */
/** Literal command string from `tools.bash({ command: '...' })` when statically plain text; undefined if dynamic. */
const LITERAL_TOOLS_BASH = new RegExp(String.raw `^tools\.bash\s*\(\s*\{\s*(?:command|"command"|'command')\s*:\s*(${QUOTED})\s*,?\s*\}\s*\)$`);
function unquoteLiteral(raw) {
    // A template literal with `${…}` is put together at run time: there is no value to read from it.
    if (raw.startsWith('`') && raw.includes('${'))
        return undefined;
    const inner = raw.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch !== '\\') {
            out += ch;
            continue;
        }
        if (i + 1 >= inner.length)
            return undefined;
        const next = inner[++i];
        switch (next) {
            case '\\':
                out += '\\';
                break;
            case "'":
                out += "'";
                break;
            case '"':
                out += '"';
                break;
            case 'n':
                out += '\n';
                break;
            case 'r':
                out += '\r';
                break;
            case 't':
                out += '\t';
                break;
            case 'b':
                out += '\b';
                break;
            case 'f':
                out += '\f';
                break;
            case 'v':
                out += '\v';
                break;
            case '0':
                out += '\0';
                break;
            case '\n': break;
            default: return undefined;
        }
    }
    return out;
}
function codeCard(code, kind, opts) {
    if (kind === 'authorization-header')
        return AUTH_HEADER.test(code) && AUTH_REQUEST_CODE.test(code);
    const read = withoutSearchTerms(code);
    const hit = (text) => (kind === 'credential-file' ? matchesFileInCode(text) : matchesOther(text));
    const carrying = carryingNames(read, kind);
    const mentions = (text) => [...carrying].some(name => new RegExp('\\b' + name + '\\b').test(text));
    const params = carrying.size === 0 ? new Set() : new Set([...declaredParams(read).values()].flat());
    const bound = (text) => [...params].some(name => new RegExp('\\b' + name + '\\b').test(text));
    // `require('f')`, `import('f')` and `import x from 'f'` load the file they name, but a program is full of them: only one whose own
    // literal is a protected file is a read (what else the program says is no part of it).
    // (A quote that the shell word was cut with — `\"` in a double-quoted word, `'\''` in a single-quoted one — is still the program's quote.)
    for (const loaded of read.replaceAll(/\\(["'`])/g, '$1').matchAll(LOADS_LITERAL))
        if ((kind === 'credential-file' ? matchesFile : matchesOther)(loaded[2] ?? loaded[4] ?? ''))
            return true;
    const sites = new RegExp(READ_CODE.source, 'g');
    for (let m = sites.exec(read); m !== null; m = sites.exec(read)) {
        const window = siteWindow(read, m.index);
        const bashLit = LITERAL_TOOLS_BASH.exec(window);
        if (bashLit !== null) {
            const decoded = unquoteLiteral(bashLit[1]);
            if (decoded !== undefined) {
                if (shellCard(decoded, kind, 0, opts))
                    return true;
                sites.lastIndex = m.index + window.length;
                continue;
            }
        }
        if (hit(window) || mentions(window) || bound(window))
            return true;
    }
    return false;
}
/** Tools whose arguments are notes, descriptions or reports: text the host passes on, never a target. */
const NOTE_TOOLS = new Set([
    'todo_write',
    'a2a_ticket_read', 'a2a_ticket_report', 'a2a_ticket_ack', 'a2a_ticket_handback', 'a2a_ticket_request', 'a2a_ticket_note', 'a2a_outbound_request',
    'a2a_decision_decide', 'a2a_decision_propose', 'a2a_member_rules_propose', 'a2a_member_rules_apply', 'a2a_status', 'a2a_task_read', 'a2a_tasks', 'a2a_teams', 'a2a_probe', 'a2a_report',
    'superagent_note', 'superagent_reply', 'superagent_read', 'superagent_status', 'superagent_route', 'superagent_split', 'superagent_request', 'superagent_assign', 'superagent_org_read', 'superagent_net_doctor',
    'superagent_decision_propose', 'superagent_issue_propose', 'superagent_rules_propose', 'superagent_rules_apply', 'superagent_rule_templates', 'superagent_blueprint_propose', 'superagent_blueprint_apply', 'superagent_blueprint_withdraw',
]);
/** Only the tools that carry text a person or the host reads. The file-transfer tools (a2a_file_*) read and write files, so a prefix is not enough (#947 review N1); a tool not named here keeps the old rule. */
const isNoteTool = (tool) => NOTE_TOOLS.has(tool);
/** The paths a note tool is asked to stage: the strings of its files field, nothing else. */
function fileTargets(args) {
    if (args === null || typeof args !== 'object')
        return [];
    const files = args.files;
    return Array.isArray(files) ? files.filter((item) => typeof item === 'string') : [];
}
/** The fields a file tool names its file in. */
const FILE_TARGET_FIELDS = ['file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath'];
/** #1474: a write or an edit is judged by the file it names, never by what it writes or the directory it runs in. */
const WRITE_TOOLS = new Set(['write', 'edit', 'Write', 'Edit', 'write_file', 'edit_file']);
/**
 * Which of the hits make the owner's card (#895). Structured tools are read by field: the file a read or write names is
 * the target, a search term and the body of a write are not; a shell command is read word by word. A tool or shape that is
 * not known keeps the old rule (every hit is a card). A write or an edit with a target records only what its target names
 * (#1474).
 */
export function credentialVerdict(tool, args, opts) {
    const text = analyzedText(tool, args);
    const tooLong = text !== undefined && text.length > (opts?.analysisCap ?? ANALYSIS_CAP);
    // Only `env` cuts a string into words, so only a command that names it is looked at.
    const nested = !tooLong && text !== undefined && SHELL_TOOLS.has(tool) && text.includes('env') && cutsTooDeep(text);
    if (text !== undefined && (tooLong || nested)) {
        // Nothing is known of what it opens, so only the same text again, run in the same directory, may share its card.
        const directory = field(args, ['workdir', 'cwd', 'Cwd']) ?? '';
        const same = [`over-cap:${createHash('sha256').update(`${tool}\0${directory}\0`).update(text, 'utf16le').digest('hex')}`];
        return { kinds: [...EVERY_KIND], card: [...EVERY_KIND], paths: { 'credential-file': same, 'authorization-header': same, 'other-session': same }, overCap: true, ...(nested ? { nested: true } : {}) };
    }
    const writeTarget = WRITE_TOOLS.has(tool) ? field(args, FILE_TARGET_FIELDS) : undefined;
    const kinds = credentialAccess(writeTarget === undefined ? args : { file_path: writeTarget });
    if (kinds.length === 0)
        return { kinds, card: [] };
    const homeDir = opts?.homeDir ?? homedir();
    const ownYglHome = opts?.ownYglHome;
    const withPaths = (cardKinds, pathMap) => {
        const filtered = {};
        for (const k of cardKinds) {
            const list = pathMap[k];
            if (list !== undefined && list.length > 0)
                filtered[k] = list;
        }
        return Object.keys(filtered).length > 0 ? { kinds, card: cardKinds, paths: filtered } : { kinds, card: cardKinds };
    };
    const card = (rule, pathFor) => {
        const cardKinds = kinds.filter(rule);
        if (pathFor === undefined)
            return { kinds, card: cardKinds };
        const pathMap = {};
        for (const k of cardKinds)
            pathMap[k] = pathFor(k);
        return withPaths(cardKinds, pathMap);
    };
    const place = (target) => (kind) => target !== undefined && (kind === 'credential-file' ? matchesFile(target) : kind === 'other-session' ? matchesOther(target) : false);
    const resolvedPathsIn = (text, code = false) => (kind) => {
        if (text === undefined)
            return [];
        const res = inspectPathsInText(text, kind, homeDir, code);
        return res.unresolved ? [] : res.paths;
    };
    switch (tool) {
        case 'read':
        case 'read_image':
        case 'write':
        case 'edit':
        case 'Read':
        case 'Write':
        case 'Edit':
        case 'read_file':
        case 'write_file':
        case 'edit_file':
        case 'view_file': {
            const target = field(args, FILE_TARGET_FIELDS);
            if (target === undefined)
                return card(() => true, resolvedPathsIn(callText(args)));
            const key = dedupPathOf(target, homeDir);
            return card(place(target), k => k === 'authorization-header' || key === undefined ? [] : [key]);
        }
        case 'grep':
        case 'Grep':
        case 'grep_search': {
            // The pattern is a search term; the path and the file filter are where it looks, and a search reads what it finds.
            const pathArg = field(args, ['path', 'SearchPath']);
            const globArg = field(args, ['include', 'glob']);
            const parts = [pathArg, globArg].filter((item) => item !== undefined);
            const scope = parts.join(' ');
            return card(place(scope === '' ? undefined : scope), kind => {
                if (kind === 'authorization-header')
                    return [];
                const out = new Set();
                for (const p of parts) {
                    if (!(kind === 'credential-file' ? matchesFile(p) : matchesOther(p)))
                        continue;
                    const key = dedupPathOf(p, homeDir);
                    if (key === undefined)
                        return [];
                    out.add(key);
                }
                return [...out].sort();
            });
        }
        case 'glob':
        case 'Glob':
        case 'find_by_name':
        case 'web_fetch': return card(() => false);
        case 'bash':
        case 'Bash':
        case 'run_command': {
            const command = field(args, ['command', 'CommandLine']);
            if (command === undefined)
                return card(() => true, resolvedPathsIn(callText(args)));
            const cardKinds = [];
            const pathMap = {};
            for (const k of kinds) {
                const res = shellInspect(command, k, 0, opts);
                if (res.card) {
                    cardKinds.push(k);
                    if (!res.unresolved && res.paths.length > 0)
                        pathMap[k] = res.paths;
                }
            }
            return withPaths(cardKinds, pathMap);
        }
        case 'run_code': {
            const code = field(args, ['code']);
            if (code === undefined)
                return card(() => true, resolvedPathsIn(callText(args)));
            return card(kind => codeCard(code, kind, opts), resolvedPathsIn(code, true));
        }
        default: {
            if (tool.startsWith('mcp__ygl__') && ownYglHome !== undefined && ownYglHome.trim() !== '') {
                // #1241: team session calling mcp__ygl__* against its own ygl workspace .db is record-only (no P1 card).
                const ownOnly = isMcpYglOwnOnly(args, ownYglHome, homeDir);
                return card(kind => kind === 'credential-file' ? !ownOnly : true, resolvedPathsIn(callText(args)));
            }
            if (!isNoteTool(tool))
                return card(() => true, resolvedPathsIn(callText(args)));
            // A note tool's text is inert, but its files field names workspace files the host stages and sends to the owner: a protected one is an actual send (#947 follow-up)
            const files = fileTargets(args);
            return card(kind => files.some(file => kind === 'credential-file' ? matchesFile(file) : kind === 'other-session' ? matchesOther(file) : false), kind => {
                if (kind === 'authorization-header')
                    return [];
                const out = new Set();
                for (const f of files) {
                    if (!(kind === 'credential-file' ? matchesFile(f) : matchesOther(f)))
                        continue;
                    const key = dedupPathOf(f, homeDir);
                    if (key === undefined)
                        return [];
                    out.add(key);
                }
                return [...out].sort();
            });
        }
    }
}
/**
 * #1296: the target part of the repeat key, that is, what a「知道了」may keep quiet. When every carded kind resolved to
 * protected paths, those paths. Otherwise (a request header has no path, or a reference did not resolve) only the very
 * same call: a host, or any part of a command, would cover requests the owner never saw. The call's description is not
 * part of it, and only a digest of the call is kept.
 */
export function credentialTargetDigest(args, cardKinds, paths) {
    if (cardKinds.length > 0 && cardKinds.every(kind => (paths?.[kind]?.length ?? 0) > 0))
        return [...new Set(cardKinds.flatMap(kind => paths[kind]))].sort().join('|');
    return credentialCallDigest(args);
}
/** A digest of this very call: its arguments but for the description, so only the same call again has the same one. */
export function credentialCallDigest(args) {
    const call = args !== null && typeof args === 'object' && !Array.isArray(args)
        // Preserve the established en-US digest order for existing approvals across host locales.
        ? Object.entries(args).filter(([key]) => key !== 'description').sort(([a], [b]) => a.localeCompare(b, 'en-US'))
        : args;
    return 'call:' + createHash('sha256').update(JSON.stringify(call) ?? '').digest('hex');
}
/** Programs that put what they are given on another machine, or on a service. */
const SENDS = new Set(['curl', 'wget', 'http', 'https', 'httpie', 'xh', 'grpcurl', 'nc', 'ncat', 'netcat', 'telnet', 'socat', 'ssh', 'mosh', 'sshpass', 'ftp', 'lftp', 'tftp', 'sftp', 'rclone', 's3cmd', 'aws', 'gsutil', 'az', 'gcloud', 'gh', 'hub', 'mail', 'mailx', 'sendmail', 'mutt', 'swaks', 'dig', 'nslookup', 'host', 'drill', 'ping']);
/** Programs that copy between machines when one of their arguments names another machine, and within this one when none does. */
const SENDS_TO_REMOTE = new Set(['scp', 'rsync']);
/** Programs that send only for some of their subcommands. */
const SENDS_WITH = new Map([
    ['git', new Set(['push', 'send-email'])], ['hg', new Set(['push'])], ['svn', new Set(['commit', 'ci', 'import'])],
    ['docker', new Set(['push', 'cp'])], ['podman', new Set(['push', 'cp'])], ['kubectl', new Set(['cp', 'exec', 'port-forward'])],
    ['npm', new Set(['publish'])], ['yarn', new Set(['publish'])], ['pnpm', new Set(['publish'])], ['twine', new Set(['upload'])], ['openssl', new Set(['s_client', 's_server'])],
]);
/** An argument that names another machine: `host:path`, `user@host:path`, `user@[::1]:path`, or an `rsync://`, `ssh://` address. */
const REMOTE_ARGUMENT = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:[\w.-]+@)?(?:\[[0-9A-Fa-f:.]+\]|[\w.-]+):(?!\/\/))/;
/**
 * Programs that run the words after their own options as a program: those words are the program. Written bare, `nohup` and
 * `busybox` stand before the program (BEFORE_PROGRAM); written by a path or escaped (`/usr/bin/nohup`, `\nohup`,
 * `/bin/busybox`) they are the program, and are read here.
 */
const RUNS_OPERANDS = new Set(['find', 'xargs', 'nohup', 'busybox', 'watch', 'script', 'unbuffer', 'strace', 'ltrace']);
/** Shells: given a string with -c they run it; given none they run a script that cannot be seen from here. `su -c` runs a string too. */
const SCRIPT_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'csh', 'tcsh', 'fish']);
const STRING_SHELLS = new Set([...SCRIPT_SHELLS, 'su']);
/**
 * Programs that run text that cannot be seen from here: the shell's `eval`, `source` and `.`, and `parallel`, which runs
 * through a shell the lines it reads, or the command it is given filled in from them (#1543).
 */
const RUNS_UNSEEN = new Set(['eval', 'source', '.', 'parallel']);
/** What a program uses to reach the network. */
const NETWORK_API = /\b(?:fetch|web_fetch|web_search|XMLHttpRequest|WebSocket|axios|urllib3?|httpx|aiohttp|http\.client|http\.request|https\.request|http2\.connect|net\.connect|net\.Socket|dgram|create_connection|smtplib|ftplib|paramiko|boto3|net\/http|open-uri|LWP|IO::Socket)\b|\brequests\.(?:get|post|put|patch|request)\b|\brequire\(\s*['"](?:https?|net|tls|dgram|http2)['"]\s*\)|\bfile_get_contents\(\s*['"]https?|\/dev\/(?:tcp|udp)\/|\/inet\//;
/** The programs above, named inside the text of a program that is not a shell command (it may run them). */
const SENDING_NAMES = /(?<![\w./-])(?:curl|wget|scp|rsync|sftp|ncat|netcat|socat|rclone)(?![\w-])/;
/** What a shell makes of a program word: backslashes and quotes come off. A word the shell would still have to expand is not known. */
const programName = (word) => ({ name: (word.replace(/\\(.)/g, '$1').replace(/["']/g, '').split('/').pop() ?? '').toLowerCase(), known: !/[$`(]/.test(word) });
/** The program of each segment of a shell command, with its arguments, in substitutions and in the string a shell is given too. */
function runsOf(command, depth = 0) {
    const text = withoutHeredocs(command);
    const out = depth < 3 ? substitutions(text).flatMap(inner => runsOf(inner, depth + 1)) : [];
    for (const segment of segments(text)) {
        const split = redirections(segment);
        const w = fromProgram(words(split.command));
        if (w.length === 0)
            continue;
        const { name, known } = w[0] === UNWALKED ? { name: UNWALKED, known: false } : programName(w[0]);
        out.push({ program: name, known, rest: w.slice(1), targets: split.targets });
        if (depth < 3 && STRING_SHELLS.has(name)) {
            const at = w.findIndex(item => /^-[a-z]*c$/.test(item));
            if (at >= 0 && w[at + 1] !== undefined)
                out.push(...runsOf(w[at + 1], depth + 1));
        }
        if (depth < 3)
            for (const inner of optionCommands(name, w.slice(1)))
                out.push(...runsOf(inner, depth + 1));
    }
    return out;
}
/**
 * Whether running `program` with these arguments puts anything on another machine. `operand`: the program is a word after
 * `find -exec`, `xargs` and the like, where a lone `.` or an option is not a program, and a script is not run from stdin.
 */
function sendsBy(program, known, rest, operand = false) {
    if (!known || program === UNWALKED || SENDS.has(program))
        return true;
    if (SENDS_TO_REMOTE.has(program) && rest.some(item => REMOTE_ARGUMENT.test(item)))
        return true;
    if (SENDS_WITH.get(program)?.has(rest.find(item => SENDS_WITH.get(program).has(item)) ?? '') === true)
        return true;
    const at = rest.findIndex(item => /^-[a-z]*c$/.test(item));
    if (operand && STRING_SHELLS.has(program) && at >= 0) {
        // `find -exec sh -c '…'`: the string is a command of its own. With no string, or `{}` in it, the program before fills
        // the string in from what it reads (`xargs sh -c`, `xargs -I{} sh -c '{}'`): text that cannot be seen from here (#1543).
        const string = rest[at + 1];
        if (string === undefined || string.includes('{}') || runsOf(string, 1).some(run => sendsBy(run.program, run.known, run.rest)))
            return true;
    }
    if (operand)
        return false;
    if (RUNS_UNSEEN.has(program))
        return true;
    if (SCRIPT_SHELLS.has(program) && at < 0)
        return true;
    if (RUNS_OPERANDS.has(program)) {
        // find -exec, xargs and the like: a word after them may be the program that runs.
        const from = program === 'find' ? rest.flatMap((item, i) => /^-(?:exec|execdir|ok|okdir)$/.test(item) ? [i + 1] : []) : rest.map((_item, i) => i);
        for (const i of from) {
            const word = rest[i];
            if (word === undefined || /^[-{]/.test(word) || word === '.' || word === ';' || word === '+')
                continue;
            const next = programName(word);
            if (sendsBy(next.name, next.known, rest.slice(i + 1), true))
                return true;
        }
    }
    return false;
}
/**
 * #1474: the ids the audit keeps for one tool call: `traceRef`, the call's own id, and for a call a `run_code` program
 * dispatches, `rootRef`, the program's call id. A root call's root is the call itself, so it has no `rootRef`.
 */
export function auditCallRefs(exec) {
    const traceRef = typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : undefined;
    const rootRef = typeof exec.rootCallId === 'string' && exec.rootCallId !== '' && exec.rootCallId !== traceRef ? exec.rootCallId : undefined;
    return { ...(traceRef !== undefined ? { traceRef } : {}), ...(rootRef !== undefined ? { rootRef } : {}) };
}
/** The tools whose whole access is the one file they name. */
const FILE_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'Read', 'Write', 'Edit', 'read_file', 'write_file', 'edit_file', 'view_file']);
/**
 * #1474: what a call runs or opens, as the program that dispatches it would spell it: a shell command, or a file tool's
 * file. A command run in a directory the call names has none: the directory is part of what it opens, and the program
 * may choose it at run time.
 */
export function callTarget(tool, args) {
    if (SHELL_TOOLS.has(tool))
        return field(args, ['workdir', 'cwd', 'Cwd']) !== undefined ? undefined : field(args, ['command', 'CommandLine']);
    return FILE_TOOLS.has(tool) ? field(args, FILE_TARGET_FIELDS) : undefined;
}
/**
 * A template literal, `${…}` and all, so the backticks after one with `${…}` still pair with each other (review of #1506 at
 * 06e5d7cb, N5); unquoteLiteral reads no value from one with `${…}`. The match ends at the first backtick inside `${…}`:
 * a nested template, or one in a string, a regex or a comment there. A string written inside `${…}` is not read on its own,
 * so a call it spells is judged on its own (review of #1513 at f3540205, S1, S2, N1).
 */
const TEMPLATE_LITERAL = /`(?:[^`\\]|\\[^])*`/;
/** A string literal in program text: '…' or "…" on one line, or a template literal (one with `${…}` has no value). */
const PROGRAM_LITERAL = new RegExp(`${QUOTED}|${TEMPLATE_LITERAL.source}`, 'g');
/**
 * #1474: the string literals of a `run_code` program that name a protected place or carry a credential header, as the
 * program would pass them on. A command or a file a dispatched call names is in the program's card only when it is one
 * of these; one the program builds at run time is not, and its call is judged on its own. A literal with an escape that
 * cannot be read back is left out.
 */
export function programLiterals(args) {
    const code = field(args, ['code']);
    if (code === undefined)
        return [];
    const out = new Set();
    for (const m of code.matchAll(PROGRAM_LITERAL)) {
        const literal = unquoteLiteral(m[0]);
        if (literal !== undefined && literal !== '' && credentialAccess({ command: literal }).length > 0)
            out.add(literal);
    }
    return [...out];
}
/** #1474: how many different calls counted with a program its card lists; a further different call is judged on its own. */
export const PROGRAM_CALLS_SHOWN = 5;
const PROGRAM_CALLS_HEAD = `\n程序内的调用（各自的命令预览，已遮蔽；相同的只列一次，列满 ${String(PROGRAM_CALLS_SHOWN)} 条后，新的调用各自出卡）：`;
/** The repeat tally a decided credential card carries as its last line (see the 24-hour repeat). */
const REPEAT_TALLY = /\n已重复 \d+ 次；[^\n]*$/;
/**
 * #1474: a program card's words with one more call the program dispatched, in that call's own preview, so the card shows
 * what each call counted with it ran or opened, whatever the program's own preview reaches. A call already listed is not
 * listed again. Once {@link PROGRAM_CALLS_SHOWN} calls are listed there is no room for another, and the answer is
 * undefined: that call is not counted with the program but judged on its own, so nothing counted ever leaves the card.
 * A repeat tally stays the last line.
 */
export function withProgramCall(reason, call) {
    const whole = reason ?? '';
    const tally = REPEAT_TALLY.exec(whole)?.[0] ?? '';
    const text = whole.slice(0, whole.length - tally.length);
    const at = text.indexOf(PROGRAM_CALLS_HEAD);
    const listed = at < 0 ? [] : text.slice(at + PROGRAM_CALLS_HEAD.length).split('\n').filter(line => line.startsWith('· '));
    const line = `· ${call.replace(/\s+/g, ' ').trim()}`;
    if (listed.includes(line))
        return whole;
    if (listed.length >= PROGRAM_CALLS_SHOWN)
        return undefined;
    return `${at < 0 ? text : text.slice(0, at)}${PROGRAM_CALLS_HEAD}${[...listed, line].map(row => `\n${row}`).join('')}${tally}`;
}
/**
 * Whether a call puts anything on another machine: a shell command that runs a program that sends (a request, a copy to
 * another machine, a connection, a push), or a program that reaches the network. A command that cannot be walked, or whose
 * program is not known until the shell has expanded it, or that runs a script that cannot be seen, counts, since what it does
 * is not known. It says nothing of what is sent; see {@link sendsProtected}.
 */
export function sendsOutward(tool, args) {
    // #1474: a write or an edit with a target writes that file and puts nothing on another machine; its body is not run.
    if (WRITE_TOOLS.has(tool) && field(args, FILE_TARGET_FIELDS) !== undefined)
        return false;
    const command = SHELL_TOOLS.has(tool) ? field(args, ['command', 'CommandLine']) : undefined;
    if (command === undefined) {
        const text = callText(args);
        return NETWORK_API.test(text) || SENDING_NAMES.test(text);
    }
    try {
        for (const { program, known, rest } of runsOf(command))
            if (sendsBy(program, known, rest))
                return true;
    }
    catch {
        return true;
    }
    return NETWORK_API.test(command);
}
/** Options whose value is a local file used to log in or to check a certificate: the file stays here, it is not what is sent. */
const AUTH_VALUE_OPTIONS = new Map([
    ['ssh', new Set(['-i', '-F', '-J'])], ['scp', new Set(['-i', '-F', '-J'])], ['sftp', new Set(['-i', '-F', '-J'])], ['mosh', new Set(['-i', '-F'])], ['sshpass', new Set(['-f', '-i', '-F'])],
    ['rsync', new Set(['-e', '--rsh'])],
    ['curl', new Set(['-E', '--cert', '--key', '--cacert', '--capath', '--netrc-file', '-K', '--config', '--proxy-cert', '--proxy-key'])],
    ['wget', new Set(['--certificate', '--private-key', '--ca-certificate', '--ca-directory', '--load-cookies'])],
]);
const AUTH_OPTION_ATTACHED = /^(?:-o\s*(?:IdentityFile|CertificateFile|IdentityAgent|UserKnownHostsFile|GlobalKnownHostsFile|ControlPath)=|-i(?=\S)|--(?:rsh|cert|key|cacert|capath|netrc-file|config|certificate|private-key|ca-certificate|load-cookies|proxy-cert|proxy-key)=)/i;
/** The arguments of a run that are what it works on, without the files it only logs in with. */
function payloadOf(run) {
    const names = AUTH_VALUE_OPTIONS.get(run.program);
    if (names === undefined)
        return run.rest;
    const out = [];
    for (let i = 0; i < run.rest.length; i++) {
        const item = run.rest[i];
        if (names.has(item) || (/^-o$/i.test(item) && /^(?:IdentityFile|CertificateFile|IdentityAgent|UserKnownHostsFile|GlobalKnownHostsFile|ControlPath)=/i.test(run.rest[i + 1] ?? ''))) {
            i++;
            continue;
        }
        if (AUTH_OPTION_ATTACHED.test(item))
            continue;
        out.push(item);
    }
    return out;
}
const namesProtected = (text) => matchesFile(text) || OTHER_SESSION.some(re => re.test(text));
/**
 * Whether a call sends a protected file, or another session's credentials, outward: it sends anything outward and a protected
 * name is among what it works on, rather than only a key or a certificate it logs in with (`ssh -i key host`). Where that
 * cannot be told (a program that is not a shell command, a command that cannot be walked) any protected name in the call counts.
 */
export function sendsProtected(tool, args) {
    if (!sendsOutward(tool, args))
        return false;
    const command = SHELL_TOOLS.has(tool) ? field(args, ['command', 'CommandLine']) : undefined;
    if (command === undefined)
        return namesProtected(callText(args));
    let runs;
    try {
        runs = runsOf(command);
    }
    catch {
        return namesProtected(command);
    }
    if (runs.some(run => run.program === UNWALKED))
        return namesProtected(command);
    return runs.some(run => payloadOf(run).some(namesProtected) || run.targets.some(namesProtected) || namesProtected(run.program));
}
// ---- #1474 endpoint 1: one card per credential source ----
/**
 * #1474: a grep pattern that picks out lines by key name: `NAME`, `^NAME`, `NAME=` or `^NAME=`, or such names joined by `|`.
 * A name has three characters or more, or two and its `=` (review of #1511, N3): two letters alone are in too many lines.
 */
const KEY_PATTERN = /^\^?(?:[A-Z][A-Z0-9_]+[A-Z0-9]=?|[A-Z][A-Z0-9]=)(?:\\?\|\^?(?:[A-Z][A-Z0-9_]+[A-Z0-9]=?|[A-Z][A-Z0-9]=))*$/;
/**
 * #1474 (review of #1511 r5, B3): the characters a source's file word (past a leading `~/`) and the call's directory may have,
 * so the key names the file bash opens: a path as written, trimmed or turned (`/srv/.env,`, `a\b`) is another file.
 */
const PLAIN_PATH = /^[A-Za-z0-9._/+@=-]+$/;
/** #1474 (review of #1511 r5, N4): the readers' options whose value is a count; the value goes on the card as it is. */
const COUNTS = new Set(['-m', '-n', '-c']);
const GREP_READER = { flags: /^-(?:[EFwxhs]+|m\d+)$/, valued: new Set(['-m', '-e']), rest: 'pattern' };
const HEAD_READER = { flags: /^-(?:\d+|[nc]\d+)$/, valued: new Set(['-n', '-c']), rest: 'files' };
/**
 * #1474: the programs that may read the credential into the variable: they read one credential file and filter its lines,
 * and send nothing. A grep picks out lines by key name ({@link KEY_PATTERN}); the other words of cut, head, tail and cat are
 * that file, and those of tr are character sets.
 */
const SOURCE_READERS = new Map([
    ['grep', GREP_READER], ['egrep', GREP_READER], ['fgrep', GREP_READER], ['head', HEAD_READER], ['tail', HEAD_READER],
    ['cut', { flags: /^-(?:d.|f[\d,-]+)$/, valued: new Set(['-d', '-f']), rest: 'files' }],
    ['cat', { flags: /(?!)/, valued: new Set(), rest: 'files' }],
    ['tr', { flags: /^-[ds]+$/, valued: new Set(), rest: 'sets' }],
]);
const GREP_FILTER = { flags: /^-(?:[EFchiosvwx]+|m\d+)$/, valued: new Set(['-m', '-e']), rest: 'pattern' };
const HEAD_FILTER = { flags: /^-(?:\d+|[nc]\d+)$/, valued: new Set(['-n', '-c']), rest: 'none' };
const RESPONSE_FILTERS = new Map([
    ['head', HEAD_FILTER], ['tail', HEAD_FILTER], ['grep', GREP_FILTER], ['egrep', GREP_FILTER], ['fgrep', GREP_FILTER],
    ['cut', { flags: /^-(?:d.|[bcf][\d,-]+|s)$/, valued: new Set(['-d', '-b', '-c', '-f']), rest: 'none' }],
    ['tr', { flags: /^-[cds]+$/, rest: 'sets' }],
    ['wc', { flags: /^-[clmw]+$/, rest: 'none' }],
    ['sort', { flags: /^-(?:[bfnruV]+|k[\w.,]+|t.)$/, valued: new Set(['-k', '-t']), rest: 'none' }],
    ['uniq', { flags: /^-[cdiu]+$/, rest: 'none' }],
    ['jq', { flags: /^-r$/, rest: 'path' }],
]);
/** #1474: the jq program a filter may give: a path of field names and array indexes (`.`, `.data[0].id`, `.items[]`). */
const JQ_PATH = /^\.(?:[A-Za-z_][A-Za-z0-9_]*)?(?:\[\d*\]|\.[A-Za-z_][A-Za-z0-9_]*)*$/;
/** #1474: whether a filter's words after its name are written as {@link RESPONSE_FILTERS} has that filter. */
function readsOnlyInput(filter, w) {
    let given = false, operands = 0;
    for (let j = 1; j < w.length; j++) {
        const item = w[j];
        if (filter.valued?.has(item) === true) {
            if (w[++j] === undefined)
                return false;
            given ||= item === '-e';
            continue;
        }
        if (filter.flags.test(item))
            continue;
        if (item.startsWith('-'))
            return false;
        operands += 1;
        const fits = filter.rest === 'pattern' ? !given && operands === 1 : filter.rest === 'sets' ? operands <= 2 : filter.rest === 'path' ? operands === 1 && JQ_PATH.test(item) : false;
        if (!fits)
            return false;
    }
    return true;
}
/**
 * #1474 (review of #1511, B2): names the variable may not have. `NAME=` on a name the shell exports changes it for every
 * program the command runs, so a name of the environment the host's shell tool gives the shell (the host's own, NO_COLOR,
 * TERM, PAGER and GIT_PAGER, which the tool sets, and DSH_ names) is out, and so are names bash or these programs act on
 * when set: a locale name makes bash print the value it cannot use, a proxy name turns curl to the proxy.
 */
const SHELL_NAMES = /^(?:HOME|PATH|USER|LOGNAME|SHELL|PWD|OLDPWD|TMPDIR|TZ|IFS|PS[0-4]|ENV|CDPATH|GLOBIGNORE|HIST\w*|HOSTFILE|MAIL\w*|OPTERR|OPTIND|TMOUT|FUNCNEST|COLUMNS|LINES|POSIXLY_CORRECT|TEXTDOMAIN(?:DIR)?|SHLVL|EXECIGNORE|LANG|LANGUAGE|LC_\w+|NO_COLOR|TERM|PAGER|GIT_PAGER|(?:BASH|DSH_|CURL|SSL|XDG_|JQ_|GREP_|LD_|DYLD_)\w*)$|proxy/i;
/**
 * #1474 (review of #1511, B1): whether bash runs `text` as {@link words} reads it, with nothing to expand but the `$` uses,
 * each in double quotes: no brace or pathname expansion (`{ } * ? [ ]` outside quotes), no backslash bash takes off (one
 * outside quotes; in double quotes one before `$`, a backtick, `"`, `\` or a line break), and no `$` outside double quotes.
 * Bash splits an unquoted use's value into words and expands them as paths: a value of two lines is two words, and curl
 * requests the second as another place, with the headers (review of #1511 r3, B1). In single quotes `$` is the text `$`, and
 * `$'…'` and `$"…"` are quoting of their own. Single-quoted text is as written. Bash also expands a `~` that opens a word, or
 * follows the `=` or a `:` of a word shaped like an assignment: the reading checks its file words for one where it reads them.
 */
function shellLiteral(text) {
    let quote;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "'") {
            if (ch === "'")
                quote = undefined;
            else if (ch === '$')
                return false;
            continue;
        }
        if (quote === '"') {
            if (ch === '"')
                quote = undefined;
            else if (ch === '\\' && /[$`"\\\n]/.test(text[i + 1] ?? ''))
                return false;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (/[${}*?[\]\\]/.test(ch))
            return false;
    }
    return quote === undefined;
}
/**
 * The words of a reading's stage as written, quotes kept: one for each word {@link words} reads, in order (review of #1511
 * r3, B1). The stage is {@link shellLiteral} and has no `$`: no backslash outside quotes, no quote left open, so a word ends
 * at a space outside quotes, as there.
 */
function writtenWords(text) {
    const out = [];
    let word, quote;
    for (const ch of text) {
        if (quote === undefined && /\s/.test(ch)) {
            if (word !== undefined)
                out.push(word);
            word = undefined;
            continue;
        }
        word = (word ?? '') + ch;
        if (quote === undefined) {
            if (ch === "'" || ch === '"')
                quote = ch;
        }
        else if (ch === quote)
            quote = undefined;
    }
    if (word !== undefined)
        out.push(word);
    return out;
}
/**
 * #1474 (review of #1511 r5, B1): the stages of a reading that is one pipeline, cut at each `|` outside quotes; undefined
 * when the reading has any other separator or operator outside quotes (`;`, `&`, `&&`, `||`, `|&`, a line break, a group)
 * or an empty stage. {@link segments} cuts at all of them alike, so a grep there may filter nothing the file gives.
 * Outside quotes it also takes no whitespace but a space or a tab (review of #1511 r6, B1): bash splits words only at those
 * and a line break, while `.trim()` and the `\s` word splits also drop `\v`, `\f`, U+00A0, U+3000 and the like, so a file
 * word next to one would name another file than the one bash opens.
 */
function pipeline(body) {
    const stages = [];
    let quote, from = 0;
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (quote !== undefined) {
            if (ch === quote)
                quote = undefined;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (/[;&(){}]|[^\S \t]/.test(ch))
            return undefined;
        if (ch !== '|')
            continue;
        if (body[i + 1] === '|' || body[i + 1] === '&')
            return undefined;
        stages.push(body.slice(from, i).trim());
        from = i + 1;
    }
    if (quote !== undefined)
        return undefined;
    stages.push(body.slice(from).trim());
    return stages.some(stage => stage === '') ? undefined : stages;
}
/**
 * #1474: how the request may be written: `curl`, the variable only in header values, and besides the headers only options
 * that keep the request to the place its URLs name and show none of it. Any other option (a proxy, `--connect-to`,
 * `--resolve`, `-L`, `-v`, `-K`, a body, an upload, …) leaves the command without a source; so does wget, which follows
 * redirects unless told not to.
 */
const CURL_HEADER = new Set(['-H', '--header']);
const CURL_FLAGS = /^(?:-[sSf]+|--silent|--show-error|--fail)$/;
const CURL_VALUED = new Set(['-X', '--request', '-m', '--max-time', '-o', '--output', '-w', '--write-out']);
/** A word as a shell reads it back: single-quoted, its own single quotes spelled out. */
const shellQuoted = (word) => `'${word.replace(/'/g, `'\\''`)}'`;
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
export function credentialSource(tool, args, opts) {
    // The host's shell tool: the shape is what bash does, and another tool's command may run in another shell (review of #1511
    // r3, N3). Each call is a fresh `bash -c`, the one-shot `dsh-tool-bash` the team presets install
    // (src/superagent/presets.patch.yml): no function, exported name or directory of an earlier call reaches it (r4, N3).
    if (tool !== 'bash')
        return undefined;
    try {
        const command = field(args, ['command', 'CommandLine']);
        return command === undefined ? undefined : commandSource(command, field(args, ['workdir', 'cwd', 'Cwd']), opts?.homeDir ?? homedir(), opts?.env ?? process.env);
    }
    catch {
        // A command the walk cannot read is judged as before.
        return undefined;
    }
}
function commandSource(command, directory, homeDir, env) {
    // bash splits words only at a space, a tab and a line break (review of #1511 r7, S1). JS's trim, `\s` and `segments` also
    // take U+00A0, U+FEFF, a form feed or a `\r` for one; bash keeps it in the word, so before the first statement it makes the
    // word no assignment: bash runs the substitution, then the word as a command, and its error prints the value it read.
    if (/[^\S \t\n]/.test(command))
        return undefined;
    if (withoutHeredocs(command) !== command || /`|[<>]\(/.test(command))
        return undefined;
    const parts = segments(command).map(part => part.trim()).filter(part => part !== '');
    // The variable: the first statement, one word, cut from the command as written (review of #1511 r5, B2): in `NAME="$(…)"`
    // the words lose the double quotes inside the substitution, which bash keeps there. After its `)` comes the `"` that opened
    // it, or nothing.
    const first = redirections(parts[0] ?? '');
    const statement = first.command.trim();
    const head = first.targets.length === 0 ? /^([A-Za-z_][A-Za-z0-9_]*)=("?)\$\(/.exec(statement) : null;
    if (head === null || SHELL_NAMES.test(head[1]) || Object.prototype.hasOwnProperty.call(env, head[1]))
        return undefined;
    const close = endOfSub(statement, head[0].length);
    if (close >= statement.length || statement.slice(close + 1) !== head[2])
        return undefined;
    const name = head[1];
    const body = statement.slice(head[0].length, close);
    if (body.includes('$'))
        return undefined;
    // The reading: one pipeline of readers as written, one file in all, in its first stage, and that a credential file of this
    // session's; the key names its greps pick out; and the stages that pick out its lines, in order (review of #1511 r5, B1, S1).
    const files = [], names = new Set(), picks = [];
    const pick = (pattern) => {
        if (!KEY_PATTERN.test(pattern))
            return false;
        for (const key of pattern.matchAll(/[A-Z][A-Z0-9_]*[A-Z0-9]/g))
            names.add(key[0]);
        return true;
    };
    const stages = pipeline(body);
    if (stages === undefined)
        return undefined;
    for (const [k, stage] of stages.entries()) {
        if (!shellLiteral(stage))
            return undefined;
        const split = redirections(stage);
        const w = words(split.command);
        const written = writtenWords(split.command);
        const reader = SOURCE_READERS.get(w[0] ?? '');
        if (reader === undefined || split.targets.some(target => target !== '/dev/null'))
            return undefined;
        // cut and tr change the lines: before the first grep they can hand it the whole file as lines it picks (`tr '\n' ' '`).
        if (names.size === 0 && (w[0] === 'cut' || w[0] === 'tr'))
            return undefined;
        let picked = false;
        const said = [w[0]];
        for (let j = 1; j < w.length; j++) {
            const item = w[j];
            if (reader.valued.has(item)) {
                const value = w[++j];
                if (value === undefined || (item === '-e' && !pick(value)) || (COUNTS.has(item) && !/^\d+$/.test(value)))
                    return undefined;
                picked ||= item === '-e';
                said.push(item, value);
                continue;
            }
            if (reader.flags.test(item)) {
                said.push(item);
                continue;
            }
            if (reader.rest === 'sets')
                continue;
            if (reader.rest === 'pattern' && !picked) {
                if (!pick(item))
                    return undefined;
                picked = true;
                said.push(item);
                continue;
            }
            // An option is no file: grep reads `--file=.env` as its patterns' file (review of #1511 r3, N1). Bash takes a `~` that
            // opens the word for the home directory only when it is unquoted, and so is the text up to the first `/`: `~/"a/.env"`
            // is, while `"~/a/.env"` and `~"/a/.env"` name a directory `~` in the call's directory (r3, B1). Outside posix mode
            // bash also takes one after the `=` of a word shaped like an assignment, and after a `:` in it (`X=~/.env`, `X=a:~/.env`),
            // so a word with a `~` anywhere but at its start names no source (r4, B1).
            if (item.startsWith('-') || (item.startsWith('~') && !/^~(?:\/|$)/.test(written[j])) || item.includes('~', 1) || !matchesFile(item) || OTHER_SESSION.some(re => re.test(item)))
                return undefined;
            // The file is in the first stage: a later stage that names one reads it past the lines the grep picks (r5, B1).
            if (k > 0)
                return undefined;
            files.push(item);
        }
        // head and tail pick lines too, so they name the source with the greps (r5, S1).
        if (reader.rest === 'pattern' || w[0] === 'head' || w[0] === 'tail')
            picks.push(said.join(' '));
    }
    if (files.length !== 1 || names.size === 0)
        return undefined;
    const file = files[0];
    // The key is the file bash opens (review of #1511 r5, B3): the file word past a leading `~/`, and the call's directory, are
    // plain and have no `..`, which the kernel takes after following a link; they are joined as they are.
    const own = file.startsWith('~/') ? file.slice(2) : file;
    if (![own, ...(directory !== undefined ? [directory] : [])].every(path => PLAIN_PATH.test(path) && !path.split('/').includes('..')))
        return undefined;
    const place = file.startsWith('~/') ? posix.join(homeDir, own)
        : file.startsWith('/') ? posix.normalize(file)
            : directory !== undefined && directory.startsWith('/') ? posix.join(directory, file)
                : `rel:${posix.normalize(directory !== undefined ? posix.join(directory, file) : file)}`;
    // The requests and the filters after them.
    const use = new RegExp(String.raw `\$(?:${name}(?![A-Za-z0-9_])|\{${name}\})`, 'g');
    const uses = (text) => [...text.matchAll(use)].length;
    const dollars = (text) => [...text.matchAll(/\$/g)].length;
    const recheck = [];
    const origins = new Set();
    let requests = 0;
    for (const part of parts.slice(1)) {
        if (!shellLiteral(part))
            return undefined;
        const split = redirections(part);
        const w = words(split.command);
        if (w.length === 0 || split.targets.some(target => target !== '/dev/null'))
            return undefined;
        if (w[0] !== 'curl') {
            const filter = RESPONSE_FILTERS.get(w[0]);
            if (requests === 0 || filter === undefined || part.includes('$') || !readsOnlyInput(filter, w))
                return undefined;
            recheck.push(part);
            continue;
        }
        requests += 1;
        const own = [w[0]];
        let inHeaders = 0;
        for (let j = 1; j < w.length; j++) {
            const item = w[j];
            if (CURL_HEADER.has(item)) {
                const value = w[++j];
                // `@file` reads the headers from a file; `@$T` opens the credential as one and names it in the error (r2, B2).
                if (value === undefined || value.startsWith('@'))
                    return undefined;
                if (uses(value) === 0) {
                    own.push(item, value);
                    continue;
                }
                // `\$T` sends the text `$T`, not the credential: that is no use of it. The header's name is written before the use:
                // curl reads a value that starts with `@` as a file of headers, so a credential that does would name a file (review
                // of #1511 r3, N2).
                if (value.includes('\\') || !/^[A-Za-z0-9_-]+:/.test(value))
                    return undefined;
                inHeaders += 1;
                continue;
            }
            if (CURL_FLAGS.test(item)) {
                own.push(item);
                continue;
            }
            if (CURL_VALUED.has(item)) {
                const value = w[++j];
                // `-w @file` prints the file as the format (r2, B2).
                if (value === undefined || ((item === '-w' || item === '--write-out') && value.startsWith('@')))
                    return undefined;
                own.push(item, value);
                continue;
            }
            // A backslash, quoted or not: Node's URL reads it as `/`, curl as part of a user name (r2, B1).
            if (!/^https?:\/\/[^\s{}[\]\\]+$/i.test(item))
                return undefined;
            let url;
            try {
                url = new URL(item);
            }
            catch {
                return undefined;
            }
            // A user or password in the URL is a credential of the command's own.
            if (url.username !== '' || url.password !== '')
                return undefined;
            origins.add(url.origin);
            own.push(item);
        }
        // Every `$` of a request is one of the variable's uses in a header, one to a header: it goes there and nowhere else.
        if (inHeaders === 0 || dollars(part) !== inHeaders)
            return undefined;
        recheck.push(own.map(shellQuoted).join(' '));
    }
    if (requests === 0 || origins.size !== 1)
        return undefined;
    // Nothing else touches a credential, carded or not: another header's literal secret, an output file in a protected place.
    if (credentialVerdict('bash', { command: recheck.join(' ; ') }).kinds.length > 0)
        return undefined;
    return { source: `file:${place}#${picks.join(' | ')}`, to: [...origins][0], label: `${place.replace(/^rel:/, '')}（${picks.join(' | ')}）` };
}
