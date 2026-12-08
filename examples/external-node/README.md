# External A2A node (example)

An external implementer — a process that is NOT a DSH host — talks to the
A2A network by installing the package from npm and using its four subpath
exports. `node index.mjs` runs against an embedded mock peer.

## Four things you implement yourself

1. **Identity key** — an Ed25519 keypair is the node's identity anchor;
   persist it like the DSH host does (`<home>/a2a/node-key.pem`).
2. **A card endpoint** — a receiver verifies your envelope against the card
   it fetches from `<your URL>/.well-known/agent-card.json`.
3. **The OriginClaim envelope signer** (`origin-claim.mjs`) — the closure the
   SDK client calls before every peer request, with its URL, method and body.
   Sign the **audience-bound** form (and the body-bound one when there is a
   body). The old form, `JSON.stringify([caller, callerUrl, ts])` alone, names
   no receiver: a host that has closed its unbound window refuses it with
   `unbound-closed`. A host may close that window today
   (`originClaimUnboundWindow: false`), and the default is planned to follow
   (#64), so a node that signs only the old form needs this change.
4. **Transport + schedule seams** — thin adapters over `fetch` and
   `setTimeout` (the client takes them as constructor options).

## The four subpath exports exercised

| Subpath | In this example |
|---|---|
| `@nelsonlongxiang/dsh-open-a2a-net/card` | `signCard` your card, `verifyCard` peers' cards |
| `@nelsonlongxiang/dsh-open-a2a-net/a2a-client` | `A2aClient` — full-card fetch via the OriginClaim envelope, `routeDirect` delivery with `caller_session` / `task_id` / `context_id` |
| `@nelsonlongxiang/dsh-open-a2a-net/receipt` | `formatReceipt` / `parseReceipt` — the `[A2A receipt] task <id>` envelope |
| `@nelsonlongxiang/dsh-open-a2a-net/transport-caps` | `withinRouteBodyCap` — the ≤512KiB wire budget check |

`origin-claim.mjs` also takes `{ unbound: true }`, which adds the old form for
a peer too old to read the bound one. Leave it off otherwise.

## Run

```bash
npm install && node index.mjs
```

Expected: five log lines — `[card]`, `[client]`, `[caps]`, `[route]`,
`[receipt]` — and exit 0.

## Against a real host

The signature proves who you are; it does not admit you. Before a delivery is
accepted, the host's operator has to:

1. list this node's URL in the host's `peers` (the host must reach it), and
2. add this node's caller handle as a remote member of a canvas (the
   workbench's member dialog). The host accepts the handle only when this
   node's card lists it in `sessionTeams` and names the host back in `peers`;
   the example's card does both.

A delivery names its caller as `<zone>/<8 hex>`; the example derives the
second part from its key and prints it on the `[card]` line. Keep the key in
a file so the handle does not change between runs. The host reads the card
while the member is being added, so first keep the node up:

```bash
A2A_EXAMPLE_KEY=./node-key.pem A2A_EXAMPLE_PORT=39999 A2A_PEER_URL=http://host:port node index.mjs serve
```

Once the member is added, stop it and deliver with the same key and port:

```bash
A2A_EXAMPLE_KEY=./node-key.pem A2A_EXAMPLE_PORT=39999 A2A_PEER_URL=http://host:port A2A_PEER_TEAM=dsh node index.mjs
```

`A2A_EXAMPLE_URL` names the address the host should use for this node when it
is not the local one; `A2A_KEY` carries the host's API key if it has one.
`wrong-audience` means the address you dialled is not one the host answers
to: its operator adds it to `originClaimAudiences`.
