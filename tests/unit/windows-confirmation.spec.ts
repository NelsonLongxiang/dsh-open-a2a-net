// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { browserGate } from '../../cli/say.mjs'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => 'win32' }))
const run = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFile: run }))
afterEach(() => { vi.unstubAllEnvs(); run.mockReset() })

const browser = { mark: 'b'.repeat(64), name: '浏览器 & $(test)' }
function desk(opens = false, destinations: string[] = []) {
  vi.stubEnv('SystemRoot', 'C:\\Windows')
  const folder = mkdtempSync(join(tmpdir(), 'a2a-confirm-')), log = vi.fn()
  const gate = browserGate(folder, log, opens, destinations)
  const input = vi.fn()
  let finish: (error: Error | null, out: string) => void
  run.mockImplementation((_file, _args, _options, done) => {
    finish = done
    return { stdin: { on: () => ({ end: input }) } }
  })
  return {
    gate, input, log, folder, file: join(folder, 'browsers.json'),
    async reply(out: string, error: Error | null = null, count = 1) {
      await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(count))
      finish(error, out)
      await setImmediate()
    },
  }
}

it('hides PowerShell, sends just one prompt over stdin and records a deliberate decision', async () => {
  const d = desk(true)
  const request = d.gate(browser)
  expect(request).toEqual({ code: 'browser-asks', confirm: expect.stringMatching(/^[A-HJ-NP-Z]{4}$/) })
  expect(d.gate(browser)).toEqual(request)
  await d.reply('allow')
  const [file, args, options] = run.mock.calls[0]!
  expect(file).toBe(join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  expect(args).toEqual(['-NoLogo', '-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', expect.stringMatching(/windows-session\.ps1$/), 'confirm'])
  expect(options).toMatchObject({ windowsHide: true, timeout: 330_000 })
  const data = JSON.parse(d.input.mock.calls[0]![0])
  expect(data).toMatchObject({ letters: request?.confirm, timeout: 300_000, allow: '允许', deny: '不允许' })
  expect(data.text).toContain(browser.name)
  expect(data.text).toContain('新开会话')
  expect(d.gate(browser)).toBeUndefined()
  expect(JSON.parse(readFileSync(d.file, 'utf8'))[browser.mark]).toMatchObject({ allowed: true, opens: true })
  expect(run).toHaveBeenCalledOnce()
})

it('honours refusal without granting further actions', async () => {
  const d = desk()
  d.gate(browser)
  await d.reply('deny')
  expect(JSON.parse(d.input.mock.calls[0]![0]).text).not.toContain('新开会话')
  expect(d.gate(browser)).toEqual({ code: 'browser-refused' })
})

it('names whom the words may go to, and asks again when there is one more', async () => {
  const d = desk(false, ['codex'])
  d.gate(browser)
  await d.reply('allow')
  expect(JSON.parse(d.input.mock.calls[0]![0]).text).toContain('本机会话（codex）发送消息和答选择题')
  expect(d.gate(browser)).toBeUndefined()
  expect(browserGate(d.folder, d.log, false, ['codex', 'pi-web'])(browser)).toMatchObject({ code: 'browser-asks' })
  await d.reply('allow', null, 2)
  expect(JSON.parse(d.input.mock.calls[1]![0]).text).toContain('本机会话（codex、pi-web）发送消息和答选择题')
  const piOnly = desk(false, ['pi-web'])
  piOnly.gate(browser)
  await piOnly.reply('allow')
  expect(JSON.parse(piOnly.input.mock.calls[0]![0]).text).not.toContain('答选择题')
})

it('says so when words are to be typed into windows, and one that was let in before that is asked about anew', async () => {
  const all = ['claude-code', 'codex'], d = desk(false, all); d.gate(browser); await d.reply('allow'); expect(JSON.parse(d.input.mock.calls[0]![0]).text).not.toContain('窗口'); expect(d.gate(browser)).toBeUndefined()
  expect(d.gate(browser, true)).toMatchObject({ code: 'browser-asks' }); await d.reply('allow', null, 2)
  const { text } = JSON.parse(d.input.mock.calls[1]![0]); expect(text).toContain('本机会话（claude-code、codex）发送消息和答选择题'); expect(text).toContain('打进它的窗口，算你本人在那里说的')
  expect(d.gate(browser, true)).toBeUndefined(); expect(d.gate(browser)).toBeUndefined(); expect(JSON.parse(readFileSync(d.file, 'utf8'))[browser.mark]).toMatchObject({ allowed: true, destinations: [...all, 'window'] })
})

it.each([['closed or timed out', '', null], ['unexpected reply', 'allow?', null], ['failed', 'allow', new Error('private detail')]] as const)(
  'does not remember a decision when the dialog %s', async (_, out, error) => {
    const d = desk()
    d.gate(browser)
    await d.reply(out, error)
    expect(existsSync(d.file)).toBe(false)
    if (error) expect(d.log).toHaveBeenCalledWith(expect.stringMatching(/Windows confirmation unavailable$/))
    expect(d.gate(browser)).toMatchObject({ code: 'browser-asks' })
    await d.reply('', null, 2)
    expect(existsSync(d.file)).toBe(false)
  },
)

it('rejects names that could hide the warning or spoof the short code', () => {
  const { gate } = desk()
  for (const name of ['x'.repeat(81), 'a\nWXYZ', 'a\u202eXYZ', 'a\u2028XYZ']) {
    expect(gate({ ...browser, name })).toEqual({ code: 'browser' })
  }
})

it('reveals the form after hidden startup without activating it or defaulting to allow', () => {
  const script = readFileSync(new URL('../../cli/windows-session.ps1', import.meta.url), 'utf8')
  expect(script).toContain('$form.Add_Shown({ [A2ABrowserDialog]::Reveal($this.Handle) })')
  expect(script).toContain('ShowWindow(hwnd, SW_SHOWNOACTIVATE)')
  expect(script).toContain("$allow.Add_MouseClick({ if ($_.Button -eq 'Left')")
  expect(script).not.toContain('AcceptButton')
})
