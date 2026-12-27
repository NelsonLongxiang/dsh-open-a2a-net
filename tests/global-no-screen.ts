/**
 * Vitest global setup: no test asks a program on the screen of whoever runs it, or shows something there. The command-line client does both through
 * macOS's `osascript`; for the whole run the first one on PATH is one that only fails, as on a machine without it. Without this, a report program that a test
 * started put its question to the developer's own Terminal, and left it standing there. A test that needs an answer puts one of its own in front (tests/desk.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export default function setup(): () => void {
  const bin = mkdtempSync(join(tmpdir(), 'a2a-test-bin-'))
  writeFileSync(join(bin, 'osascript'), '#!/bin/sh\necho "osascript is not started in tests" >&2\nexit 1\n', { mode: 0o755 })
  process.env.PATH = [bin, process.env.PATH].filter(Boolean).join(delimiter)
  return () => { rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
}
