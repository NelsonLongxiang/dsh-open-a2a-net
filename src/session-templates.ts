/**
 * The prompt templates a session can use, as the plugin `dsh-prompt-templates` on this host keeps them: those for every session
 * and the session's own, with what looks like a password or a key blacked out.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-templates
 */
import { within } from './session-transcript.ts'

/** One template. With `redacted` or `cut` its text is not whole. */
export interface SessionTemplate {
  readonly id: string
  readonly title: string
  readonly scope: 'global' | 'session'
  readonly category?: string
  readonly text: string
  readonly redacted?: true
  readonly cut?: true
}

/** The characters one text may have, and all of them together. */
const TEXT_MOST = 20_000, ALL_MOST = 500_000

const HIDDEN = '〔已遮住〕'
/** A private key, the usual forms of tokens, a login in an address, and what stands behind a word for one of these. */
const SECRETS: readonly (readonly [looks: RegExp, instead: string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, HIDDEN],
  [/\b(?:(?:dshod_|gh[pousr]_|github_pat_|sk-|[rs]k_(?:live|test)_|xox[abprs]-|AIza|glpat-|eyJ)[\w.-]{12,}|A[KS]IA[A-Z\d]{16}(?![A-Z\d])|(?:npm|hf)_[A-Za-z\d]{30,})/g, HIDDEN],
  [/(:\/\/[^\s/:@]+:)[^\s/@?#]+@/g, `$1${HIDDEN}@`],
  [/((?:password|passwd|secret|(?:api|secret|access|private)[ _-]?key|密码|口令|密钥)(?:\\*["'])?\s*(?:[:=：]|是|为)\s*(?:\\*["'])?)(?=[!-~]*\d)[\w!@#%^&*+/=.~-]{6,}/gi, `$1${HIDDEN}`],
  // Digits alone behind these words are a count.
  [/((?:\b(?:bearer|basic)\s|(?:token|cookie|令牌)(?:\\*["'])?\s*(?:[:=：]|是|为))\s*(?:\\*["'])?)(?=[!-~]*\d)(?=[!-~]*[a-z])[\w!@#%^&*+/=.~-]{8,}/gi, `$1${HIDDEN}`],
]
export const hideSecrets = (text: string): string => SECRETS.reduce((shown, [looks, instead]) => shown.replace(looks, instead), text)
const hide = hideSecrets

/**
 * The templates of one session, out of what the plugin hands its own panel (every session's), in its order.
 * @param items - the plugin's rows.
 * @param id - the session.
 * @returns the rows it may use; `cut` when there are more than go out at a time.
 */
export function templatesOf(items: readonly unknown[], id: string): { readonly templates: readonly SessionTemplate[]; readonly cut?: true } {
  const templates: SessionTemplate[] = []
  let left = ALL_MOST
  for (const item of items) {
    const { id: key, name, content, scope, session_id: of, category } = (item ?? {}) as Readonly<Record<string, unknown>>
    if (typeof key !== 'string' || typeof name !== 'string' || typeof content !== 'string' || (scope !== 'global' && of !== id)) continue
    const part = within(content, TEXT_MOST), title = hide(name), text = hide(part.text)
    left -= title.length + text.length
    if (left < 0) return { templates, cut: true }
    templates.push({
      id: key, title, scope: scope === 'global' ? 'global' : 'session', ...(typeof category === 'string' ? { category } : {}), text,
      ...(title === name && text === part.text ? {} : { redacted: true }), ...(part.cut === true ? { cut: true } : {}),
    })
  }
  return { templates }
}

/**
 * Ask the plugin for them.
 * @param ask - asks an address of this host.
 * @param id - the session.
 * @returns what the owner's page is answered.
 */
export async function sessionTemplates(ask: (path: string) => Promise<Response>, id: string): Promise<{ readonly status: number; readonly response: Record<string, unknown> }> {
  try {
    const res = await ask('/plugins/dsh-prompt-templates/templates')
    if (res.status === 404) return { status: 501, response: { ok: false, code: 'no-template-plugin', error: 'this host has no prompt templates' } }
    const { items } = await res.json() as { readonly items: readonly unknown[] }
    return { status: 200, response: { ok: true, id, ...templatesOf(items, id) } }
  } catch { // No answer, or another than its rows.
    return { status: 500, response: { ok: false, code: 'unreadable', error: 'the plugin that keeps the templates did not hand them out', next: 'try again; if it stays so, see on the host whether its panel for prompt templates opens' } }
  }
}
