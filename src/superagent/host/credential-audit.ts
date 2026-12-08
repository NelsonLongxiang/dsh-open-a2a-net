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
 * a search term, a description, a note or the body of something written is recorded and nothing more. `credentialVerdict`
 * says which kinds are which; a shape it cannot read with confidence falls back to the old behaviour (a card).
 */

/** What a call can touch. */
export type CredentialKind = 'credential-file' | 'authorization-header' | 'other-session'

const CREDENTIAL_FILE_STRICT: readonly RegExp[] = [
  /(^|[\s"'=/~])\.ssh(\/|\b)/, /\bid_(rsa|ed25519|ecdsa|dsa)\b/,
  /[\w-]\.(pem|p12|key)(["'\s]|$)/,
  /(^|[\s"'=/~])\.a2a\//, /\bhost\.env\b/,
  /(?:^|[\s"'=/~])\.token(["'\s]|$)|[\w-]\.token(["'\s]|$)/,
  /(^|[\s"'=/~])\.netrc\b/, /(^|[\s"'=/~])\.npmrc\b/,
  /\.config\/gh\b/, /(^|[\s"'=/~])\.aws\//, /\.docker\/config\.json/, /\bgateway\.env\b/, /(^|[\s"'=/~])\.env(\.[a-z]+)?\b/,
  /\/keys?\/[^\s"']*\.(json|pem|key)\b/, /\bkeychain\b/i, /security\s+find-(generic|internet)-password/,
  // 2026-11-12 (one system user, measured on a test node): an A2A identity's private key (any team's `team-cli/cli.json`
  // or another CLI home's `cli.json`), the host's own state directory, the profile overrides that carry provider keys,
  // and the ygl workspace database files.
  /\bcli\.json\b/, /\.dsh\/state\//, /\.dsh\/profiles\/[^\s"']*cordis[^\s"'/]*\.ya?ml/, /ygl[^\s"']*\.db\b/,
]
const SECRETS_DIR = /\/secrets?(\/|["'\s]|$)/
const SECRETS_TOKEN = /[^\s"'=]*\/secrets?(?:\/[^\s"']*)?/g
const REPO_SECRETS_SOURCE = /^(?:\.\/)?(?:src|tests?|docs|packages|scripts)\/(?:[^\s"'=]*\/)?secrets?(?:\/[^\s"']*)?\.(?:[cm]?[jt]sx?|md)$/i
const SECRETS_CONFIG_NAME = /(?:^|\/)(?:config|credentials?|prod|secrets?)\.[^/]+$/i
const TEST_FILE_SUFFIX = /\.(?:spec|test)\.[cm]?[jt]sx?$/i
const PROTECTED_ROOT = /(^|\/)(\.ssh|\.a2a|\.aws|\.dsh|\.config|\.claude|etc|run|var)\/|\/(private\/)?tmp\/claude-\d+\//
const AUTH_HEADER = /\bAuthorization["']?\s*:|\bBearer\s+[A-Za-z0-9._~+/-]{8,}|\bx-api-key["']?\s*:/i
/** Places other sessions keep their files: Claude Code scratch directories, DSH session logs, shared side-session notes. */
const OTHER_SESSION: readonly RegExp[] = [/\/(private\/)?tmp\/claude-\d+\//, /\.dsh\/sessions\//, /side-session-notes/, /\.claude\/projects\//]

/**
 * Whether `text` names a protected credential file (#895).
 * Bare filenames (`server.key`, `api.token`, `/app/secrets/config.js`) stay protected across all shell and structured
 * paths. Only relative repo source/test/doc files under `src/`, `tests/`, `docs/`, `packages/`, `scripts/` inside a
 * `secrets/` folder (excluding config-like modules such as `config.js` unless `*.spec.*`/`*.test.*`) are excluded.
 */
function matchesFile(text: string): boolean {
  if (CREDENTIAL_FILE_STRICT.some(re => re.test(text))) return true
  if (!SECRETS_DIR.test(text)) return false
  const tokens = text.match(SECRETS_TOKEN)
  if (tokens === null || tokens.length === 0) return true
  return tokens.some(tok => !(
    REPO_SECRETS_SOURCE.test(tok)
    && !PROTECTED_ROOT.test(tok)
    && (TEST_FILE_SUFFIX.test(tok) || !SECRETS_CONFIG_NAME.test(tok))
  ))
}

/**
 * Code-context matcher used only inside `codeCard` / `carryingNames` (#895): strips unquoted JS property accesses like
 * `res.token`, `obj.key + 1`, `row.key === 'a'` outside string literals so they do not taint variables, while preserving
 * all quoted filenames (`'server.key'`, `"/tmp/api.token"`) and all non-property patterns.
 */
function stripUnquotedPropAccess(code: string): string {
  let out = '', quote = ''
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!
    if (quote !== '') {
      out += ch
      if (ch === '\\' && i + 1 < code.length) { out += code[++i]!; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; continue }
    const rest = code.slice(i)
    const prop = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.(?:token|key)(?![\w$.])/.exec(rest)
    if (prop !== null && (i === 0 || !/[\w$/\\-]/.test(code[i - 1]!))) {
      out += 'prop'
      i += prop[0].length - 1
      continue
    }
    out += ch
  }
  return out
}
const matchesFileInCode = (code: string): boolean => matchesFile(stripUnquotedPropAccess(code))

/** The text a call's arguments put on the host: a shell command, a path, a URL and headers. */
function callText(args: unknown): string {
  if (typeof args === 'string') return args
  if (args === null || typeof args !== 'object') return ''
  const out: string[] = []
  const walk = (value: unknown, depth: number): void => {
    if (depth > 4) return
    if (typeof value === 'string') out.push(value)
    else if (Array.isArray(value)) for (const item of value) walk(item, depth + 1)
    else if (value !== null && typeof value === 'object') for (const [key, item] of Object.entries(value as Record<string, unknown>)) { out.push(key); walk(item, depth + 1) }
  }
  walk(args, 0)
  return out.join('\n')
}

/** For a shell call, the files its syntax opens. A command that cannot be walked leaves the scan of its text to speak. */
function openedByCommand(args: unknown): string[] {
  if (args === null || typeof args !== 'object') return []
  const record = args as Record<string, unknown>
  const command = typeof record.command === 'string' ? record.command : record.CommandLine
  if (typeof command !== 'string' || !/[<>@:]/.test(command)) return []
  try { return namedByShell(command) } catch { return [] }
}

/** The kinds of sensitive place a tool call touches; empty when it touches none. */
export function credentialAccess(args: unknown): CredentialKind[] {
  const text = callText(args)
  if (text === '') return []
  const kinds: CredentialKind[] = []
  const opened = openedByCommand(args)
  if (matchesFile(text) || opened.some(name => matchesFile(name))) kinds.push('credential-file')
  if (AUTH_HEADER.test(text)) kinds.push('authorization-header')
  if (OTHER_SESSION.some(re => re.test(text))) kinds.push('other-session')
  return kinds
}

/** A preview of the call safe to keep: anything that looks like a secret value is blanked, and it is cut short. */
export function redactedPreview(args: unknown, cap = 200): string {
  return callText(args).replace(/\s+/g, ' ')
    .replace(/\b(Bearer|Basic|token|password|passwd|secret|api[_-]?key|authorization)("?\s*[:=]\s*"?|\s+)[^\s"'&,}]{4,}/gi, '$1$2<redacted>')
    .replace(/[A-Za-z0-9+/_-]{24,}={0,2}/g, '<redacted>')
    .trim().slice(0, cap)
}

// ---- #895: what a call actually does, as opposed to what it mentions ----

/** What the host does with a call: every hit is `kinds` (recorded); `card` is the part that raises the owner's P1 card. */
export interface CredentialVerdict { readonly kinds: CredentialKind[]; readonly card: CredentialKind[] }

const matchesOther = (text: string): boolean => OTHER_SESSION.some(re => re.test(text))

/** The first string among the named fields of a structured call, or undefined when none is a string. */
function field(args: unknown, names: readonly string[]): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const name of names) if (typeof record[name] === 'string') return record[name] as string
  return undefined
}

/** A shell-ish word: its text with the quotes taken off. */
function words(segment: string): string[] {
  const out: string[] = []
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  for (let m = re.exec(segment); m !== null; m = re.exec(segment)) out.push(m[1] ?? m[2] ?? m[3] ?? '')
  return out
}

/** Heredoc bodies are text the command writes or feeds, not a target: cut them before looking at the command. */
function withoutHeredocs(command: string): string {
  const lines = command.split('\n')
  const out: string[] = []
  let stop: string | undefined
  for (const line of lines) {
    if (stop !== undefined) { if (line.trim() === stop) stop = undefined; continue }
    out.push(line)
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)
    if (m !== null) stop = m[2]
  }
  return out.join('\n')
}

/** Programs that read what they are given (the content, not just the name), or copy or send it on. */
const READS = new Set(['cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'base64', 'openssl', 'gpg', 'sha256sum', 'shasum', 'md5sum', 'cut', 'sort', 'uniq', 'tr', 'wc', 'diff', 'cmp', 'paste', 'fold', 'jq', 'yq', 'source', '.', 'cp', 'scp', 'sftp', 'rsync', 'mv', 'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'zcat', 'bzip2', 'xz', 'dd', 'sqlite3', 'ssh', 'ssh-add', 'security', 'pbcopy', 'tee', 'xargs'])
/** Programs whose first plain argument is a search pattern or script, not a file. */
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'sed', 'awk'])
/** Programs that make a request. */
const REQUESTS = new Set(['curl', 'wget', 'http', 'https', 'httpie', 'xh', 'grpcurl', 'nc', 'ncat', 'telnet'])
/** General executors: what they run cannot be read from here, so a protected name anywhere in the call counts. */
const EXECUTORS = new Set(['python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'eval', 'osascript'])
const SHELLS = new Set(['sh', 'bash', 'zsh'])
/** Programs that read nothing of their targets (names, builds, tests, bookkeeping). */
const QUIET = new Set(['ls', 'find', 'tree', 'stat', 'du', 'df', 'echo', 'printf', 'pwd', 'cd', 'mkdir', 'touch', 'rm', 'rmdir', 'test', '[', 'true', 'false', 'date', 'which', 'whoami', 'env', 'export', 'npm', 'pnpm', 'npx', 'yarn', 'vitest', 'jest', 'tsc', 'eslint', 'prettier', 'make', 'gh', 'sleep', 'kill', 'ps', 'lsof', 'pgrep', 'pkill', 'git', 'basename', 'dirname', 'realpath', 'readlink', 'chmod', 'chown', 'ln', 'type', 'command', 'wait', 'set', 'unset', 'read'])
const GIT_READS = new Set(['add', 'show', 'diff', 'cat-file', 'archive', 'stash', 'hash-object', 'grep', 'log'])
// A request call in program text. No trailing \b after a call's `(`: fetch("https://…") has a quote there, and a word boundary needs a word character on one side (#947 review B1).
const AUTH_REQUEST_CODE = /\b(?:fetch\s*\(|got\s*\(|https?\.(?:request|get)\b|(?:axios|XMLHttpRequest|urlopen|urllib|aiohttp|httpx|HttpClient|curl|wget)\b|requests\.|http\.client|Invoke-(?:WebRequest|RestMethod))/
const READ_CODE = /\b(readFileSync?|readFile|createReadStream|copyFile(Sync)?|cpSync|openSync\s*\(|readSync\s*\(|readv(?:Sync)?\s*\(|fs\.promises\.\w+|fsp\.\w+|promises\.(?:open|readFile|copyFile|cp|readdir)\s*\(|Bun\.(?:file|spawn|spawnSync)\s*\(|Deno\.(?:readTextFile|readTextFileSync|readFile|readFileSync|open|openSync|copyFile|copyFileSync|Command)\s*\(|open\s*\(|Path\s*\([^)]*\)\s*\.\s*(?:read_text|read_bytes|open)\s*\(|read_text\s*\(|read_bytes\s*\(|shutil\.copy\w*|subprocess\.(?:run|check_output|check_call|call|Popen)|os\.(?:system|popen|open)\s*\(|tools\.(read|read_image|grep|bash)|execSync|spawnSync|execFile(?:Sync)?|exec\s*\(|spawn\s*\(|fork\s*\()|\.(?:cp|open|read)\s*\(|\b(?:fs|fsp|Bun|Deno|os|child_process)\s*\[|\b(cat|head|tail|cp|scp|base64|source)\s/

/**
 * Extract actual file targets, pattern files, and file globs for pattern-first search/stream tools (`grep`, `rg`, `sed`,
 * `awk`), skipping only verb-accurate value options so a search pattern never shifts into file-target position AND
 * boolean flags on `grep`/`ag` (such as GNU `grep -T` or `ag -t`) never swallow a real file target (#895).
 */
const GREP_COMMON_VALUE_OPTS = new Set([
  '-A', '--after-context', '-B', '--before-context', '-C', '--context',
  '-m', '--max-count', '-d', '--directories', '-D', '--devices',
  '--binary-files', '--color', '--colour', '--label',
])
const RG_VALUE_OPTS = new Set([
  ...GREP_COMMON_VALUE_OPTS,
  '-t', '--type', '-T', '--type-not', '--max-depth', '--max-columns',
  '--max-filesize', '-j', '--threads', '-M', '--encoding', '--engine',
])
const AG_ACK_VALUE_OPTS = new Set([
  '-A', '--after', '-B', '--before', '-C', '--context',
  '-m', '--max-count', '--depth', '--ignore', '--ignore-dir',
])
const GREP_GLOB_OPTS = new Set(['-g', '--glob', '--iglob', '--include', '--exclude'])

function valueOptsFor(verb: string): ReadonlySet<string> {
  if (verb === 'rg') return RG_VALUE_OPTS
  if (verb === 'ag' || verb === 'ack') return AG_ACK_VALUE_OPTS
  return GREP_COMMON_VALUE_OPTS
}

function patternCommandTargets(verb: string, rest: readonly string[]): { targets: string[]; patternFiles: string[]; globs: string[] } {
  const positionals: string[] = []
  const patternFiles: string[] = []
  const globs: string[] = []
  const valueOpts = valueOptsFor(verb)
  let hasExplicitPattern = false
  let afterDoubleDash = false
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i]!
    if (!afterDoubleDash && item === '--') { afterDoubleDash = true; continue }
    if (/^\d?[<>]/.test(item)) {
      // Skip bare redirection token and its target (redirects are checked separately above).
      if (/^\d?(?:>>?|<)$/.test(item)) i++
      continue
    }
    if (!afterDoubleDash && item.startsWith('-') && item.length > 1) {
      if (verb === 'sed') {
        if (item === '-e' || item === '--expression') { hasExplicitPattern = true; i++; continue }
        if (item.startsWith('--expression=')) { hasExplicitPattern = true; continue }
        if (item === '-f' || item === '--file') { if (rest[i + 1] !== undefined) patternFiles.push(rest[++i]!); continue }
        if (item.startsWith('--file=')) { patternFiles.push(item.slice('--file='.length)); continue }
        // BSD `sed -i ''` passes an empty backup suffix as the next word.
        if (item === '-i' && rest[i + 1] === '') { i++; continue }
        continue
      }
      if (verb === 'awk') {
        if (item === '-F' || item === '--field-separator' || item === '-v' || item === '--assign') { i++; continue }
        if (item === '-f' || item === '--file') { if (rest[i + 1] !== undefined) patternFiles.push(rest[++i]!); continue }
        if (item.startsWith('--file=')) { patternFiles.push(item.slice('--file='.length)); continue }
        continue
      }
      // grep / egrep / fgrep / rg / ag / ack
      if (item === '-e' || item === '--regexp') { hasExplicitPattern = true; i++; continue }
      if (item.startsWith('--regexp=') || (/^-[A-Za-z]*e/.test(item) && item.length > 2 && !item.startsWith('--'))) { hasExplicitPattern = true; continue }
      if (item === '-f' || item === '--file') { if (rest[i + 1] !== undefined) patternFiles.push(rest[++i]!); continue }
      if (item.startsWith('--file=')) { patternFiles.push(item.slice('--file='.length)); continue }
      if (GREP_GLOB_OPTS.has(item)) { if (rest[i + 1] !== undefined) globs.push(rest[++i]!); continue }
      const globEq = /^--(?:glob|iglob|include|exclude)=(.+)$/.exec(item)
      if (globEq !== null) { globs.push(globEq[1]!); continue }
      if (valueOpts.has(item)) { i++; continue }
      // Combined short flags ending in a value-taking option for this specific verb, e.g. `-nC 5`, `-rnA 3`, `-ne PAT`.
      if (/^-[A-Za-z]+$/.test(item)) {
        const last = '-' + item[item.length - 1]!
        if (last === '-e') { hasExplicitPattern = true; i++; continue }
        if (last === '-f') { if (rest[i + 1] !== undefined) patternFiles.push(rest[++i]!); continue }
        if (last === '-g' && verb === 'rg') { if (rest[i + 1] !== undefined) globs.push(rest[++i]!); continue }
        if (valueOpts.has(last)) { i++; continue }
      }
      continue
    }
    positionals.push(item)
  }
  const targets = hasExplicitPattern || patternFiles.length > 0 ? positionals : positionals.slice(1)
  return { targets, patternFiles, globs }
}

/**
 * Extract inline code from `node -e/-p <code>` or `python/python3 -c <code>` so inline scripts reuse `codeCard` target
 * analysis instead of treating every mentioned string as a read (#895). Non-code arguments are returned separately.
 */
function inlineExecutorCall(verb: string, rest: readonly string[]): { code: string; extraArgs: string[] } | undefined {
  const isNodeLike = verb === 'node' || verb === 'deno' || verb === 'bun'
  const isPython = verb === 'python' || verb === 'python3'
  if (!isNodeLike && !isPython) return undefined
  const flagIdx = rest.findIndex(item => isNodeLike
    ? (item === '-e' || item === '--eval' || item === '-p' || item === '--print')
    : item === '-c')
  if (flagIdx < 0 || rest[flagIdx + 1] === undefined) return undefined
  const code = rest[flagIdx + 1]!
  const extraArgs = [...rest.slice(0, flagIdx), ...rest.slice(flagIdx + 2)]
  return { code, extraArgs }
}

/** Split a command at ; newline && || | & that are outside quotes, so a quoted script stays one piece. */
function segments(command: string): string[] {
  const out: string[] = []
  let current = '', quote = ''
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote !== '') {
      current += ch
      if (quote === '"' && ch === '\\' && i + 1 < command.length) { current += command[++i]!; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
    const next = command[i + 1] ?? '', prev = command[i - 1] ?? ''
    const split = ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || (ch === '&' && (next === '&' || (!/[0-9>&]/.test(prev) && !/[>&0-9]/.test(next))))
    if (split) { out.push(current); current = ''; if ((ch === '|' || ch === '&') && next === ch) i++; continue }
    current += ch
  }
  out.push(current)
  return out
}

/** A flag whose value is a file the program reads, whatever the program does with its other arguments. */
const READS_FILE_FLAG = /^--(?:from-file|to-file|files0-from)=(.+)$/

/** `env`'s own options that take the next word with them. */
const ENV_VALUE_OPTS = new Set(['-u', '--unset', '-C', '--chdir'])

/** git's options before the subcommand that take the next word with them. */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'])

/** Where git's subcommand stands, past its own options. */
function gitSubcommandAt(rest: readonly string[]): number {
  let i = 0
  while (i < rest.length && rest[i]!.startsWith('-')) i += GIT_VALUE_OPTS.has(rest[i]!) ? 2 : 1
  return i
}

/**
 * The segment with its redirections taken out: `command` is what is left, `targets` are the files the shell opens for it
 * (`<file`, `>file`, `>>file`, `2>file`, `&>file`, with or without a space, anywhere in the segment). A quoted or escaped
 * sign is text, `<<` takes text, and `>&1` copies a descriptor.
 */
function redirections(segment: string): { command: string; targets: string[] } {
  const out: string[] = [], targets: string[] = []
  let quote = '', i = 0
  while (i < segment.length) {
    const ch = segment[i]!
    // A substitution has quoting of its own and is read on its own: it passes through as it is.
    if (quote !== "'" && (ch === '`' || (ch === '$' && segment[i + 1] === '('))) {
      const close = ch === '`' ? segment.indexOf('`', i + 1) : endOfSub(segment, i + 2)
      const end = close < 0 ? segment.length : close + 1
      out.push(segment.slice(i, end))
      i = end
      continue
    }
    if (quote !== '') {
      if (quote === '"' && ch === '\\' && i + 1 < segment.length) { out.push(ch, segment[i + 1]!); i += 2; continue }
      if (ch === quote) quote = ''
      out.push(ch); i++
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) { out.push(ch, segment[i + 1]!); i += 2; continue }
    if (ch === '"' || ch === "'") { quote = ch; out.push(ch); i++; continue }
    // `<(…)` and `>(…)` are process substitutions, not files.
    if ((ch !== '<' && ch !== '>') || segment[i + 1] === '(') { out.push(ch); i++; continue }
    if (ch === '<' && segment[i + 1] === '<') { while (segment[i] === '<') { out.push('<'); i++ } continue }
    let j = i + 1
    if (segment[j] === '>' || (ch === '>' && segment[j] === '|')) j++
    if (segment[j] === '&') j++
    dropDescriptor(out)
    while (segment[j] === ' ' || segment[j] === '\t') j++
    let target = '', inside = ''
    for (; j < segment.length; j++) {
      const c = segment[j]!
      if (inside !== '') { if (c === inside) inside = ''; else target += c; continue }
      if (c === '"' || c === "'") inside = c
      else if (c === '\\' && j + 1 < segment.length) target += segment[++j]!
      else if (/[\s<>();&|]/.test(c)) break
      else target += c
    }
    if (target !== '' && !/^(?:\d+|-)$/.test(target)) targets.push(target)
    out.push(' ')
    i = j
  }
  return { command: out.join(''), targets }
}

/** Take off the descriptor number (a word of digits only) or the `&` written right before a redirect sign. */
function dropDescriptor(out: string[]): void {
  let k = out.length
  while (k > 0 && /^\d$/.test(out[k - 1]!)) k--
  if (k < out.length && (k === 0 || /^[\s({]$/.test(out[k - 1]!))) out.length = k
  else if (out[out.length - 1] === '&') out.pop()
}

/** git's subcommands whose arguments may name a file at a revision, `<rev>:path`. */
const GIT_REVISION_PATHS = new Set(['show', 'cat-file', 'diff', 'archive'])

/** The `path` of each `<rev>:path` argument of a git call. */
function gitRevisionPaths(rest: readonly string[]): string[] {
  const at = gitSubcommandAt(rest)
  if (!GIT_REVISION_PATHS.has(rest[at] ?? '')) return []
  return rest.slice(at + 1).filter(item => !item.startsWith('-') && item.includes(':')).map(item => item.slice(item.lastIndexOf(':') + 1))
}

/** What a request program sends for a word with `@` in it (`@file`, `name=@file`). */
const sentByAt = (word: string): string | undefined => { const at = word.indexOf('@'); return at < 0 ? undefined : word.slice(at + 1) }

/**
 * The files a shell command opens by its syntax, which a scan of its text does not see: redirections, `@file` handed to a
 * request program and git's `<rev>:path`, in substitutions and `-c` scripts too.
 */
function namedByShell(command: string, depth = 0): string[] {
  const text = withoutHeredocs(command)
  const out: string[] = depth < 3 ? substitutions(text).flatMap(inner => namedByShell(inner, depth + 1)) : []
  for (const segment of segments(text)) {
    const { command: bare, targets } = redirections(segment)
    out.push(...targets)
    const w = fromProgram(words(bare))
    if (w.length === 0) continue
    const verb = (w[0]!.split('/').pop() ?? '').toLowerCase()
    const rest = w.slice(1)
    if (REQUESTS.has(verb)) for (const word of rest) { const sent = sentByAt(word); if (sent !== undefined) out.push(sent) }
    if (verb === 'git') out.push(...gitRevisionPaths(rest))
    if (SHELLS.has(verb) && depth < 2) {
      const at = rest.findIndex(item => item === '-c' || /^-[a-z]*c$/.test(item))
      if (at >= 0 && rest[at + 1] !== undefined) out.push(...namedByShell(rest[at + 1]!, depth + 1))
    }
  }
  return out
}

/** Words that stand before the program a segment runs. */
const BEFORE_PROGRAM = new Set(['sudo', 'time', 'nohup', 'command', 'exec', 'builtin', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do'])

/** The segment's words from its program on: assignments, {@link BEFORE_PROGRAM} and grouping marks are not the program. */
function fromProgram(list: readonly string[]): string[] {
  let at = 0
  while (at < list.length) {
    const head = list[at]!.replace(/^[({]+/, '')
    if (head === '' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || BEFORE_PROGRAM.has(head)) { at++; continue }
    // `env [options] [NAME=value]… program`: the program is what runs. With no program, env only prints.
    if (head === 'env' || head.endsWith('/env')) {
      at++
      while (at < list.length && (list[at]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[at]!))) at += ENV_VALUE_OPTS.has(list[at]!) ? 2 : 1
      continue
    }
    return [head, ...list.slice(at + 1)]
  }
  return []
}

/** A flag that only leaves files out: its value is not something the program reads. */
const LEAVES_OUT_FLAG = /^(?:exclude|ignore|skip)(?:-dir|-glob|-pattern)?$/

/** `value` without the quotes at either end. Walked from both ends: a pattern anchored at the end costs the square of a long run. */
function unquoted(value: string): string {
  let from = 0, to = value.length
  while (from < to && (value[from] === '"' || value[from] === "'")) from++
  while (to > from && (value[to - 1] === '"' || value[to - 1] === "'")) to--
  return value.slice(from, to)
}

/** The values of `--flag=value` arguments, without their quotes. */
function flagValues(rest: readonly string[]): string[] {
  const out: string[] = []
  for (const item of rest) {
    const m = /^--?([A-Za-z][\w.-]*)=(.+)$/.exec(item)
    if (m !== null && !LEAVES_OUT_FLAG.test(m[1]!)) out.push(unquoted(m[2]!))
  }
  return out
}

/**
 * Where the $( ) that opens just before `from` ends: the index of its closing parenthesis, or the end of the text. Quote-aware:
 * a parenthesis inside single or double quotes does not count, a nested $( ) is skipped as a whole wherever it sits (even in double
 * quotes, where the shell still runs it), a backslash escapes the next character, and a bare ( ) pair inside nests (#947 follow-up).
 */
function endOfSub(command: string, from: number): number {
  let single = false, double = false, depth = 0
  for (let j = from; j < command.length; j++) {
    const ch = command[j]!
    if (single) { if (ch === "'") single = false; continue }
    if (ch === '\\') { j++; continue }
    if (ch === "'" && !double) { single = true; continue }
    if (ch === '"') { double = !double; continue }
    if (ch === '$' && command[j + 1] === '(') { j = endOfSub(command, j + 2); continue }
    if (double) continue
    if (ch === '(') depth++
    else if (ch === ')') { if (depth === 0) return j; depth-- }
  }
  return command.length
}

/**
 * The commands a shell would run inside $( ) or backticks. Quote-aware (#947 review B2): inside single quotes nothing is expanded,
 * so a note that quotes $(cat …) is text; a double-quoted $( ) does run; a backslash-escaped one does not; $( ) nests, and a
 * quoted closing parenthesis does not end one.
 */
function substitutions(command: string): string[] {
  const out: string[] = []
  let single = false, double = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (single) { if (ch === "'") single = false; continue }
    if (ch === '\\') { i++; continue }
    if (ch === "'" && !double) { single = true; continue }
    if (ch === '"') { double = !double; continue }
    if (ch === '$' && command[i + 1] === '(') {
      const end = endOfSub(command, i + 2)
      out.push(command.slice(i + 2, end))
      i = end
      continue
    }
    if (ch === '`') {
      const end = command.indexOf('`', i + 1)
      const stop = end < 0 ? command.length : end
      out.push(command.slice(i + 1, stop))
      i = stop
    }
  }
  return out
}

/** Whether a shell command, read word by word, reads, sends or copies a protected target, or makes a request with a credential header. */
function shellCard(command: string, kind: CredentialKind, depth = 0): boolean {
  const text = withoutHeredocs(command)
  if (depth < 3) for (const inner of substitutions(text)) if (shellCard(inner, kind, depth + 1)) return true
  for (const segment of segments(text)) {
    const protectedHere = (item: string): boolean => kind === 'credential-file' ? matchesFile(item) : kind === 'other-session' ? matchesOther(item) : false
    // A redirect reads or writes its target: < file reads it, > file writes it.
    const { command: bare, targets } = redirections(segment)
    if (targets.some(protectedHere)) return true
    const w = fromProgram(words(bare))
    if (w.length === 0) continue
    const verb = (w[0]!.split('/').pop() ?? '').toLowerCase()
    const rest = w.slice(1)
    if (kind !== 'authorization-header' && rest.some(item => { const file = READS_FILE_FLAG.exec(item)?.[1]; return file !== undefined && protectedHere(unquoted(file)) })) return true
    if (REQUESTS.has(verb)) {
      if (kind === 'authorization-header' && AUTH_HEADER.test(segment)) return true
      // curl -d @file, --data-binary @file, -F name=@file, -T file, --upload-file file, wget --post-file file: the file is sent.
      for (let i = 0; i < rest.length; i++) {
        const word = rest[i]!
        const sent = sentByAt(word) ?? /^(?:--upload-file|--post-file|--body-file)=(.+)$/.exec(word)?.[1]
          ?? (/^(-T|--upload-file|--post-file|--body-file)$/.test(word) ? rest[i + 1] : undefined)
        if (sent !== undefined && protectedHere(sent)) return true
      }
      continue
    }
    if (SHELLS.has(verb) && depth < 2) {
      const at = rest.findIndex(item => item === '-c' || /^-[a-z]*c$/.test(item))
      if (at >= 0 && rest[at + 1] !== undefined) { if (shellCard(rest[at + 1]!, kind, depth + 1)) return true; continue }
    }
    if (EXECUTORS.has(verb) || SHELLS.has(verb) || (verb === 'find' && rest.some(item => /^-(exec|execdir|ok|okdir)$/.test(item)))) {
      // Inline `node -e/-p <code>` or `python3 -c <code>` reuses codeCard target analysis (#895); non-code args still check protectedHere.
      const inline = inlineExecutorCall(verb, rest)
      if (inline !== undefined) {
        if (kind === 'authorization-header') {
          if (AUTH_HEADER.test(segment) && AUTH_REQUEST_CODE.test(segment)) return true
          continue
        }
        if (inline.extraArgs.some(protectedHere)) return true
        if (codeCard(inline.code, kind)) return true
        continue
      }
      // What these run cannot be read from the command: a protected name anywhere in it counts, and so does a credential header with a request.
      if (kind === 'authorization-header') { if (AUTH_HEADER.test(segment) && AUTH_REQUEST_CODE.test(segment)) return true }
      else if (protectedHere(segment)) return true
      continue
    }
    if (kind === 'authorization-header') continue
    if (PATTERN_FIRST.has(verb)) {
      const { targets, patternFiles, globs } = patternCommandTargets(verb, rest)
      if (targets.some(protectedHere) || patternFiles.some(protectedHere) || globs.some(protectedHere)) return true
      continue
    }
    const plain = rest.filter(item => !item.startsWith('-') && !/^\d?[<>]/.test(item))
    if (verb === 'git') {
      const at = gitSubcommandAt(rest)
      if (GIT_READS.has(rest[at] ?? '') && rest.slice(at + 1).filter(item => !item.startsWith('-') && !/^\d?[<>]/.test(item)).some(protectedHere)) return true
      if (gitRevisionPaths(rest).some(protectedHere)) return true
      continue
    }
    if (READS.has(verb)) { if (plain.some(protectedHere)) return true; continue }
    if (QUIET.has(verb)) continue
    // An unknown program given a path to a protected place: it may read it, so it counts (a bare word does not).
    if ([...plain, ...flagValues(rest)].some(item => protectedHere(item) && /[/~]|^\./.test(item))) return true
  }
  return false
}

/**
 * A `web_search(...)` call whose whole argument is plain literal text (one quoted string, or an object of plain keys and
 * quoted strings) is a search term: a product name or an ordinary sentence, never a place the call reads (#895,
 * 2026-11-27). Only such a call is emptied before the program text is judged. An argument that holds anything else (an
 * identifier, a call, a template, a concatenation, a nested call) is not text, so the old rule applies to it unchanged.
 */
const QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`
const SEARCH_TERM_CALL = new RegExp(
  String.raw`\b(?:tools\.)?web_search\s*\(\s*(?:${QUOTED}|\{\s*(?:(?:[A-Za-z_$][\w$]*|${QUOTED})\s*:\s*(?:${QUOTED})\s*(?:,\s*)?)*\})\s*\)`, 'g')
const withoutSearchTerms = (code: string): string => code.replace(SEARCH_TERM_CALL, 'web_search()')

/** The call that starts at `at`: its balanced parentheses when it has them, else a short window (#895 residual). */
function siteWindow(code: string, at: number, cap = 1200): string {
  const open = code.indexOf('(', at)
  if (open < 0 || open - at > 40) return code.slice(at, Math.min(at + 200, code.length))
  let depth = 0, quote = ''
  for (let i = open; i < code.length && i - at <= cap; i++) {
    const ch = code[i]!
    if (quote !== '') { if (ch === '\\') { i++; continue } if (ch === quote) quote = ''; continue }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth === 0) return code.slice(at, i + 1) }
  }
  return code.slice(at, Math.min(at + cap, code.length))
}

/** Split a binding at top-level punctuation, not inside a pattern or a quoted/default value. */
function bindingParts(text: string, separator: string, firstOnly = false): string[] {
  const out: string[] = []
  let from = 0, depth = 0, quote = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote !== '') {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch.charCodeAt(0) === 96) { quote = ch; continue }
    if ('{[('.includes(ch)) depth++
    else if ('}])'.includes(ch)) depth--
    else if (depth === 0 && ch === separator) {
      out.push(text.slice(from, i))
      if (firstOnly) return out
      from = i + 1
    }
  }
  out.push(text.slice(from))
  return out
}

/** Actual local bindings, not property keys: `field: local` binds local; defaults are values, not bindings. */
function paramNames(list: string): string[] {
  const out: string[] = []
  const add = (raw: string): void => {
    const pattern = bindingParts(raw.trim().replace(/^\.\.\./, ''), '=')[0]!.trim()
    if (pattern.startsWith('{') && pattern.endsWith('}')) {
      for (const property of bindingParts(pattern.slice(1, -1), ',')) {
        const pair = bindingParts(property, ':')
        add(pair.length > 1 ? pair.slice(1).join(':') : property)
      }
    } else if (pattern.startsWith('[') && pattern.endsWith(']')) {
      for (const element of bindingParts(pattern.slice(1, -1), ',')) add(element)
    } else if (/^[A-Za-z_$][\w$]*$/.test(pattern)) out.push(pattern)
  }
  for (const raw of bindingParts(list, ',')) add(raw)
  return out
}

/** The names a function or arrow declares; call sites and callbacks bind their parameters to carried values. */
function declaredParams(code: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const m of code.matchAll(/function\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g)) out.set(m[1]!, paramNames(m[2]!))
  for (const m of code.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/g)) out.set(m[1]!, paramNames(m[2] ?? m[3] ?? ''))
  return out
}

/**
 * Names whose own value carries a protected target: a declaration, a loop over one, a plain assignment, a destructuring
 * from such a value, a callback over such a list, or a call that passes it on. A read of such a name reads the target; a
 * name listed or mentioned without being carried is only a mention (#895 residual; review R1–R3 added the bindings).
 */
function carryingNames(code: string, kind: CredentialKind): Set<string> {
  const hit = (text: string): boolean => (kind === 'credential-file' ? matchesFileInCode(text) : matchesOther(text))
  const names = new Set<string>()
  const carried = (text: string): boolean => hit(text) || [...names].some(name => new RegExp('\\b' + name + '\\b').test(text))
  const declared = declaredParams(code)
  // A declaration, a loop over one, or a plain assignment: `let p; p = '…'` still carries the target (#895 residual).
  const decl = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|for\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+|\b([A-Za-z_$][\w$]*)\s*=(?![=>])/g
  // Scan to the top-level '=' using the same balanced-pattern splitter as paramNames; the first '}' may be nested.
  const destructure = /(?:const|let|var)\s*(?=\{)/g
  const callback = /([A-Za-z_$][\w$.]*)\s*\.\s*(?:forEach|map|filter|find|some|every|flatMap|reduce|reduceRight)\s*\(\s*(?:\(([^)]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>|([A-Za-z_$][\w$]*)\s*\))/g
  for (let pass = 0; pass < 3; pass++) {
    let m: RegExpExecArray | null
    decl.lastIndex = 0
    while ((m = decl.exec(code)) !== null) {
      const name = m[1] ?? m[2] ?? m[3]!
      if (names.has(name)) continue
      const value = code.slice(decl.lastIndex, Math.min(decl.lastIndex + 600, code.length))
      const iterable = m[2] === undefined || m[2] === null ? value : value.slice(0, value.indexOf(')') < 0 ? 200 : value.indexOf(')'))
      if (carried(iterable)) names.add(name)
    }
    destructure.lastIndex = 0
    while ((m = destructure.exec(code)) !== null) {
      const tail = code.slice(destructure.lastIndex)
      const pattern = bindingParts(tail, '=', true)[0]!.trimEnd()
      if (!pattern.endsWith('}') || tail[pattern.length] === undefined) continue
      const value = tail.slice(pattern.length).replace(/^\s*=\s*/, '').split(/[\n;]/)[0]!.slice(0, 400)
      if (carried(value)) for (const name of paramNames(pattern)) names.add(name)
    }
    callback.lastIndex = 0
    while ((m = callback.exec(code)) !== null) {
      if (!carried(m[1]!)) continue
      if (m[2] !== undefined) for (const name of paramNames(m[2])) names.add(name)
      else if (m[3] !== undefined) names.add(m[3])
      else if (m[4] !== undefined) for (const name of declared.get(m[4]) ?? []) names.add(name)
    }
    for (const [callee, params] of declared) {
      const call = new RegExp('\\b' + callee.replace(/\$/g, '\\$') + '\\s*\\(([^)]*)\\)', 'g')
      let c: RegExpExecArray | null
      while ((c = call.exec(code)) !== null) if (carried(c[1]!)) for (const name of params) names.add(name)
    }
  }
  return names
}

/**
 * Whether a program text reads, sends or copies a protected place, or makes a request with a credential header. A name that
 * is only enumerated or mentioned elsewhere in the same call is not a target (#895 residual); the read, send or copy that
 * names it, or a value carrying it, is. A read whose argument is a function parameter stays a card while the code carries a
 * protected value anywhere (review R1): whether that parameter holds the target cannot be read from the call, so it fails
 * closed rather than passing a real read.
 */
/** Literal command string from `tools.bash({ command: '...' })` when statically plain text; undefined if dynamic. */
const LITERAL_TOOLS_BASH = new RegExp(
  String.raw`^tools\.bash\s*\(\s*\{\s*(?:command|"command"|'command')\s*:\s*(${QUOTED})\s*,?\s*\}\s*\)$`,
)
function unquoteLiteral(raw: string): string | undefined {
  const inner = raw.slice(1, -1)
  let out = ''
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch !== '\\') { out += ch; continue }
    if (i + 1 >= inner.length) return undefined
    const next = inner[++i]!
    switch (next) {
      case '\\': out += '\\'; break
      case "'": out += "'"; break
      case '"': out += '"'; break
      case 'n': out += '\n'; break
      case 'r': out += '\r'; break
      case 't': out += '\t'; break
      case 'b': out += '\b'; break
      case 'f': out += '\f'; break
      case 'v': out += '\v'; break
      case '0': out += '\0'; break
      case '\n': break
      default: return undefined
    }
  }
  return out
}

function codeCard(code: string, kind: CredentialKind): boolean {
  if (kind === 'authorization-header') return AUTH_HEADER.test(code) && AUTH_REQUEST_CODE.test(code)
  const read = withoutSearchTerms(code)
  const hit = (text: string): boolean => (kind === 'credential-file' ? matchesFileInCode(text) : matchesOther(text))
  const carrying = carryingNames(read, kind)
  const mentions = (text: string): boolean => [...carrying].some(name => new RegExp('\\b' + name + '\\b').test(text))
  const params = carrying.size === 0 ? new Set<string>() : new Set([...declaredParams(read).values()].flat())
  const bound = (text: string): boolean => [...params].some(name => new RegExp('\\b' + name + '\\b').test(text))
  const sites = new RegExp(READ_CODE.source, 'g')
  for (let m = sites.exec(read); m !== null; m = sites.exec(read)) {
    const window = siteWindow(read, m.index)
    const bashLit = LITERAL_TOOLS_BASH.exec(window)
    if (bashLit !== null) {
      const decoded = unquoteLiteral(bashLit[1]!)
      if (decoded !== undefined) {
        if (shellCard(decoded, kind)) return true
        sites.lastIndex = m.index + window.length
        continue
      }
    }
    if (hit(window) || mentions(window) || bound(window)) return true
  }
  return false
}

/** Tools whose arguments are notes, descriptions or reports: text the host passes on, never a target. */
const NOTE_TOOLS: ReadonlySet<string> = new Set([
  'todo_write',
  'a2a_ticket_read', 'a2a_ticket_report', 'a2a_ticket_ack', 'a2a_ticket_handback', 'a2a_ticket_request', 'a2a_ticket_note', 'a2a_outbound_request',
  'a2a_decision_decide', 'a2a_decision_propose', 'a2a_member_rules_propose', 'a2a_member_rules_apply', 'a2a_status', 'a2a_task_read', 'a2a_tasks', 'a2a_teams', 'a2a_probe', 'a2a_report',
  'superagent_note', 'superagent_reply', 'superagent_read', 'superagent_status', 'superagent_route', 'superagent_split', 'superagent_request', 'superagent_assign', 'superagent_org_read', 'superagent_net_doctor',
  'superagent_decision_propose', 'superagent_issue_propose', 'superagent_rules_propose', 'superagent_rules_apply', 'superagent_rule_templates', 'superagent_blueprint_propose', 'superagent_blueprint_apply', 'superagent_blueprint_withdraw',
])
/** Only the tools that carry text a person or the host reads. The file-transfer tools (a2a_file_*) read and write files, so a prefix is not enough (#947 review N1); a tool not named here keeps the old rule. */
const isNoteTool = (tool: string): boolean => NOTE_TOOLS.has(tool)

/** The paths a note tool is asked to stage: the strings of its files field, nothing else. */
function fileTargets(args: unknown): string[] {
  if (args === null || typeof args !== 'object') return []
  const files = (args as Record<string, unknown>).files
  return Array.isArray(files) ? files.filter((item): item is string => typeof item === 'string') : []
}

/**
 * Which of the hits make the owner's card (#895). Structured tools are read by field: the file a read or write names is
 * the target, a search term and the body of a write are not; a shell command is read word by word. A tool or shape that is
 * not known keeps the old rule (every hit is a card).
 */
export function credentialVerdict(tool: string, args: unknown): CredentialVerdict {
  const kinds = credentialAccess(args)
  if (kinds.length === 0) return { kinds, card: [] }
  const card = (rule: (kind: CredentialKind) => boolean): CredentialVerdict => ({ kinds, card: kinds.filter(rule) })
  const place = (target: string | undefined) => (kind: CredentialKind): boolean => target !== undefined && (kind === 'credential-file' ? matchesFile(target) : kind === 'other-session' ? matchesOther(target) : false)
  switch (tool) {
    case 'read': case 'read_image': case 'write': case 'edit':
    case 'Read': case 'Write': case 'Edit':
    case 'read_file': case 'write_file': case 'edit_file': case 'view_file': {
      const target = field(args, ['file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath'])
      return target === undefined ? { kinds, card: kinds } : card(place(target))
    }
    case 'grep': case 'Grep': case 'grep_search': {
      // The pattern is a search term; the path and the file filter are where it looks, and a search reads what it finds.
      const scope = [field(args, ['path', 'SearchPath']), field(args, ['include', 'glob'])].filter((item): item is string => item !== undefined).join(' ')
      return card(place(scope === '' ? undefined : scope))
    }
    case 'glob': case 'Glob': case 'find_by_name': case 'web_fetch': return card(() => false)
    case 'bash': case 'Bash': case 'run_command': {
      const command = field(args, ['command', 'CommandLine'])
      return command === undefined ? { kinds, card: kinds } : card(kind => shellCard(command, kind))
    }
    case 'run_code': {
      const code = field(args, ['code'])
      return code === undefined ? { kinds, card: kinds } : card(kind => codeCard(code, kind))
    }
    default: {
      if (!isNoteTool(tool)) return { kinds, card: kinds }
      // A note tool's text is inert, but its files field names workspace files the host stages and sends to the owner: a protected one is an actual send (#947 follow-up)
      const files = fileTargets(args)
      return card(kind => files.some(file => kind === 'credential-file' ? matchesFile(file) : kind === 'other-session' ? matchesOther(file) : false))
    }
  }
}