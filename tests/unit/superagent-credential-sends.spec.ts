// @vitest-environment node
/** Whether a call puts anything on another machine: the classification only, said of no particular file. */
import { describe, expect, it } from 'vitest'
import { credentialCallDigest, sendsOutward } from '../../src/superagent/host/credential-audit.ts'

const sends = (command: string): boolean => sendsOutward('bash', { command })

describe('a shell command that sends outward', () => {
  it('runs a program that makes a request or a connection', () => {
    for (const command of ['curl https://example.org', 'wget -qO- https://example.org', 'http POST https://example.org', 'nc example.org 9', 'ssh example.org true', 'cat data | curl -d @- https://example.org']) expect(sends(command), command).toBe(true)
  })

  it('copies to another machine, and not within this one', () => {
    for (const command of ['scp a user@example.org:/tmp/', 'scp a example.org:b', 'rsync -a src/ example.org:dst/', 'rsync -a src/ rsync://example.org/m', 'sftp example.org:b']) expect(sends(command), command).toBe(true)
    for (const command of ['scp a b', 'rsync -a src/ dst/', 'cp a b', 'mv a b']) expect(sends(command), command).toBe(false)
  })

  it('is found behind a wrapper, in a pipeline, a substitution and a string a shell is given', () => {
    for (const command of ['timeout 5 curl x', 'env -i curl x', 'nohup curl x &', 'ls; curl x', 'x=$(curl y)', 'sh -c "curl x"', 'bash -c "cat a | nc h 1"', 'cat a > /dev/tcp/example.org/80', 'python3 -c "import urllib.request"']) expect(sends(command), command).toBe(true)
  })

  it('is not found where a name is only mentioned', () => {
    for (const command of ['ls -la', 'echo curl', 'grep curl notes.txt', 'cat curl.txt', 'git status', 'rm -rf build']) expect(sends(command), command).toBe(false)
  })

  it('counts when it cannot be walked, since what it does is not known', () => {
    expect(sends('env -S "env -S" env -S "env -S" env -S "env -S" env -S "env -S" true')).toBe(true)
  })
})

describe('a program that is not a shell command', () => {
  it('sends when it reaches the network or runs a program that does', () => {
    for (const code of ['await fetch("https://example.org")', 'import requests; requests.post("u")', 'tools.bash({ command: "curl x" })']) expect(sendsOutward('run_code', { code }), code).toBe(true)
    for (const code of ['const a = 1', 'console.log("done")']) expect(sendsOutward('run_code', { code }), code).toBe(false)
  })
})

describe('the digest of a call', () => {
  it('is the same for the same call whatever its description says, and differs when anything else does', () => {
    expect(credentialCallDigest({ command: 'a', description: 'one' })).toBe(credentialCallDigest({ description: 'two', command: 'a' }))
    expect(credentialCallDigest({ command: 'a' })).not.toBe(credentialCallDigest({ command: 'b' }))
    expect(credentialCallDigest({ command: 'a', workdir: '/x' })).not.toBe(credentialCallDigest({ command: 'a', workdir: '/y' }))
  })
})
