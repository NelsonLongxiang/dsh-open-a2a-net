/**
 * #838 Slice 1 (optional step): `a2a-net doctor [--peer <url>] [--json]` — the read-only network doctor on the command line.
 *
 * It asks this host's own `GET /__dsh_a2a/net-doctor` (src/faces/net-doctor.ts) with the credential `a2a-net status` already
 * uses, and prints what the face answers. It adds no route, no credential and no way to change anything: the face stays
 * control-gated, the command only reads. With `--peer` the host runs its own signed link check against that configured peer
 * (the face refuses a URL that is not one of its peers); a refusal from the peer is printed as the face reports it, and never
 * explained beyond that, because the peer does not explain it either.
 *
 * What it prints is the face's own words. A suggestion is a read-only fragment for the team builder's blueprint, never run from
 * here. A peer's rejected-request rows are the caller's unverified declaration and are labelled so; they never become a fix.
 */

const MAX_VALUE = 240
/** A finding is this host's own sentence and ends with the advice: only a value of absurd length in it gets it cut. */
const MAX_FINDING = 1_000
/** A URL's user name and password never reach the terminal, whatever the host put in a value. The userinfo runs to the LAST `@` of the authority (a password may hold `@`: a URL parser splits there), so the class does not exclude `@`. */
const hideUserinfo = text => text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"']*@/gi, '$1***@')
const clip = (text, max = MAX_VALUE) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
/** One value on one line: JSON, user info hidden, cut. A value that cannot be shown says so. */
export function show(value) {
  let text
  try { text = JSON.stringify(value) } catch { return '(unprintable)' }
  return clip(hideUserinfo(text === undefined ? 'undefined' : text))
}
const line = (...parts) => parts.filter(part => part !== '').join('  ')
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const list = value => (Array.isArray(value) ? value : [])
const safeText = value => {
  try { return clip(hideUserinfo(String(value).replace(/[\r\n]+/g, ' '))) } catch { return '(unprintable)' }
}
const INVALID_ORIGIN = '(invalid origin)'
/**
 * Project a credential-free http(s) URL strictly to its origin, matching #1385 `originOnly`.
 * Any missing/empty/non-http(s)/unparseable/credential-bearing value renders a fixed placeholder
 * so path, query, fragment, or userinfo never reaches the terminal.
 */
const safeOrigin = value => {
  if (typeof value !== 'string') return INVALID_ORIGIN
  const trimmed = value.trim()
  if (trimmed === '' || /[\r\n]/.test(trimmed)) return INVALID_ORIGIN
  try {
    const u = new URL(trimmed)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username !== '' || u.password !== '') return INVALID_ORIGIN
    return clip(u.origin)
  } catch {
    return INVALID_ORIGIN
  }
}

const SECRET_KEYS = new Set(['publicKey', 'privateKey', 'signerKey', 'apiKey', 'linkKey', 'linkKeys', 'secret', 'token', 'password'])
const PAIRED_PEER_KEYS = ['id', 'name', 'team', 'baseUrl', 'fingerprint', 'pairedAt', 'revokedAt']
const VERIFIED_UNADMITTED_KEYS = ['caller', 'callerOrigin', 'signerFp8', 'targetTeam', 'isCli', 'count', 'lastAt']
const CLI_CHECK_KEYS = ['handle', 'status', 'online', 'admitted', 'pin', 'rule', 'basis', 'next']

function sanitizeCliCheckRow(row) {
  const out = {}
  for (const key of CLI_CHECK_KEYS) {
    if (!(key in row)) continue
    if (key === 'handle' || key === 'status' || key === 'online' || key === 'pin' || key === 'rule' || key === 'next') {
      if (typeof row[key] === 'string' && row[key].trim() !== '') out[key] = safeText(row[key])
    } else if (key === 'admitted') {
      out[key] = typeof row[key] === 'boolean' ? row[key] : 'unknown'
    } else if (key === 'basis' && Array.isArray(row[key])) {
      const cleanBasis = row[key].filter(item => typeof item === 'string' && item.trim() !== '').slice(0, 16).map(safeText)
      if (cleanBasis.length > 0) out[key] = cleanBasis
    }
  }
  return out
}

