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

  it('keeps what runs after a comment, a condition or a block that only mentions the header', () => {
    for (const code of [
      '// Set the authorization header.\nexec("cat notes.txt")',
      '// the authorization header, in short:\nexec("cat notes.txt")',
      '/* authorization, */\nexec("cat notes.txt")',
      '# authorization:\nrun("cat notes.txt")',
      'if (h.authorization) {\n  exec("cat notes.txt")\n}',
      'if (h.authorization) { exec("cat notes.txt") }',
      'if not authorization:\n    run("cat notes.txt")',
      'const send = (authorization) => {\n  exec("cat notes.txt")\n}',
      'function f(authorization) {\n  exec("cat notes.txt")\n}',
      'const a = { authorization: token }\nexec("cat notes.txt")',
      'log(h.authorization);\nexec("cat notes.txt")',
      'try { check(h.authorization) } catch (e) { exec("cat notes.txt") }',
      'let authorization,\n  other\nexec("cat notes.txt")',
      '# authorization =\nrun("cat notes.txt")',
      'if (ok) { log(h.authorization) } exec("cat notes.txt")',
    ]) expect(redactedPreview({ code }), code).toContain('cat notes.txt')
  })

  it('keeps what follows a regular expression with brackets or quotes of its own', () => {
    for (const regex of [String.raw`/\(/`, '/[(]/', '/[[]/', String.raw`/\)/`, String.raw`/\(\(\[\{/`, '/["\']/', String.raw`/\//`, '/[/)]/', '/[/((]/']) {
      for (const code of [
        `const re = ${regex}\nif (h.authorization) log()\nexec("cat notes.txt")`,
        `log(h.authorization.match(${regex}))\nexec("cat notes.txt")`,
        `x.replace(${regex}, h.authorization)\nconst a = 1\nexec("cat notes.txt")`,
        `if (${regex}.test(h.authorization)) go()\nexec("cat notes.txt")`,
        `return ${regex}.test(authorization)\nexec("cat notes.txt")`,
        `const re = ${regex}; log(h.authorization); exec("cat notes.txt")`,
      ]) expect(redactedPreview({ code }, 400), code).toContain('cat notes.txt')
    }
  })

  it('a division is not read as a regular expression', () => {
    expect(redactedPreview({ code: 'const r = total / (count) ; const s = a[0] / 2\nif (x / y > 1) log(h.authorization)\nexec("cat notes.txt")' })).toContain('cat notes.txt')
    expect(redactedPreview({ code: 'const x = (a / 2) / 3\nif (h.authorization) go()\nexec("cat notes.txt")' })).toContain('cat notes.txt')
    for (const divided of ['n++ / 2', 'n-- / 2', 'n! / 2']) {
      expect(redactedPreview({ code: `f(${divided}, ''); // authorization: see /docs\nexec("cat notes.txt")` }), divided).toContain('cat notes.txt')
      expect(redactedPreview({ code: `f(${divided}); // authorization (\nexec("cat notes.txt")` }), divided).toContain('cat notes.txt')
    }
  })

  it('a semicolon at the end of a line ends the statement whatever was left open', () => {
    expect(redactedPreview({ code: 'log(h.authorization, (;\nexec("cat notes.txt");' })).toContain('cat notes.txt')
    expect(redactedPreview({ code: 'broken( ( [ ;\nlog(h.authorization)\nexec("cat notes.txt")' })).toContain('cat notes.txt')
    // Even when the next line begins with an operator.
    expect(redactedPreview({ code: 'log(h.authorization, (;\n.then("cat notes.txt")' })).toContain('cat notes.txt')
  })

  it('a semicolon at the end of a line ends a statement inside a type too', () => {
    expect(redactedPreview({ code: 'type H = {\n  authorization: string;\n  next: "cat notes.txt";\n}' })).toContain('cat notes.txt')
  })

  it('a header named inside a regular expression, not at its start, still begins the statement', () => {
    for (const code of [
      'const v = /^authorization/.test(s) ? "tok-SECRET-1234" : ""',
      'const v = /(?:x-api-key|cookie)/i.exec(s) ?? "tok-SECRET-1234"',
      'const v = /.*authorization$/.test(s) || "tok-SECRET-1234"',
    ]) expect(redactedPreview({ code }, 400), code).not.toContain('tok-SECRET-1234')
    // The scan stops at the end of the literal: a header named after it, in a later statement, does not reach back to it.
    expect(redactedPreview({ code: 'const v = /^plain$/.test(s) ? "tok-VISIBLE-1234" : ""; log(h.authorization)' }, 400)).toContain('tok-VISIBLE-1234')
    expect(redactedPreview({ code: `const v = /^plain$/.test(s) ? "tok-VISIBLE-1234" : ""; ${' '.repeat(80)}log(h.authorization)` }, 400)).toContain('tok-VISIBLE-1234')
    // A regular expression that names none starts nothing.
    expect(redactedPreview({ code: 'const v = /^plain$/.test(s) ? "tok-VISIBLE-1234" : ""' }, 400)).toContain('tok-VISIBLE-1234')
  })

  it('what a statement carries past twenty lines is read as it is, as before any masking existed', () => {
    const code = `log(h.authorization, (\n${Array.from({ length: 24 }, (_, n) => `  "word${String(n + 1).padStart(2, '0')}",`).join('\n')}\n))`
    const shown = redactedPreview({ code }, 4000)
    // The twentieth line break still carries the statement; the twenty-first does not.
    expect(shown).not.toContain('word20')
    expect(shown).toContain('word21')
    expect(shown).toContain('word24')
  })

  it('no statement runs on past twenty lines', () => {
    const code = `log(h.authorization, (\n${'next(\n'.repeat(22)}exec("cat notes.txt")`
    expect(redactedPreview({ code }, 800)).toContain('cat notes.txt')
  })

  it('keeps the quoted words of free text that mentions the header', () => {
    expect(redactedPreview('The authorization header was missing, so "cat notes.txt" ran next.')).toContain('cat notes.txt')
  })

  it('leaves a call that names no header as it was', () => {
    expect(redactedPreview({ code: 'const a = pick("left") ?? "right"' })).toContain('pick("left") ?? "right"')
  })
})
