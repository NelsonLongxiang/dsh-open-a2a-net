# #1477 3b-3b-ii-a：中继 R 的转发入口

> 状态：3b-3b-ii-a 接上 R 的一段（`src/faces/relay-forward.ts`）。B 的一侧在 ii-b（#1589，[1477-relay-hop.md](1477-relay-hop.md) 第 5 节）。A 经 R 发任务在 ii-c（#1592，[1477-relay-send.md](1477-relay-send.md)）。B 的结果经 R 回 A 的入口 `POST /a2a/relay/<grantId>/result` 在 ii-d-2，见 [1477-relay-back.md](1477-relay-back.md) §4。依据 C-min §4.3 第 1–5 点、L3 A 规则 1、L4 A（[1477-wire-options.md](1477-wire-options.md) §3、§4，#1477 issuecomment-7872545050），授权账本（[1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §5），本跳证明（[1477-relay-hop.md](1477-relay-hop.md)）。

## 1. 范围

A 到不了 B，R 两头都到得了。A 把发给 B 的请求交给 R 的转发入口；R 核对后加上本跳证明，转给 B 的 `/a2a/direct`，再把 B 的应答交回 A。R 不替 A 向 B 担保：B 用自己钉下的公钥验 A 的签名（C-min §4.3 第 1 点），R 只证明这一跳经过了 B 的属主确认过的那个中继。

## 2. 入口

`POST /a2a/relay/<grantId>/direct`

- `<grantId>`：R 上角色为 `relay` 的授权行 id（`grant_<16 位十六进制>`）。A、R、B 三端确认的是同一个 id。
- 末段是作用面，须在授权的 `scope` 里。现在只有 `direct`，对应 B 的 `/a2a/direct`。
- 查询串原样带给 B。
- 请求就是 A 直投 B 时会发的那一份：方法、正文、全部 `x-a2a-caller…` 头、`X-A2A-Body-Sha256`、`Content-Type`。A 的签名照直投写：受众是 B 的 origin，路径是 B 收到时看到的路径。
- 正文上限同 `/a2a/direct`（`MAX_ROUTE_BODY_BYTES`，512 KiB）。
- 挂在前缀 `/a2a/relay` 上。宿主的前缀匹配只认整段（`/a2a/relay` 或 `/a2a/relay/…`），所以不会接住 `/a2a/relay-result`。

## 3. R 的核对顺序

1. 按来源地址限速：每地址每分钟 60、总共 240，同 `/a2a/relay-result`。超了回 429 `rate-limited`。
2. 方法不是 `POST`，或者路径不是 `/a2a/relay/<grantId>/<作用面>` 的样子、作用面不认识，回 404。
3. 正文超上限回 413 `too-large`；读不完回 400 `input`。
4. 请求已带任何 `x-a2a-relay…` 头，回 404。这是单跳规则（C-min §4.3 第 4 点，L3 A 规则 1）。
5. 授权须同时满足：本机账本里这条授权读作 `active`，角色是 `relay`，作用面在 `scope` 里，此刻在期限内，账本里还有 B 那一行；否则回 404。授权行钉着 A、B 两条配对的完整公钥指纹与配对时间，所以 `active` 也说明这两条配对都还在、都没吊销、都没换过钥。
6. A 的签名只走钉选路径：
   - 用宿主同一个钉选验签器（`PinnedKeyVerifier`），按 B 收到时的样子验：受众须是 R 这边配对里 B 的地址之一，路径取 R 将要转去的 B 地址的路径，正文摘要按收到的正文算，时窗同 OriginClaim。
   - 带正文时须有 `Sig3`；缓存里 A 的名片钥与钉下的钥不一致，照入站一样拒。
   - 验过的配对须正是授权的 `sourcePairId`：别的已配对主机签的请求不能借这条授权。CLI 身份没有配对，在这一步就停下。
   - 不成立回 404。这一步也保证 B 收到的就是 A 签过的那一份：路径或受众对不上，在 R 这里就停下。
   - R 不消耗 A 的一次性值，重放由 B 挡，R 不当信任根（C-min §4.3 第 1 点）。
   - R 的钉选开关（`originClaimPinnedKeys`）关着时，这一步不成立，所有请求都回 404。中继须开着它；B 那一侧也一样。
7. B 的名片：经现行取卡路径（带缓存）取 B 的名片。`capabilities.relayHop` 不是 `true` 就回 409 `relay-capability-missing`（L4 A）。A 到这一步已证明是授权里的那个 A，可以告诉它原因。
8. 签本跳：用 `signRelayHop` 和 R 的节点钥签。`relayKeyId` 取 `targetPairId`，即 R–B 配对，两端同一个 id。受众是 B，签名还覆盖请求摘要、授权 id、代次和此刻。
9. 转发（第 4 节）。

第 2、4、5、6 步的拒绝都回同一个不透明 404（C-min §4.3 第 3 点），不让调用方看出 R 上登记了哪些授权与配对。细分原因进日志和计数。

