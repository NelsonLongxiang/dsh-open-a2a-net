/**
 * Which harness an identity runs in: the program around the model (Claude Code, Codex, Antigravity, Pi, DSH …). Every
 * identity names it. `init` takes `--harness <id>` or A2A_HARNESS, and without them finds out by what a harness puts into the
 * environment of the commands it runs; so does `publish`, for an identity that does not say it yet. The mark is signed into the
 * identity's own card (`capabilities.harness`); that it is true the identity alone answers for.
 */

/** The harnesses that give themselves away, by the variables each sets for its commands. */
const SIGNS = {
  'claude-code': ['CLAUDECODE'],
  codex: ['CODEX_THREAD_ID', 'CODEX_CI', 'CODEX_SANDBOX'],
  antigravity: ['ANTIGRAVITY_AGENT'],
  'gemini-cli': ['GEMINI_CLI'],
  cursor: ['CURSOR_AGENT'],
  opencode: ['OPENCODE'],
  copilot: ['COPILOT_CLI'],
  pi: ['PI_CODING_AGENT'],
  dsh: ['DSH_SESSION_ID'],
}

/** The variable that names the session a command runs in, for the harnesses whose sessions stand on the owner's list as `<harness>:<its number>`. */
const SESSION = { 'claude-code': 'CLAUDE_CODE_SESSION_ID', codex: 'CODEX_THREAD_ID' }

/** Other names of the same harness, so that a list of agents shows one. */
export const ALSO = {
  claude: 'claude-code', agy: 'antigravity', gemini: 'gemini-cli', 'cursor-cli': 'cursor', 'copilot-cli': 'copilot',
  'github-copilot': 'copilot', 'github-copilot-cli': 'copilot', 'deepseek-harness': 'dsh',
}

/** The ids `--harness` is explained with. Any other in the same form is taken as well: a new harness needs no new release. */
export const HARNESS_IDS = [...Object.keys(SIGNS), 'script']

/** A harness id as it is written down, or undefined when the text is none (src/harness.ts reads by the same form). */
export function harnessId(text) {
  const id = String(text ?? '').trim().toLowerCase()
  return !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) ? undefined : Object.hasOwn(ALSO, id) ? ALSO[id] : id
}

/** The session of that harness in which this environment stands, by its id on the owner's list; undefined when nothing says. */
export function sessionIn(harness, env) {
  const number = env[SESSION[harness]] ?? ''
  return /^[\w-]{1,128}$/.test(number) ? `${harness}:${number}` : undefined
}

/**
 * The harnesses whose marks stand in this environment. One: that is it. Two: one was started from the other's shell and has its
 * marks as well, and which of them is asking cannot be told from here.
 */
export function harnessesIn(env) {
  const found = Object.keys(SIGNS).filter(id => SIGNS[id].some(name => (env[name] ?? '') !== ''))
  // AI_AGENT is the common way to say it: `pi`, with a version behind the name (`claude-code_2-1-355_agent`), or, by GitHub
  // Copilot, with the place it runs in (`github_copilot_vscode_agent`). A bare `1` or `false` says none, and what has no known form is asked for.
  const name = String(env.AI_AGENT ?? '').trim().toLowerCase()
  const said = /^(\d+|true|yes|false|no|none|agent)$/.test(name) ? undefined : name.startsWith('github_copilot') ? 'copilot' : harnessId(name.replace(/[_@/\s]v?\d.*$/, ''))
  return [...new Set(said === undefined ? found : [...found, said])]
}
