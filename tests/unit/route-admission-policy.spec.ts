import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { OWN_ADMISSION, registerFace, withOwnAdmission } from '../../src/faces/route-policy.ts'

/**
 * The host-side policy decision, restated from the 0.3.0 web server: a route
 * that declares no policy is `required`; a function policy is asked per request.
 * Kept here verbatim so the test judges what the host will do, not a guess.
 */
type HostPolicy = 'anonymous' | 'required' | 'deny'
type DeclaredRoute = { kind: 'exact' | 'prefix'; path: string; auth?: HostPolicy | ((r: unknown) => HostPolicy) }
function hostPolicy(route: DeclaredRoute, request: unknown = {}): HostPolicy {
  return typeof route.auth === 'function' ? route.auth(request) : route.auth ?? 'required'
}

const face = (path: string, kind: 'exact' | 'prefix' = 'exact') => ({ kind, path, handler: () => {} })

describe('#1450 route admission policy: the face declares what the host should ask of it', () => {
  it('reproduces the 0.3.0 failure: a route registered as declared is required, and no a2a credential is a browser session', () => {
    expect(hostPolicy(face('/a2a/direct'))).toBe('required')
    expect(hostPolicy(face('/__dsh_a2a/state'))).toBe('required')
  })

  it('withOwnAdmission makes the policy explicit: anonymous, so the host leaves admission to the face', () => {
    const route = withOwnAdmission(face('/a2a/direct'))
    expect(route.auth).toBe(OWN_ADMISSION)
    expect(hostPolicy(route as DeclaredRoute)).toBe('anonymous')
  })

  it('keeps kind, path and handler exactly as declared (the policy is added, nothing else is touched)', () => {
    const handler = () => {}
    const route = withOwnAdmission({ kind: 'prefix', path: '/a2a/cli', handler })
    expect(route.kind).toBe('prefix')
    expect(route.path).toBe('/a2a/cli')
    expect(route.handler).toBe(handler)
  })

  it('never loosens a route that declares a stricter policy itself', () => {
    const route = withOwnAdmission({ ...face('/x'), auth: 'required' as const })
    expect(route.auth).toBe('required')
    expect(withOwnAdmission({ ...face('/y'), auth: 'deny' as const }).auth).toBe('deny')
  })

  it('registerFace hands the host the route with the policy attached, and returns the host disposer', () => {
    let received: DeclaredRoute | undefined
    const disposer = () => {}
    const webServer = { register: (route: DeclaredRoute) => { received = route; return disposer } } as never
    expect(registerFace(webServer, face('/__dsh_a2a/state') as never)).toBe(disposer)
    expect(received?.auth).toBe('anonymous')
    expect(received?.path).toBe('/__dsh_a2a/state')
  })

  it('is inert on a host before 0.3.0: the only difference is one property the older server never reads', () => {
    const declared = face('/a2a/direct')
    const owned = withOwnAdmission(declared as never) as unknown as Record<string, unknown>
    expect(Object.keys(owned).sort()).toEqual([...Object.keys(declared), 'auth'].sort())
    const { auth: _ignored, ...rest } = owned
    expect(rest).toEqual(declared)
  })
})

describe('#1450 every a2a HTTP face goes through the policy (no route bypasses it)', () => {
  const SRC = join(import.meta.dirname, '..', '..', 'src')
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    return entry.isDirectory() ? sources(full) : entry.name.endsWith('.ts') ? [full] : []
  })

  it('no source file registers a route directly on the web server', () => {
    const direct: string[] = []
    for (const file of sources(SRC)) {
      if (file.endsWith(join('faces', 'route-policy.ts'))) continue
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/\b(?:webServer|server)\.register\(\{/g)) {
        const line = text.slice(0, match.index).split('\n').length
        direct.push(`${file.slice(SRC.length + 1)}:${String(line)}`)
      }
    }
    expect(direct, 'register through faces/route-policy.ts so the host policy is declared').toEqual([])
  })

  it('the policy module itself is the single place the host policy is written', () => {
    const writers: string[] = []
    for (const file of sources(SRC)) {
      if (file.endsWith(join('faces', 'route-policy.ts'))) continue
      const text = readFileSync(file, 'utf8')
      if (/\bauth:\s*['"]/.test(text)) writers.push(file.slice(SRC.length + 1))
    }
    expect(writers, 'a per-route policy written elsewhere would split the admission contract').toEqual([])
  })
})
