// Linux, after pnpm build: pnpm verify -- node scripts/verify-terminal-peers.mjs <built DSH packages directory>
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readlinkSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const [, self, packages, mode = '--named', outer] = process.argv
assert(mode === '--named' || mode === '--idle')
const timeout = mode === '--idle' ? 845_000 : 180_000
assert(process.platform === 'linux' && packages, 'Pass a built DSH packages directory on Linux')
const net = (pid = 'self') => readlinkSync('/proc/' + pid + '/ns/net')
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' })
const clean = { PATH: '/usr/sbin:/usr/bin:/bin', LANG: 'C.UTF-8' }
if (!outer) {
  const child = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--mount', '--pid', '--fork', '--kill-child', '--mount-proc',
    process.execPath, self, realpathSync(packages), mode, net()], { env: clean, stdio: 'inherit', timeout: timeout + 20_000 })
  if (child.error) throw child.error
  assert.equal(child.status, 0, 'Isolated terminal pair failed')
} else {
  // Refuse to reconfigure any pre-existing namespace. The supervisor is PID 1, so exiting reaps both test systems.
  assert.equal(process.pid, 1)
  assert.notEqual(net(), outer)
  assert.deepEqual(JSON.parse(run('ip', '-j', 'link')).map(i => i.ifname), ['lo'])
  const keeper = spawn('unshare', ['--net', '--', '/bin/cat'], { stdio: ['pipe', 'ignore', 'inherit'] })
  const other = ['-t', String(keeper.pid), '-n', '--']
  for (let i = 0; i < 100 && net(keeper.pid) === net(); i++) await wait(20)
  assert.notEqual(net(keeper.pid), net())
  const beta = (...args) => run('nsenter', ...other, 'ip', ...args)
  assert.deepEqual(JSON.parse(beta('-j', 'link')).map(i => i.ifname), ['lo'])
  run('ip', 'link', 'add', 'station-a', 'type', 'veth', 'peer', 'name', 'station-b')
  run('ip', 'link', 'set', 'station-b', 'netns', String(keeper.pid))
  for (const [ip, device, ip4] of [[(...args) => run('ip', ...args), 'station-a', '198.18.17.1'], [beta, 'station-b', '198.18.17.2']]) {
    ip('link', 'set', 'lo', 'up')
    ip('addr', 'add', ip4 + '/30', 'dev', device)
    ip('link', 'set', device, 'up')
    assert.deepEqual(JSON.parse(ip('-j', 'route')).map(r => r.dst), ['198.18.17.0/30'])
  }
  console.log('Two private networks. Only route 198.18.17.0/30, no external gateway.')
  const watchdog = setTimeout(() => { console.error('Guest timeout'); process.exit(1) }, timeout)
  try {
    const a = guest('alpha'), b = guest('beta', other)
    const [alice, bob] = await Promise.all([a.receive(), b.receive()])
    assert.notEqual(alice.node, bob.node)
    assert.notEqual(alice.key, bob.key)
    await Promise.all([a.step('boot', bob), b.step('boot', alice)])
    console.log('Two independent DSH + A2A hosts, different node keys, CLI keys and private filesystems.')
    const address = await a.step('start')
    await b.step('take', address)
    await a.step('lose-receipt')
    await b.step('recover')
    await a.step('check-receipt')
    await b.step('watch')
    beta('link', 'set', 'station-b', 'down')
    const cut = performance.now()
    console.log('Beta interface down. Alpha continues working.')
    await wait(8000) // Allow the previous idle HTTP connection to close before the pre-connect test.
    await b.step('offline')
    await a.step('progress')
    await wait(Math.max(0, 60_100 - (performance.now() - cut)))
    await a.step('progress')
    beta('link', 'set', 'station-b', 'up')
    const elapsed = performance.now() - cut
    assert(elapsed >= 60_000)
    console.log('Beta interface restored after ' + (elapsed / 1000).toFixed(2) + ' seconds.')
    await b.step('resume')
    await a.step('verify')
    await b.step('stop')
    await a.step('remove')
    await b.step('removed')
    await Promise.all([a.finish(), b.finish()])
    console.log('Both owners completed exactly two explicit turns. No injected events, inbox messages or model input.')
  } finally {
    keeper.stdin.end()
    clearTimeout(watchdog)
  }
}

function guest(name, ns = []) {
  const app = dirname(dirname(fileURLToPath(import.meta.url)))
  const bind = (src, dest, names) => names.flatMap(n => ['--ro-bind', join(src, n), join(dest, n)])
  const [exe, ...args] = [
    ...(ns.length ? ['nsenter', ...ns] : []), 'bwrap', '--die-with-parent', '--unshare-user', '--unshare-pid',
    '--unshare-uts', '--unshare-ipc', '--hostname', name, '--uid', '1000', '--gid', '1000',
    '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--dir', '/home/fixture', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache', '--ro-bind', process.execPath, '/runtime/node',
    ...bind(app, '/app', ['lib', 'node_modules', 'cli', 'scripts', 'package.json']),
    ...bind(dirname(packages), '/dsh', ['packages', 'node_modules', 'vendor']),
    '--chdir', '/app', '--clearenv', '--setenv', 'PATH', '/runtime:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'HOME', '/home/fixture', '--setenv', 'DSH_HOME', '/tmp/fixture', '--setenv', 'TMPDIR', '/tmp',
    '--', '/runtime/node', 'scripts/terminal-peer-fixture.mjs', name, mode,
  ]
  const child = spawn(exe, args, { env: clean, stdio: ['pipe', 'pipe', 'inherit'] })
  const done = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const receive = async () => {
    for (;;) {
      const { done, value } = await lines.next()
      assert(!done, name + ' exited before completing a step')
      if (value.startsWith('@@')) return JSON.parse(value.slice(2))
      if (value.startsWith('PASS ')) console.log(name + ' ' + value)
    }
  }
  // Control messages only carry the synthetic public cards, address, monotonic time and fixed phase names.
  const step = async (phase, data) => {
    child.stdin.write(JSON.stringify({ phase, data }) + '\n')
    const message = await receive()
    assert.equal(message.phase, phase)
    return message.result
  }
  return { receive, step, finish: async () => { child.stdin.end(); assert.equal((await done)[0], 0) } }
}
