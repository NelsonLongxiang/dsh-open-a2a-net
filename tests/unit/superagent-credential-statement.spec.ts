// @vitest-environment node
/** What a preview of a call with a header keeps readable. */
import { describe, expect, it } from 'vitest'
import { redactedPreview } from '../../src/superagent/host/credential-audit.ts'

describe('a preview of a call that names a header', () => {
  it('keeps what the call reaches: an address or a path, quoted or not', () => {
    const preview = redactedPreview({ command: 'curl -H "Authorization: Bearer $KEY" "https://example.test/a" -o "./out.json" --cacert "/etc/ssl/ca.crt"' })
    for (const kept of ['https://example.test/a', './out.json', '/etc/ssl/ca.crt']) expect(preview).toContain(kept)
  })

  it('keeps the quoted words of a command: an address with a variable, a filter, a body, a branch', () => {
    for (const [command, kept] of [
      ['curl -H "Authorization: Bearer $KEY" "$BASE/api/items?limit=5" | jq ".items[0]"', ['$BASE/api/items?limit=5', '.items[0]']],
      ['curl -H "x-api-key: $KEY" -d \'{"name":"demo"}\' https://example.test/v1', ['{"name":"demo"}']],
      ['grep -rn "authorization" src/ --include="*.ts"', ['*.ts']],
      ['git commit -m "authorization header" && git push origin "feature/x"', ['feature/x']],
    ] as const) for (const part of kept) expect(redactedPreview({ command }), command).toContain(part)
  })

  it('keeps an address or a path a program names after the header', () => {
    const preview = redactedPreview({ code: 'send(headers.authorization || fallback, "https://example.test/a", { ca: "/etc/ssl/ca.crt", out: "./out.json" })' })
    for (const kept of ['https://example.test/a', '/etc/ssl/ca.crt', './out.json']) expect(preview).toContain(kept)
  })

  it('keeps the next statement', () => {
    expect(redactedPreview({ code: 'h.set("Authorization", token); read("notes.txt")' })).toContain('read("notes.txt")')
    expect(redactedPreview({ code: 'log(req.headers.authorization)\nread("notes.txt")' })).toContain('read("notes.txt")')
  })

  it('leaves a call that names no header as it was', () => {
    expect(redactedPreview({ code: 'const a = pick("left") ?? "right"' })).toContain('pick("left") ?? "right"')
  })
})
