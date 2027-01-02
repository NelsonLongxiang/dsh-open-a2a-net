/**
 * What Codex runs after each tool, once its user has let it: gives the next words that wait for that session, and Codex reads them before it goes on. A copy of this lies in
 * ~/.a2a/codex-hook beside the words (`codex-step.mjs`). Whatever is wrong, it says nothing and ends well: the words go in another way then.
 */
import { readdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

try {
  const at = process.argv[2], { transcript_path: log } = JSON.parse(readFileSync(0, 'utf8'))
  // Nothing goes in while the program that lays the words is not there, or may not send any.
  if (Math.abs(Date.now() - statSync(join(at, 'on')).mtimeMs) < 60_000) {
    for (const name of readdirSync(join(at, 'wait')).sort()) {
      // They are for the session whose log this is: a helper of it tells the session's number too, and a log of its own.
      if (!name.endsWith('.txt') || !String(log).includes(name.slice(0, 36))) continue
      // Their row comes behind what the log holds now: the number for that is the fourth part of the name. Another tool's was quicker, or they have been taken back.
      const to = join(at, 'taken', name.split('.').map((part, n) => n === 3 ? statSync(log).size : part).join('.'))
      try { renameSync(join(at, 'wait', name), to) } catch { continue }
      const said = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: readFileSync(to, 'utf8') } }
      // Only ASCII goes out, whatever code page stands between.
      process.stdout.write(JSON.stringify(said).replace(/[\u007f-\uffff]/g, sign => `\\u${sign.charCodeAt(0).toString(16).padStart(4, '0')}`))
      break
    }
  }
} catch { /* they stay, or are brought back */ }
