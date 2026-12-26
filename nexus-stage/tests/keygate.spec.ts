// @vitest-environment jsdom
/**
 * gh#40: a REMOTE face serves the nexus shell keyless by design (the M3 fix
 * keeps the credential out of network-reachable page bodies). The panel
 * still has to be usable there: one typed key (verified against the
 * control plane, stored in sessionStorage — browser-local) unlocks the
 * session; the header stamp reads storage when the host injected nothing.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'

describe('gh#40 key entry', () => {
  beforeEach(() => {
    vi.resetModules()
    window.sessionStorage.clear()
  })

  it('a keyless shell with a 401 control plane mounts the gate; a correct key reloads with the header stamp', async () => {
    window.__DSH_A2A_KEY__ = undefined
    const probe = vi.fn(async () => new Response('{"error":"api key required"}', { status: 401 }))
    const verify = vi.fn(async (_path: string, init?: RequestInit) => {
      const key = (init?.headers as Record<string, string> | undefined)?.['X-API-Key']
      return key === 'test-3081-key' ? new Response('{"ok":true}', { status: 200 }) : new Response('{"error":"api key required"}', { status: 401 })
    })
    const calls: Array<string | undefined> = []
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const key = (init?.headers as Record<string, string> | undefined)?.['X-API-Key']
      calls.push(key)
      return path.includes('owner-settings') && init !== undefined ? verify(path, init) : probe()
    }))
    document.body.innerHTML = '<div id="app"></div>'
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { value: { ...window.location, reload }, writable: true })
    await import('../src/main.ts')
    await vi.waitFor(() => expect(document.querySelector('.nexus-keygate')).not.toBeNull())
    const input = document.querySelector<HTMLInputElement>('.nexus-keygate input')!
    expect(document.getElementById('app')!.inert).toBe(true) // no Tab reaches what lies behind
    const submit = [...document.querySelectorAll<HTMLButtonElement>('.nexus-keygate button')].find(b => b.textContent === '进入面板')!
    input.value = 'wrong'
    submit.click()
    await vi.waitFor(() => expect(document.querySelector('.nexus-keygate')?.textContent).toContain('密钥不对'))
    const asked = calls.length
    const held = [input, submit].map(at => !at.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })))
    expect([held, calls.length]).toEqual([[true, true], asked]) // Enter is still down: the wrong key is not tried again, from the field or by the button
    input.value = 'test-3081-key'
    submit.click()
    await vi.waitFor(() => {
      expect(window.sessionStorage.getItem('dsh_a2a_key')).toBe('test-3081-key')
      expect(reload).toHaveBeenCalled()
    })
    // The reload path: on the next load, storage stamps the header.
    expect(calls).toContain('test-3081-key')
  }, 15_000)

  it('says why the panel does not open, tries one key at a time, and keeps no key the host did not take', async () => {
    window.__DSH_A2A_KEY__ = undefined
    let asked = 0, answer: () => Promise<Response> = async () => new Response('{}', { status: 503 })
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const key = (init?.headers as Record<string, string> | undefined)?.['X-API-Key']
      if (key === undefined || !path.includes('owner-settings')) return new Response('{"error":"api key required"}', { status: 401 })
      asked++; return answer()
    }))
    document.body.innerHTML = '<div id="app"></div>'
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { value: { ...window.location, reload }, writable: true })
    await import('../src/main.ts')
    await vi.waitFor(() => expect(document.querySelector('.nexus-keygate')).not.toBeNull())
    const input = document.querySelector<HTMLInputElement>('.nexus-keygate input')!, submit = document.querySelector<HTMLButtonElement>('.nexus-keygate-submit')!
    const says = () => document.querySelector('.nexus-keygate-err')!.textContent
    submit.focus(); submit.click()
    expect([says(), asked, document.activeElement]).toEqual(['先输入控制密钥', 0, input])
    input.value = 'a-key'
    submit.click()
    expect([says(), submit.textContent]).toEqual(['', '正在核对…'])
    submit.click()
    await vi.waitFor(() => expect(says()).toBe('宿主没能核对（HTTP 503），稍后再试'))
    expect(asked).toBe(1)
    answer = async () => { throw new TypeError('Failed to fetch') }
    await vi.waitFor(() => { expect(submit.textContent).toBe('进入面板') }); submit.click()
    await vi.waitFor(() => expect(says()).toBe('连不上宿主，稍后再试'))
    expect([asked, window.sessionStorage.getItem('dsh_a2a_key'), reload.mock.calls.length]).toEqual([2, null, 0])
    answer = async () => new Response('{"ok":true}', { status: 200 })
    await vi.waitFor(() => { expect(submit.textContent).toBe('进入面板') }); submit.click()
    await vi.waitFor(() => expect([window.sessionStorage.getItem('dsh_a2a_key'), reload.mock.calls.length]).toEqual(['a-key', 1]))
  }, 15_000)

  it('what is wrong is said, taken back when it is over, and said anew when the same comes again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      window.__DSH_A2A_KEY__ = 'k'
      let status = 503
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })))
      document.body.innerHTML = '<div id="app"></div>'
      await import('../src/main.ts')
      const says = (): string => document.querySelector('.nexus-fault')!.textContent!
      await vi.waitFor(() => expect(says()).toContain('503'))
      const told = says()
      for (const [now, words] of [[200, ''], [503, told]] as const) {
        status = now
        await vi.advanceTimersByTimeAsync(3_000)
        await vi.waitFor(() => expect(says()).toBe(words))
      }
    } finally { vi.useRealTimers(); window.__DSH_A2A_KEY__ = undefined }
  }, 15_000)
})