function sanitizePeerCheck(check) {
  const out = {}
  for (const [k, v] of Object.entries(check)) {
    if (SECRET_KEYS.has(k)) continue
    out[k] = v
  }
  if (Array.isArray(out.cliChecks)) {
    out.cliChecks = out.cliChecks.filter(isObject).map(sanitizeCliCheckRow)
  }
  if (isObject(out.answer)) {
    const cleanAnswer = {}
    for (const [k, v] of Object.entries(out.answer)) {
      if (SECRET_KEYS.has(k)) continue
      cleanAnswer[k] = v
    }
    if (Array.isArray(cleanAnswer.cliChecks)) {
      cleanAnswer.cliChecks = cleanAnswer.cliChecks.filter(isObject).map(sanitizeCliCheckRow)
    }
    out.answer = cleanAnswer
  }
  return out
}

function sanitizePairedPeer(peer) {
  const out = {}
  for (const key of PAIRED_PEER_KEYS) {
    if (!(key in peer)) continue
    out[key] = key === 'baseUrl' ? safeOrigin(peer.baseUrl) : peer[key]
  }
  return out
}

function sanitizeVerifiedUnadmittedRow(row) {
  const out = {}
  for (const key of VERIFIED_UNADMITTED_KEYS) {
    if (!(key in row)) continue
    out[key] = key === 'callerOrigin' ? safeOrigin(row.callerOrigin) : row[key]
  }
  return out
}

/**
 * #838 S2f: sanitize a doctor report for `--json` output with the same boundary as text mode:
 * - projects `pairedHosts.peers[].baseUrl` and `verifiedUnadmitted[].callerOrigin` strictly to origin (or `(invalid origin)`)
 * - allowlists safe fields on `pairedHosts` and `verifiedUnadmitted` (dropping raw `publicKey`, `signerKey`, `apiKey`, `secret`, etc.)
 * - strips known top-level secret/key fields if a server ever emits them
 * - leaves clean `#1385` `/__dsh_a2a/net-doctor` responses structurally identical for valid origins.
 * @param {unknown} report
 * @returns {unknown}
 */
export function sanitizeDoctorReport(report) {
  if (!isObject(report)) return report
  const out = {}
  for (const [k, v] of Object.entries(report)) {
    if (SECRET_KEYS.has(k)) continue
    out[k] = v
  }
  if ('pairedHosts' in out && isObject(out.pairedHosts)) {
    const paired = out.pairedHosts
    if (paired.ok === false) {
      out.pairedHosts = { ok: false, code: typeof paired.code === 'string' ? paired.code : 'unreadable' }
    } else if (paired.ok === true) {
      const peers = list(paired.peers).filter(isObject).map(sanitizePairedPeer)
      const activeCount = Number.isInteger(paired.activeCount) && paired.activeCount >= 0
        ? paired.activeCount
        : peers.filter(peer => peer.revokedAt === null || peer.revokedAt === undefined).length
      const revokedCount = Number.isInteger(paired.revokedCount) && paired.revokedCount >= 0
        ? paired.revokedCount
        : peers.filter(peer => typeof peer.revokedAt === 'string' && peer.revokedAt !== '').length
      out.pairedHosts = { ok: true, activeCount, revokedCount, peers }
    } else {
      out.pairedHosts = { ok: false, code: 'unreadable' }
    }
  }
  if ('verifiedUnadmitted' in out && Array.isArray(out.verifiedUnadmitted)) {
    out.verifiedUnadmitted = out.verifiedUnadmitted.filter(isObject).map(sanitizeVerifiedUnadmittedRow)
  }
  if ('peerCheck' in out && isObject(out.peerCheck)) {
    out.peerCheck = sanitizePeerCheck(out.peerCheck)
  }
  return out
}

/**
 * The report as terminal lines.
 * @param {Record<string, any>} report the face's answer (`ok: true` plus the host's report, plus `peerCheck` when asked)
 * @param {string} host the home the answer came from
 * @returns {string[]}
 */
