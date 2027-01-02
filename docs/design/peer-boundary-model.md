# Peer Boundary Model — who may connect to peer nodes and pass messages

> **Implementation status (2026-10-27, as of ae7e24d / 0.6.28): implemented,
> with Layer 3 since tightened.** Layers 1–2 shipped in 2c46a20
> (2026-09-02) and still hold. Layer 3's remote-zone card-cache basis and
> its fail-open-once window were removed by gh#7 (14bcce1, 0.6.20). The
> caller-signature follow-up shipped as OriginClaim (0.6.23) in a narrower
> form than this doc anticipated. See the note under Non-goals.
> The Layer 3 section below reflects subsequent scope changes.
>
> Status: design ratified 2026-09-02 (owner directive). Implementation: this PR (2c46a20).
> Scope: the three layers of the peer plane (connection / identity / delivery),
> each independently gated, defaulting to the historical open posture unless
> the operator tightens it.

## The question this model answers

"谁能连接对等节点传递消息" — who can connect to peer nodes and pass messages.
The answer has three layers with three different gates; conflating them is how
the anonymous-injection hole (2026-09-02, probed four times live) happened.

## Layer 1 — Connection (who enters the peer store)

- **Seeds** (`peers` config): owner-configured, always trusted, unaffected by
  every gate below.
- **Referral learning**: a fetched card's referral URLs join the bounded
  quality-scored store. Two gates, both owner-set:
  - `referralLearning: false` — referrals are neither learned nor offered; the
    tracked set stays the seed set for the config's lifetime.
  - `peerAllowlist: [...]` (non-empty) — a referral is learnable only when its
    host matches an entry: exact host[:port], bare domain suffix, or the full
    URL. Empty list = the historical open posture.
- Enforcement point: the single referral-offer site in the discovery settle
  path (`peerStore.offer` is not called for a non-admissible URL).
- *[2026-10-27 note: gh#46 (db48ec2) added an eviction cooldown. A
  non-seed peer that scores down to the floor and is evicted is refused by
  `peerStore.offer` for 24 h, so a linked card's referral cannot bring it
  straight back. The ledger keeps the newest 64 evictions
  (`src/peer-store.ts`).]*

## Layer 2 — Identity (who may address anything)

- When `teamScope: true` (the default), inbound direct deliveries must carry
  a non-empty `caller_session`. Anonymous deliveries — missing or
  empty field, session-node target or bare process team — are refused up front
  (`caller_session is required — anonymous deliveries are refused`, -32000,
  S3 phase-3b). This closes the anonymous-injection hole where a missing field
  skipped the whole admission gate (probed live four times on 2026-09-02).
- A present caller_session is then judged by Layer 3.

## Layer 3 — Delivery admission (S3, pre-existing)

*[2026-12-24 note: whatever `teamScope` says, the host that signed must be
one this host knows: itself, one in `peers` (a direct pairing writes it) or
`delegates`, one paired with it through a relay or by a pinned key, or one
with a session the owner confirmed on a canvas here (`knownHost`,
`src/index.ts`). A host learned through a referral (Layer 1) is not, nor one
that a listed host delegates a name to. The same goes for `/a2a/log` and
`/a2a/blob`. Where an `apiKey` is set, the key decides, as before. A receipt for work this host gave away, signed
by the key of the host that took it (`answersOurs`, `src/direct-forward.ts`),
and a command-line client under its deposited key have proof of their own.]*

With `teamScope: true` (default), admission depends on the caller’s form.

- **Same-zone session handle (`<zone>/<id8>`)**: the shared-team check uses
  canvas membership records; a cross-host member of this zone also needs
  a remote member reference or a bidirectional `canvasOrg` on the peer card.
  Two sessions of this host also share a team when the card of a host listed
  here names both of them in one of its canvas teams; that counts between
  these two only.
  When the target is a known session or canvas, the caller must share a team
  with that target (F5).
- **Foreign-zone session handle**: the receiving host checks the canvas remote
  member reference added by its operator. First-contact admission based on the
  caller’s card and its fail-open window were retired in gh#7 (14bcce1).
- **Free-form label**: the host accepts its own node facts, such as a joined
  session, a live node label, or a locally deposited CLI handle (gh#45).

## Non-goals / follow-ups

- The `caller_session` field is still wire-declared, not signature-bound: a
  malicious peer can claim a session handle it does not own, and Layer 3 (not
  the signature) is what stops it. Binding the field to the verified card
  handle is the next slice (needs the OriginClaim envelope from
  docs/protocol/delivery-origin-auth.md).
  *[2026-10-27 note: the envelope shipped in 0.6.23, but the M2
  third-round ruling deliberately does **not** bind `caller_session` to
  the signature. The envelope names a bare zone only, and the session
  handle stays in the body, judged by N3/S3 against this host's records.
  The prefix-binding variant opened an impersonation chain. So this item
  is closed by ruling, not pending.]*
- Peer-plane allowlist covers learning; fetching an already-tracked peer whose
  host later falls out of the allowlist is left to quality-score eviction.
