# 接待台（Reception Desk）

接待台让业务应用里的同事就眼前打开的那一页直接提问：宿主只把同事这一句带来的页面文字和配置好的使用说明交给模型，边生成边流式返回，不提供任何工具，也不暴露机器目录、用户名或其它同事的对话。

## 配置

在插件配置中增加 `desks` 数组（不写或为空时不开启接待台接口）：

```yaml
desks:
  - name: warehouse        # 小写字母、数字、短横，最多 32 字
    title: 仓库应用          # 填入提示词的应用名
    folder: /path/to/manual # 绝对路径；仅读取顶层普通 *.md / *.txt 文件（不跟符号链接，总计最多 65,536 字）
    # provider、model、effort 均可选：都不写时沿用宿主设定的默认模型；只写其中一项时，另一项自动从宿主默认模型补齐
```

## 委托范围（`desk.ask:<name>`）

应用服务端通过独立属主委托调用接待台，范围必须且只能写明单个接待台：`desk.ask:<name>`（例如 `desk.ask:warehouse`）。

- 未限定范围的老委托及 `session.*` 等其它范围**绝不继承**接待台权限，调用一律返回 `403`。
- 持有 `desk.ask:<name>` 的委托**打不开任何其它接口**（含 `/__dsh_a2a/state`、`/user/session*`、`/superagent*`、其它接待台），一律返回 `403`。
- 旧宿主不认识 `desk.ask:<name>`，会整份忽略该委托，不会意外放宽权限。
- 属主在放行页面确认配对时，会直接看到可读说明：`替同事问接待台「<name>」，只看同事发来的那一页和使用说明`。

## 拿凭证

在应用服务端所在的机器上，为该应用单独准备一个目录并执行配对命令（避免与本机其它 CLI 委托互相覆盖）：

```bash
A2A_CLI_HOME=/path/to/app-a2a a2a-net user pair \
  --name "仓库应用" \
  --days 365 \
  --scope desk.ask:warehouse \
  --home http://127.0.0.1:43321
```

- 命令会打印一个配对页面地址和短码，但不打印凭证本身；属主在浏览器打开该地址，核对短码并点击「允许」后，终端自动收下凭证并退出。
- `--days` 不写时默认 30 天，最多 365 天。到期后所有请求都会返回 `403`，需在到期前重新配对一次；在同一个 `A2A_CLI_HOME` 目录里重新配对同一宿主时，新凭证会直接顶掉旧凭证。
- 凭证保存在 `<A2A_CLI_HOME>/owner-delegates.json`（权限 `0600`，仅当前系统用户可读），位于 `homes["<宿主地址>"].token`。应用服务端在启动或发请求时直接从该文件读取，绝不要写死进源码，也绝不要发到浏览器。
- 需要停用时，属主可在工作台撤销该委托，或使用属主终端执行 `a2a-net user revoke <编号>`。

## 接口

### 1. 提问并流式接收回答：`POST /__dsh_a2a/desk/ask`

请求头带 `X-DSH-Owner-Delegate: <token>`，请求体为 JSON：

```json
{
  "desk": "warehouse",
  "colleague": { "id": "emp-101", "name": "Morgan" },
  "text": "蓝色收纳箱现在可用多少箱？",
  "page": {
    "title": "库存总览",
    "url": "https://app.example/inventory",
    "text": "蓝色收纳箱（大号）：可用 42 箱，在途 10 箱"
  },
  "request_id": "req-001"
}
```

- `colleague` 的 `id`（≤64 字）和 `name`（≤32 字）必须由应用服务端从自身登录态读取，绝不信任浏览器上报。
- `text` 须为 1–2000 字；`page.text` 超过 32,768 字时自动截断并附注「这一页太长，后面的没带上」。
- 开始流式输出前的拒绝返回 JSON：`no-desk`（404）、`busy`（409，该同事上一句未答完）、`asked`（409，重复 `request_id`）、`too-many`（429，每人每分钟最多 6 句，或同一接待台同时在答超过 4 句）、`manual-too-long` / `memory`（503）。
- 受理后返回 `text/event-stream`：分段推送 `event: text`、结束推送 `event: done`、异常或 120 秒超时推送 `event: error`（仅返回错误码和固定说明，模型与宿主原始错误只写进 `a2a/plugin.log`），每 15 秒发送 `: ping` 心跳。客户端中途断开不影响本轮写完，可经 `talk` 读回。

### 2. 读取本人当日对话：`GET /__dsh_a2a/desk/talk?desk=<name>&colleague=<id>`

返回该同事今天在该接待台的最近 50 行 `{ who: "colleague" | "desk", text, at }` 及 `working`。不返回曾附带的页面文字；会话休眠时直接从磁盘日志读取，不唤醒会话。

## 隔离与隐藏

- 每人每天一个确定性会话号：`desk-<name>-<YYYYMMDD>-<sha256(name + \0 + id) 前 16 位>`。15 分钟无新问自动 `dispose()`，同日再问自动恢复，次日开启新段。
- 创建/恢复会话时在 `setup` 中锁定完整系统提示（`complete: true, interpolate: false`）、关闭运行时上下文（`suppressRuntimeContext()`）并清空工具列表（`tools.restrict({ allow: [] })`）；每次开答前都会重新组装校验，动态遮蔽任何宿主必带运行时上下文，若校验后仍有残留上下文或工具则关闭会话并返回 `503 not-isolated`。同时全局 `ctx.tools.guard` 对一切 `desk-` 会话拒绝全部工具（含 `run_code`）。若会话曾被外部打开，先释放再按接待台配置重开。
- `desk-` 会话绝不入网，不出现在名片、`/state`、日志列表或属主会话列表中；同伴发来的 A2A 消息一律按无此会话处理。
- 审计每问记一行（接待台名、同事编号、字数、问话指纹、页面字数、结果），绝不记录问话正文、页面文字或回答内容。审计在回答结束后连同结果一起写入；若审计写入失败，回答仍照常完成并在 `a2a/plugin.log` 记一行告警。

完整最小对接样例见 [`docs/examples/desk-for-an-app.mjs`](../examples/desk-for-an-app.mjs)。
