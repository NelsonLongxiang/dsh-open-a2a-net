import { mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { LOG_FILE_MAX_BYTES, logFile } from '../../src/log-file.ts'
import { mkdtempSync } from '../temp-dirs.ts'

describe('what the plugin logs, in a file', () => {
  const lines = (path: string): string[] => readFileSync(path, 'utf8').split('\n').slice(0, -1).map(line => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, 'at '))

  it('has its errors, warnings and notes, one line each, for this user only; nothing of the other loggers', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'a2a-log-')), 'a2a', 'plugin.log')
    const ctx = new Context(), logger = ctx.logger('a2a')
    ctx.logger.exporter(logFile(path, 'a2a'))
    logger.warn('a2a: could not read %s', 'joined.json', { code: 'EACCES' })
    logger.info('a2a: one\n2026-01-01T00:00:00.000Z error two\u001b[31m')
    logger.debug('a2a: too much')
    logger.error(new Error('no'))
    ctx.logger('mcp-client').error('https://example.org/?key=secret')
    const [first, second, third, ...rest] = lines(path)
    expect(first).toMatch(/^at warn a2a: could not read joined\.json .*EACCES/)
    expect(second).toBe('at info a2a: one 2026-01-01T00:00:00.000Z error two [31m')
    expect(third).toMatch(/^at error Error: no\s+at /)
    expect(rest).toEqual([])
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('sets a full file aside, in place of the one before', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'a2a-log-')), 'plugin.log')
    const ctx = new Context()
    ctx.logger.exporter(logFile(path, 'a2a'))
    writeFileSync(path + '.1', 'long ago')
    writeFileSync(path, 'before\n')
    truncateSync(path, LOG_FILE_MAX_BYTES - 1)
    ctx.logger('a2a').warn('fills it')
    expect(statSync(path).size).toBeGreaterThan(LOG_FILE_MAX_BYTES)
    ctx.logger('a2a').warn('starts the next')
    expect(lines(path)).toEqual(['at warn starts the next'])
    expect(readFileSync(path + '.1', 'utf8')).toMatch(/^before\n.*fills it\n$/s)
  })

  it('never stops whoever logs', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'a2a-log-')), 'plugin.log')
    mkdirSync(path)
    const ctx = new Context()
    ctx.logger.exporter(logFile(path, 'a2a'))
    expect(() => { ctx.logger('a2a').warn('nowhere to go') }).not.toThrow()
  })
})
