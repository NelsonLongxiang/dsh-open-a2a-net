/**
 * Which machine this is: the number of its board, hashed, and the name its owner knows it by. The sessions of one machine are
 * seen as such by it, whichever harness they run in and whichever host lists them.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'

export type MachineSystem = 'windows' | 'mac' | 'linux' | 'wsl'

export interface Machine {
  /** The first 12 hex digits of the SHA-256 of the board's number in capitals. */
  readonly id: string
  readonly name: string
}

/** Which operating system this process runs on; WSL is distinguished from native Linux via `/proc/version`. */
export async function detectSystem(
  platform: NodeJS.Platform = process.platform,
  readProcVersion: () => Promise<string> = () => readFile('/proc/version', 'utf8'),
): Promise<MachineSystem> {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'mac'
  if (platform === 'linux') {
    const version = await readProcVersion().catch(() => '')
    if (/microsoft/i.test(version)) return 'wsl'
  }
  return 'linux'
}

const run = (command: string, args: readonly string[]): Promise<string> => new Promise((done, fail) => {
  execFile(command, args, { timeout: 20_000, windowsHide: true }, (error, out) => { if (error === null) done(out.trim()); else fail(error) })
})
const windows = (): Promise<string> => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_ComputerSystemProduct).UUID'])

/** Where each system tells the number of its board. Linux tells it to root alone: there the number of the installation stands in, and WSL has the board of its Windows. */
async function board(system: NodeJS.Platform): Promise<string> {
  if (system === 'win32') return windows()
  if (system === 'darwin') return /"IOPlatformUUID" = "([^"]+)"/.exec(await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']))?.[1] ?? ''
  const file = (path: string): Promise<string> => readFile(path, 'utf8').then(text => text.trim())
  if (/microsoft/i.test(await file('/proc/version').catch(() => ''))) { const number = await windows().catch(() => ''); if (number !== '') return number }
  return file('/sys/class/dmi/id/product_uuid').catch(() => file('/etc/machine-id'))
}

/**
 * The number of a home folder on it, for a host that is told of the sessions kept there: one machine may have several. The
 * Windows of a machine and each Linux inside it have their own, perhaps with the same path.
 */
export async function homeNumber(path: string): Promise<string> {
  const installation = await readFile('/etc/machine-id', 'utf8').catch(() => '')
  return createHash('sha256').update(`${installation.trim()}\n${path}`).digest('hex').slice(0, 12)
}

/** @returns the machine, or undefined where no number can be read. */
export async function thisMachine(): Promise<Machine | undefined> {
  const number = (await board(process.platform).catch(() => '')).toUpperCase()
  if (number === '') return undefined
  const name = process.platform === 'darwin' ? await run('/usr/sbin/scutil', ['--get', 'ComputerName']).catch(() => '') : ''
  return { id: createHash('sha256').update(number).digest('hex').slice(0, 12), name: name === '' ? hostname() : name }
}
