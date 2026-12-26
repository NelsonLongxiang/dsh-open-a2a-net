// @vitest-environment jsdom
/**
 * gh#40: a REMOTE face serves the nexus shell keyless by design (the M3 fix
 * keeps the credential out of network-reachable page bodies). The panel
 * still has to be usable there: one typed key (verified against the
 * control plane, stored in sessionStorage — browser-local) unlocks the
 * session; the header stamp reads storage when the host injected nothing.
 */
import { describe, expect, it, onTestFinished, vi, beforeEach } from 'vitest'
import { backToWorkbench } from '../../src/client/back-to-workbench.ts'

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

  describe('an address that leads to what waits for the owner', () => {
    const ROW = { id: 'pair-1', code: 'ABCD-2345', name: 'laptop', days: 7, expiresAt: '2099-12-30T00:00:00Z', state: 'waiting' }
    const BACK = '/__dsh_a2a_nexus/?pairing=pair-1&back=1'
    /** The page at this address, beside a host without a team; `delegates` is what that says of the pairings and of who asks. */
    async function open(at: string, delegates: () => Response) {
      vi.resetModules()
      window.__DSH_A2A_KEY__ = undefined
      vi.stubGlobal('fetch', vi.fn(async (path: string) => path.endsWith('/owner-delegates') ? delegates() : path.endsWith('/state') ? new Response('{"sessions":[]}') : new Response('{}', { status: path.endsWith('/owner-settings') ? delegates().status : 404 })))
      document.body.innerHTML = '<div id="app"></div>'
      const assign = vi.fn(), was = window.location, address = new URL(at, 'http://127.0.0.1:3080'), replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {}), reload = vi.fn()
      replace.mockClear()
      Object.defineProperty(window, 'location', { value: { ...was, pathname: address.pathname, search: address.search, hash: address.hash, href: address.href, assign, reload }, writable: true, configurable: true })
      onTestFinished(() => { Object.defineProperty(window, 'location', { value: was, writable: true, configurable: true }); replace.mockRestore() })
      await import('../src/main.ts')
      const led = (): string => document.querySelector('.is-led-to')?.textContent ?? ''
      const addresses = () => replace.mock.calls.map(([, , to]) => to)
      return { assign, led, cleaned: addresses(), addresses, reload, gate: () => document.querySelector('.nexus-keygate') }
    }
    const says = (owner: boolean) => () => new Response(JSON.stringify({ delegates: [], pairings: [ROW], owner }))
    const refuses = (status: number) => () => new Response('{}', { status })

    it('has a browser that is not signed in do that first, and brings it back to the row, once', async () => {
      for (const answers of [says(false), refuses(401), refuses(403)]) {
        const there = await open('/__dsh_a2a_nexus/?keep=1&pairing=pair-1', answers)
        await vi.waitFor(() => expect(there.assign.mock.calls).toEqual([['/']]))
        expect([there.cleaned, there.gate()]).toEqual([['/__dsh_a2a_nexus/?keep=1'], null])
        const go = vi.fn()
        backToWorkbench(go); backToWorkbench(go)
        expect(go.mock.calls).toEqual([[BACK]])
      }
      const { assign, led, cleaned } = await open(BACK, says(false))
      await vi.waitFor(() => expect(led()).toContain('ABCD-2345'))
      expect([assign.mock.calls, cleaned]).toEqual([[], ['/__dsh_a2a_nexus/']])
      const press = [...document.querySelectorAll('button')].find(button => button.textContent === '去登录')!
      press.click()
      expect([assign.mock.calls, JSON.parse(window.sessionStorage.getItem('dsh_a2a_back')!)]).toEqual([[['/']], { id: 'pair-1', until: expect.any(Number) }])
    }, 15_000)

    it('still leads to the row after the key page', async () => {
      const { gate, addresses, reload } = await open(BACK, refuses(401))
      await vi.waitFor(() => expect(gate()).not.toBeNull())
      expect(addresses()).toEqual(['/__dsh_a2a_nexus/'])
      vi.mocked(fetch).mockImplementation(async () => new Response('{}'))
      gate()!.querySelector('input')!.value = 'a-key'; gate()!.querySelector<HTMLButtonElement>('.nexus-keygate-submit')!.click()
      await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
      expect(addresses().slice(1)).toEqual([`http://127.0.0.1:3080${BACK}`])
    }, 15_000)

    it('opens at the row for the owner, and for a host that says nothing of who asks', async () => {
      for (const answers of [says(true), () => new Response(JSON.stringify({ delegates: [], pairings: [ROW] }))]) {
        const { assign, led } = await open('/__dsh_a2a_nexus/?pairing=pair-1', answers)
        await vi.waitFor(() => expect(led()).toContain('ABCD-2345'))
        expect(assign).not.toHaveBeenCalled()
      }
    }, 15_000)

    it('stays where the host cannot say who asks, where the browser keeps nothing, and where a login did not help', async () => {
      const blocked = () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
      for (const [at, answers, set] of [['?pairing=pair-1', refuses(503)], ['?pairing=pair-1', says(false), blocked], ['?pairing=pair-1&back=1', refuses(401)]] as const) {
        const spy = set?.(), { assign, gate } = await open(`/__dsh_a2a_nexus/${at}`, answers)
        const asked = () => vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith('/owner-settings')).length
        await vi.waitFor(() => expect(asked()).toBeGreaterThan(0))
        await vi.waitFor(() => expect(gate() !== null).toBe(at.endsWith('back=1')))
        expect(assign).not.toHaveBeenCalled()
        spy?.mockRestore()
      }
    }, 15_000)
  })
})