export function doctorLines(report, host) {
  const out = [`host        ${hideUserinfo(String(host))}`]
  const rows = list(report.rows)
  out.push('effective network configuration (running value, where it comes from, whether the home file agrees):')
  if (rows.length === 0) out.push('  (the host reported no rows)')
  for (const row of rows) {
    if (!isObject(row)) continue
    out.push(`  ${String(row.key ?? '?').padEnd(20)} ${String(row.source ?? '?').padEnd(8)} file=${String(row.fileState ?? '?').padEnd(8)} ${show(row.running)}`)
  }
  for (const note of list(report.notes)) out.push(`  note: ${clip(hideUserinfo(String(note)))}`)

  const pairing = isObject(report.pairing) ? report.pairing : undefined
  if (pairing !== undefined) {
    const edges = list(pairing.edges)
    out.push(`peer links (${String(edges.length)}), this host key ${String(pairing.ownFingerprint ?? 'unknown')}:`)
    for (const edge of edges) {
      if (!isObject(edge)) continue
      const live = isObject(edge.netConfig) ? `live=${String(edge.netConfig.liveNetConfig)} target-host=${String(edge.netConfig.blueprintTargetHost)}` : ''
      out.push(line(`  ${hideUserinfo(String(edge.baseUrl ?? '?'))}`, `card=${String(edge.cardState ?? '?')}`, `key=${String(edge.fingerprint ?? 'unknown')}`, edge.team === undefined ? '' : `team=${String(edge.team)}`, live))
      for (const note of list(edge.notes)) out.push(`      - ${clip(hideUserinfo(String(note)))}`)
    }
  }

  // #838 S2f: read-only summary of persisted host pairings when the host reports it (omitted on older hosts).
  if (isObject(report.pairedHosts)) {
    const paired = report.pairedHosts
    if (paired.ok === false) {
      out.push(`paired hosts  unreadable (${safeText(paired.code ?? 'unknown')})`)
      out.push('  next: check host file permissions and JSON integrity of paired-peers.json, then re-run doctor.')
    } else if (paired.ok === true) {
      const peers = list(paired.peers).filter(isObject)
      const active = Number.isInteger(paired.activeCount) && paired.activeCount >= 0
        ? paired.activeCount
        : peers.filter(peer => peer.revokedAt === null || peer.revokedAt === undefined).length
      const revoked = Number.isInteger(paired.revokedCount) && paired.revokedCount >= 0
        ? paired.revokedCount
        : peers.filter(peer => typeof peer.revokedAt === 'string' && peer.revokedAt !== '').length
      if (peers.length === 0 && active === 0 && revoked === 0) {
        out.push('paired hosts  none')
      } else {
        out.push(`paired hosts (${String(active)} active, ${String(revoked)} revoked):`)
        for (const peer of peers) {
          const status = typeof peer.revokedAt === 'string' && peer.revokedAt !== '' ? `revoked(${safeText(peer.revokedAt)})` : 'active'
          out.push(line(
            `  ${safeOrigin(peer.baseUrl)}`,
            peer.name === undefined || peer.name === '' ? '' : `name=${safeText(peer.name)}`,
            peer.team === undefined || peer.team === '' ? '' : `team=${safeText(peer.team)}`,
            `key=${safeText(peer.fingerprint ?? 'unknown')}`,
            `status=${status}`,
          ))
        }
      }
    }
  }

  // #838 S2f: cryptographically verified callers refused for missing canvas/team admission (never auto-admitted).
  const unadmitted = list(report.verifiedUnadmitted).filter(isObject)
  if (unadmitted.length > 0) {
    out.push(`verified unadmitted callers (${String(unadmitted.length)}) — signature verified, missing canvas/team admission on this host (read-only; draft an owner-confirmed admission blueprint if intended):`)
    for (const row of unadmitted) {
      const tag = row.isCli === true ? '[verified CLI]' : '[verified]'
      const count = Number.isInteger(row.count) && row.count >= 0 ? `${String(row.count)}x` : '?x'
      out.push(line(
        `  ${tag} ${safeText(row.caller ?? '?')}@${safeText(row.signerFp8 ?? 'unknown')}`,
        row.callerOrigin === undefined ? '' : `origin=${safeOrigin(row.callerOrigin)}`,
        row.targetTeam === undefined || row.targetTeam === '' ? '' : `target=${safeText(row.targetTeam)}`,
        `count=${count}`,
      ))
    }
  }

  const findings = list(report.findings).filter(isObject)
  out.push(findings.length === 0 ? 'findings    none' : 'findings:')
  for (const finding of findings) {
    // A row a peer declared about itself is its own unverified claim: said so on the line, and never offered as a fix.
    const unverified = finding.about === 'peer-declared-unverified'
    out.push(`  ${String(finding.severity ?? '?').padEnd(5)} ${unverified ? '[peer-declared, unverified]' : '[this host]'} ${String(finding.code ?? '?')}: ${clip(hideUserinfo(String(finding.message ?? '')), MAX_FINDING)}`)
  }

  if (isObject(report.suggestion)) {
    out.push(`suggestion  a read-only blueprint fragment for ${String(report.suggestion.targetHost ?? '?')} — nothing here runs it; it goes through the owner's blueprint confirmation:`)
    for (const op of list(report.suggestion.ops)) if (isObject(op)) out.push(`    ${String(op.op ?? '?')} ${show(isObject(op.params) ? op.params.url : undefined)}`)
    for (const basis of list(report.suggestion.basis)) out.push(`    because: ${clip(hideUserinfo(String(basis)))}`)
  }

  if (isObject(report.peerCheck)) {
    const check = sanitizePeerCheck(report.peerCheck)
    out.push(line('peer check ', `${hideUserinfo(String(check.peer ?? ''))}`, `status=${String(check.status ?? '?')}`, check.httpStatus === undefined ? '' : `http=${String(check.httpStatus)}`))
    if (check.error !== undefined) {
      out.push(`      ${clip(hideUserinfo(String(check.error)))}`)
      const peerNext = typeof check.next === 'string' && check.next.trim() !== ''
        ? clip(hideUserinfo(check.next.trim()))
        : 'verify the peer host is running and paired (run a2a-net status and a2a-net doctor), then re-run doctor.'
      out.push(`      next: ${peerNext}`)
    }
    if (check.note !== undefined) out.push(`      ${clip(hideUserinfo(String(check.note)))}`)
    if (check.cliChecksStatus === 'unsupported') {
      out.push(`      target CLI checks: unsupported (${safeText(check.cliChecksNote ?? 'peer host predates #57 S3 cliChecks')})`)
    } else {
      const cliRows = Array.isArray(check.cliChecks)
        ? check.cliChecks
        : (isObject(check.answer) && Array.isArray(check.answer.cliChecks) ? check.answer.cliChecks : [])
      if (cliRows.length > 0) {
        const trunc = check.cliChecksTruncated === true ? ', truncated' : ''
        out.push(`      target CLI admission checks (${String(cliRows.length)}${trunc} — read-only config snapshot; delivery still enforces live remote-ref-cli):`)
        for (const row of cliRows) {
          const basisTag = Array.isArray(row.basis) && row.basis.length > 0 ? `basis=${row.basis.join(',')}` : ''
          const ruleTag = typeof row.rule === 'string' && row.rule !== '' ? `rule=${row.rule}` : ''
          out.push(line(
            `        ${safeText(row.handle ?? '?')}`,
            `status=${safeText(row.status ?? 'unknown')}`,
            `online=${safeText(row.online ?? 'unknown')}`,
            `admitted=${String(row.admitted ?? 'unknown')}`,
            `pin=${safeText(row.pin ?? 'unknown')}`,
            ruleTag,
            basisTag,
          ))
          if (typeof row.next === 'string' && row.next !== '') out.push(`          next: ${safeText(row.next)}`)
        }
      }
    }
    if (isObject(check.answer)) out.push(`      the peer's answer: ${show(check.answer)}`)
  }
  return out
}
