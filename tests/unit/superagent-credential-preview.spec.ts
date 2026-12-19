// @vitest-environment node
/** What a preview of a call keeps readable, and which long calls share a card. */
import { describe, expect, it } from 'vitest'
import { ANALYSIS_CAP, credentialVerdict, overCapPreview, redactedPreview } from '../../src/superagent/host/credential-audit.ts'

const TOKEN = 'sk-test-000000000000000000000000'

describe('a preview of an audited call', () => {
  it('blanks a header value and keeps the command around it readable', () => {
    const preview = redactedPreview({ command: `curl -H "Authorization: Bearer ${TOKEN}" https://example.test/a` })
    expect(preview).not.toContain(TOKEN)
    expect(preview).toContain('curl -H "Authorization: <redacted>" https://example.test/a')
  })

  it('keeps the code after a header readable', () => {
    expect(redactedPreview({ code: 'h.set("Authorization", token); read("notes.txt")' })).toContain('read("notes.txt")')
  })

  it('shows the end of a long call', () => {
    expect(overCapPreview('bash', { command: `echo ${'x '.repeat(ANALYSIS_CAP)}; cat notes.txt` })).toContain('; cat notes.txt')
  })

  it('the same long call in the same directory shares its card', () => {
    const of = () => credentialVerdict('bash', { command: `echo ${'x'.repeat(ANALYSIS_CAP)}`, workdir: '/work' }).paths?.['credential-file']
    expect(of()).toEqual(of())
  })
})
