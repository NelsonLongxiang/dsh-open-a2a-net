/** Windows local subprocess helper: browser and inbox data pass only over stdin, never through a shell. */
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./windows-session.ps1', import.meta.url))

export function runLocal(file, args, timeout, input = '', env = process.env) {
  return new Promise(resolve => {
    const child = execFile(file, args, { encoding: 'utf8', cwd: dirname(helper), windowsHide: true, timeout, env, maxBuffer: 1024 * 1024 }, (error, out) => {
      resolve(error ? undefined : out.trim())
    })
    child.stdin?.on('error', () => {}).end(input)
  })
}

export function windowsSession(action, data, timeout) {
  const file = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return runLocal(file, ['-NoLogo', '-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', helper, action], timeout, JSON.stringify(data))
}

export async function confirmBrowser(name, letters, opens, seconds, destinations = []) {
  const permission = opens ? '还能新开会话并批准会话的操作。' : ''
  const scope = destinations.length ? '（' + destinations.join('、') + '）' : ''
  const text = '浏览器「' + name + '」请求以你的身份向本机会话' + scope + '发送消息。' + permission +
    '\n\n请核对网页上的四位短码。只有你刚刚发起了请求、短码一致并且独自使用这个浏览器时，才点「允许」。授权后这个浏览器可以继续发送消息。'
  const result = await windowsSession('confirm', { text, letters, allow: '允许', deny: '不允许', timeout: seconds * 1000 }, (seconds + 30) * 1000)
  if (result === undefined) throw new Error('Windows confirmation unavailable')
  return result === 'allow' ? true : result === 'deny' ? false : undefined
}
