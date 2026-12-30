/** Windows local subprocess helper: browser and inbox data pass only over stdin, never through a shell. */
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Windows's own PowerShell with one of the scripts beside this file: the program, and what stands behind it. */
export const powershell = (script, ...more) => [join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', fileURLToPath(new URL(script, import.meta.url)), ...more]]

export function runLocal(file, args, timeout, input = '', env = process.env) {
  return new Promise(resolve => {
    const child = execFile(file, args, { encoding: 'utf8', cwd: dirname(fileURLToPath(import.meta.url)), windowsHide: true, timeout, env, maxBuffer: 1024 * 1024 }, (error, out) => {
      resolve(error ? undefined : out.trim())
    })
    child.stdin?.on('error', () => {}).end(input)
  })
}

export function windowsSession(action, data, timeout) {
  return runLocal(...powershell('./windows-session.ps1', action), timeout, JSON.stringify(data))
}

export async function confirmBrowser(name, letters, opens, seconds, destinations = []) {
  const permission = (destinations.includes('window') ? '发给 Claude Code 的会直接打进它的窗口，算你本人在那里说的。' : '') + (opens ? '还能新开会话并批准会话的操作。' : '')
  const named = destinations.filter(one => one !== 'window'), scope = named.length ? '（' + named.join('、') + '）' : ''
  const action = destinations.includes('claude-code') || destinations.includes('codex') ? '发送消息和答选择题' : '发送消息'
  const text = '浏览器「' + name + '」请求以你的身份向本机会话' + scope + action + '。' + permission +
    '\n\n请核对网页上的四位短码。只有你刚刚发起了请求、短码一致并且独自使用这个浏览器时，才点「允许」。授权后这个浏览器可以继续' + action + '。'
  const result = await windowsSession('confirm', { text, letters, allow: '允许', deny: '不允许', timeout: seconds * 1000 }, (seconds + 30) * 1000)
  if (result === undefined) throw new Error('Windows confirmation unavailable')
  return result === 'allow' ? true : result === 'deny' ? false : undefined
}
