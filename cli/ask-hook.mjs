#!/usr/bin/env node
/**
 * Cross-platform Claude Code PermissionRequest hook for AskUserQuestion (macOS, Linux, and Windows).
 * Claude Code runs this beside a question to its user (`matcher: "AskUserQuestion"`). The question
 * stays open in its window as well, and whichever answer arrives first counts. When no report program
 * runs on this machine (or stays away for 60 s), this exits 0 with no output so Claude Code behaves
 * normally. Never logs question or answer content.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const home = process.platform === 'win32'
  ? (process.env.USERPROFILE || homedir())
  : (process.env.HOME || process.env.USERPROFILE || homedir())
const dir = join(home, '.a2a', 'asking')
const pid = String(process.pid)
const askJson = join(dir, `${pid}.json`)
const askNew = join(dir, `${pid}.new`)
const askAnswer = join(dir, `${pid}.answer`)
const rawTick = Number(process.argv[2])
const tickMs = Number.isFinite(rawTick) && rawTick >= 10 && rawTick <= 1_000 ? rawTick : 1_000
const FRESH_MS = 60_000

const isThere = n => {
  if (!Number.isSafeInteger(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

const isFresh = file => {
  try {
    const stat = lstatSync(file)
    return stat.isFile() && Number.isFinite(stat.mtimeMs) && Math.abs(Date.now() - stat.mtimeMs) <= FRESH_MS
  } catch {
    return false
  }
}

const heard = () => {
  let names = []
  try { names = readdirSync(dir) } catch { return false }
  for (const name of names) {
    const match = /^on\.(\d+)$/.exec(name)
    if (match !== null && isThere(Number(match[1])) && isFresh(join(dir, name))) return true
  }
  return false
}

const cleanup = () => {
  for (const file of [askJson, askNew, askAnswer]) {
    try { rmSync(file, { force: true }) } catch { /* best-effort */ }
  }
}

if (!heard()) process.exit(0)

process.on('exit', cleanup)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try { process.on(sig, () => { cleanup(); process.exit(0) }) } catch { /* unsupported signal on platform */ }
}

const readStdin = () => new Promise(resolve => {
  const chunks = []
  process.stdin.on('data', chunk => { chunks.push(chunk) })
  process.stdin.on('end', () => { resolve(Buffer.concat(chunks)) })
  process.stdin.on('error', () => { resolve(Buffer.alloc(0)) })
})

const pause = ms => new Promise(resolve => { setTimeout(resolve, ms) })

const writeStdout = text => new Promise(resolve => {
  let done = false
  const finish = () => { if (!done) { done = true; resolve() } }
  process.stdout.once('error', finish)
  try {
    process.stdout.write(text, 'utf8', finish)
  } catch {
    finish()
  }
})

const validJsonObject = text => {
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

const payload = await readStdin()
if (!heard() || payload.length === 0 || !validJsonObject(payload.toString('utf8'))) process.exit(0)

try {
  writeFileSync(askNew, payload, { mode: 0o600 })
  renameSync(askNew, askJson)
} catch {
  cleanup()
  process.exit(0)
}

let gone = 0
while (existsSync(askJson) && gone < 60) {
  if (existsSync(askAnswer)) {
    let answer
    try { answer = readFileSync(askAnswer, 'utf8') } catch { /* gone in between */ }
    if (typeof answer === 'string' && validJsonObject(answer)) await writeStdout(answer)
    cleanup()
    process.exit(0)
  }
  if (heard()) gone = 0
  else gone += 1
  await pause(tickMs)
}
cleanup()
process.exit(0)
