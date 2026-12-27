/** Windows PowerShell 5.1 hosts just the dialog. No browser data on the command line. */
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./windows-session.ps1', import.meta.url))

export async function confirmBrowser(name, letters, opens, seconds) {
  const permission = opens ? '还能新开会话并批准会话的操作。' : ''
  const text = '浏览器「' + name + '」请求以你的身份向本机会话发送消息。' + permission +
    '\n\n请核对网页上的四位短码。只有你刚刚发起了请求、短码一致并且独自使用这个浏览器时，才点「允许」。授权后这个浏览器可以继续发送消息。'
  const input = JSON.stringify({ text, letters, allow: '允许', deny: '不允许', timeout: seconds * 1000 })
  const file = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const args = ['-NoLogo', '-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', helper]
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd: dirname(helper), windowsHide: true, timeout: (seconds + 30) * 1000 }, (error, out) => {
      if (error) return reject(new Error('Windows confirmation unavailable'))
      const choice = out.trim()
      resolve(choice === 'allow' ? true : choice === 'deny' ? false : undefined)
    })
    // A failed launch can also close stdin before the write completes.
    child.stdin?.on('error', () => {}).end(input)
  })
}
