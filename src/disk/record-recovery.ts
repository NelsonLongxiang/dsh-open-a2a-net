/** Repair the one interrupted step of createRecord, under the host's exclusive startup admission. */
import type { BigIntStats } from 'node:fs'
import { lstat, open, opendir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DiskError, isCommit } from './address.ts'
import { record } from './catalog.ts'

// The final names below are assigned by the host. Never descend into seed, root (the Store,
// traces and volumes), arbitrary user folders or a link. Uninstalled partial files stay put.
const destinations = [
  /^(?:main\/)?versions\/[a-f0-9]{64}\/[1-9]\d*\.json$/,
  /^(?:main\/)?(?:conflicts|pending)\/[a-f0-9]{32}\.json$/,
  /^main\/(?:proposals|rejected|approvals)\/[a-f0-9]{64}\.json$/,
  /^main\/holders\/[1-9]\d*\.json$/,
  /^(?:cleanup|open)\/[a-f0-9]{32}\.json$/,
  /^open\/[a-f0-9]{32}\.copy(?:\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})?$/,
  /^checkouts\/[a-f0-9]{32}\.json(?:\.closed)?$/,
  /^handoffs\/h-[a-f0-9]{32}\.json(?:\.attempt)?$/,
  /^stop-receipts\/[a-f0-9]{64}\.json$/,
  /^requests\/[a-f0-9]{64}\.(?:json|attempt|intent|closed)$/,
]
const ledger = /^(?:main|(?:main\/)?(?:conflicts|pending|versions(?:\/[a-f0-9]{64})?)|main\/(?:proposals|rejected|approvals|holders)|cleanup|open|checkouts|handoffs|stop-receipts|requests)$/

function same(a: BigIntStats, b: BigIntStats) {
  return !b.isSymbolicLink() && a.dev === b.dev && a.ino !== 0n && a.ino === b.ino
}

type Parent = { path: string; stat: BigIntStats }
const inspect = (path: string) => lstat(path, { bigint: true })

async function repair(parents: Parent[], part: string, file: string, admit: () => void) {
  const entry = await inspect(part)
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 2n) return
  const original = await inspect(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!original?.isFile() || original.nlink !== 2n || !same(entry, original)) return
  // Hold the installed record open throughout. A second unrelated link, a replaced
  // parent, or a different volume cannot qualify as our disposable second name.
  const pin = await open(file, 'r')
  try {
    const held = await pin.stat({ bigint: true })
    if (!held.isFile() || held.nlink !== 2n || !same(entry, held)) return
    for (const dir of parents) if (!same(dir.stat, await inspect(dir.path))) throw new DiskError('unavailable')
    for (const path of [file, part]) {
      const now = await inspect(path)
      if (now.nlink !== 2n || !same(held, now)) throw new DiskError('unavailable')
    }
    admit()
    await unlink(part)
  } finally { await pin.close() }
  const installed = await inspect(file)
  if (installed.nlink !== 1n || !same(entry, installed)) throw new DiskError('unavailable')
}

/** Never called by a web GET, a capacity check or a receipt lookup. */
export async function recoverRecordParts(root: string, team: string, admit: () => void, cache?: string) {
  async function visit(path: string, key: string, ancestors: Parent[]) {
    const stat = await inspect(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DiskError('unavailable')
    if (!key) {
      const marker = await record(join(root, 'team.json'), 65536)
      if (marker.team !== team || marker.cache !== cache || marker.format !== 1 || marker.seed?.branch !== 'seed' || !isCommit(marker.seed.commit)) {
        throw new DiskError('unavailable')
      }
    }
    const parents = [...ancestors, { path, stat }]
    for await (const item of await opendir(path)) {
      const name = key ? key + '/' + item.name : item.name
      if (item.isDirectory() && !item.isSymbolicLink() && ledger.test(name)) {
        await visit(join(path, item.name), name, parents)
      } else if (item.isFile()) {
        const final = /^(.+)\.[a-f0-9]{32}\.part$/.exec(item.name)?.[1]
        if (final && destinations.some(rule => rule.test(key + '/' + final))) {
          await repair(parents, join(path, item.name), join(path, final), admit)
        }
      }
    }
  }
  admit()
  await visit(root, '', [])
}