## 4. 转发与应答

- 发往 R 这边配对里 B 的 `baseUrl`，加 `/a2a/direct`，再加原查询串。
- 只带这几样头：
  - A 的全部 `x-a2a-caller…` 头与 `X-A2A-Body-Sha256`，按收到的原样，各一份（同名头来两份就在第 6 步拒）；
  - `Content-Type`；
  - 五个本跳头。

  别的头一律不带，包括 `Cookie`、`Authorization`、`X-API-Key`、`X-Forwarded-*`。
- 正文原样。
- 不带 `X-A2A-Guard`：A 经中继发出时本就不带它（ii-c），R 也不转。
- 发送走宿主唯一的对外出口 `peerFetch`：本机隔离时什么也不发出去，跳转一律不跟随。
- B 的应答：状态码与正文原样交回 A，`Content-Type` 照抄，别的应答头不带。B 回 3xx 也照原样交回，R 不跟随，`Location` 不交回。
- 时限与上限：
  - 转发用直投同一个 15 秒预算（`src/a2a-client.ts` 的 `HTTP_TIMEOUT_MS`）；B 的应答至多 512 KiB，同请求上限。
  - 连不上、超时、应答超上限，都回 502 `relay-unreachable`。502 只说 R 没拿到 B 的完整应答，B 是否收下未知：A 记为送达不确定，不换候选，按任务号对账；回执外发箱用同一任务号重发，B 按任务号去重（ii-c）。
  - A 经中继发出时的预算是 20 秒（ii-c，`RELAY_SEND_BUDGET_MS`），通常 R 的应答先到。

## 5. B 的密钥闸（#1589 评审应改 1）

R 不转密钥，经中继的请求不带 `X-API-Key`。设了 `apiKey` 的 B 上，`/a2a/direct` 对带 `x-a2a-relay…` 头的请求不过密钥闸，由经中继的判定（`relayedClaim`，[1477-relay-hop.md](1477-relay-hop.md) 第 5 节）单独来定：

- 成立：B 的属主确认过的 receiver 授权，加上 B 钉下的 A、R 两把公钥，都对得上，就放行。这比链接密钥更强，也是 B 的属主亲手认过的。
- 不成立：回与没设 `apiKey` 的 B 相同的 `relay-hop`，不回 401。
- 中继头算进 OriginClaim 的信封（`hasOriginClaimFields`）。只带中继头、没有 A 签名的请求，因此也由中继核对来拒，不会当成没带信封的请求去走准入。
- 其他面不收经中继的请求：密钥闸照旧，核对时回 `relay-hop`（`not-open`）。B 的体检入口 `/a2a/link-check` 例外（#1477 3b-5 第 5a 片）：经中继时同样不过密钥闸，也不要求调用方在 `config.peers` 里，由含 `check` 的 receiver 授权和钉选的签名把关。

## 6. 计数与日志

`/__dsh_a2a/state` 加两项：

- `relayForwarded`：转给了 B 的次数，B 怎么应答都算；
- `relayForwardRefused`：按原因分项，原因有 `path`、`relayed`、`grant`、`claim`、`capability`、`unreachable`。

每次拒绝记一行日志，写原因、授权 id、来源地址；`path` 一类只记 debug，扫 `/a2a/relay…` 的请求不刷警告。B 的结果另有两项计数，见 [1477-relay-back.md](1477-relay-back.md) §4。R 验 A 签名用的是宿主同一个钉选验签器，验过的也计入 `pairedPinVerifiedInbound`。

## 7. 本片交付什么，以后归谁

- 本片交付：
  - 本文；
  - `src/faces/relay-forward.ts`；
  - 宿主接线与状态计数；
  - B 的密钥闸与信封判定（第 5 节）；
  - 用例：
    - `tests/unit/relay-forward-face.spec.ts`：转发只带该带的头，本跳在 R 的钥下验得过；九种拒绝回同一个 404 并分项计数；授权未生效、已撤销、A 或 B 的配对已吊销；B 名片缺 `relayHop`、B 连不上；按地址限速；
    - `tests/mesh/relay-forward.spec.ts`：A、R、B 三台，B 设了 `apiKey`。A 经 R 发一次，B 收下并送达；R 拒未知授权；直接发给 B、只带中继头的请求由中继核对拒，不带钥的普通请求仍是 401；B 的属主撤销授权后，R 照转，把 B 的拒绝原样交回。
- 以后：
  - ii-c（#1592）：A 经 R 发任务。`relay-hop-unsupported` 不另设，见 [1477-relay-send.md](1477-relay-send.md) 第 5 节。
  - ii-d：B 的结果经 R 回 A（[1477-relay-back.md](1477-relay-back.md)），以及 L8 A 里经中继的两条（[1477-relay-hop.md](1477-relay-hop.md) 第 7 节）。
