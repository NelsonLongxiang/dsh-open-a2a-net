// Read-only local evidence. Never attach a drive or dispatch a disk action.
import { resolve } from 'node:path'
import { inspectCleanup } from '../lib/disk/cleanup.js'

if (process.argv.length !== 3 || !process.argv[2]) {
  console.error('Usage: node scripts/inspect-disk-cleanup.mjs <directory>')
  process.exitCode = 2
} else {
  try {
    process.stdout.write(JSON.stringify(await inspectCleanup(resolve(process.argv[2]))) + '\n')
  } catch {
    console.error('Cannot verify cleanup records')
    process.exitCode = 1
  }
}
