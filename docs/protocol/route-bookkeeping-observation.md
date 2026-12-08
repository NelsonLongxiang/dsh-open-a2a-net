# 路由契约：接纳与接收方记账的独立观察

## 兼容字段，不新增任务生命周期状态

正常已记账的响应维持原契约。Agent 已接纳输入但接收方任务出生行未提交时，响应是 HTTP 200，并明确包含：

```json
{
  "routed": true,
  "delivered": true,
  "task_status": "TASK_STATE_DELIVERED",
  "receiverBookkeeping": "failed",
  "receipt": "routed",
  "note": "已送达、接收方记账失败，请对账，不要重派。Delivered, but receiver bookkeeping failed; reconcile the original task, do not redispatch."
}
```

还保留原 task_id、team、context_id；转发节点保留 forwarded 标记及该观察。receiverBookkeeping 目前唯一合法值是 failed；缺省仍是旧契约，不能据字段缺省承诺端到端事务性。这个字段只说明已接纳输入后的出生提交观察，不是新的 task_status、不是失败任务的完成状态，也不是普通重试建议。

接收方不承诺已消费，不发 reply_final，不按本次同步 final 结清调用方；即使读取本任务的 final 在提交前重入产生，也不能覆盖该观察。接纳前的拒绝、验签、权限/容量门及正常同步 final 语义不变。

## 调用面与对账纪律

- a2a_route client 将观察透传，显示相同的中英文对账提示，不显示为普通已完成。
- a2a-net route 文本显示“已送达、接收方记账失败，请对账，不要重派”；--json 保留原字段。CLI 以已送达语义退出 0，不走网络失败重发。
- 调用方原有欠账仍是 pending，receiptExpected 保持 true；同步转发不得当作 receiptless 成果归档。字段不伪造回执、不替会话确认、不结算。
- 不因修复磁盘、重启、重复同一请求而自动重投工作或补正式回执。应围绕原 task 对账，不能换 task id 盲重派。

## 投递映射与孤儿诊断

既有 taskDeliveries 对应仍用于定位同一 Session inbox occurrence，沿用既有 reserved/enqueued/claimed/cancelled/failed；**不增加状态枚举或平行持久队列**。可选元数据 taskExpected:true 表示该 occurrence 的用途需要业务任务出生行。它在首次投递前随原映射提交，唯一用途是把业务任务映射与 receipt-only、没有 birth 的同步投递区分开；不能作为新的任务或授权事实。

没有该元数据的旧映射用途未知，不能在升级时逆造其用途或把全部历史映射判作缺账。新元数据只接受 true 或缺省；用途未知仍保留原映射防重/撤回能力，但不计入确定孤儿数。

对用途明确、已 enqueued/claimed、且既没有任务行也没有归档行的映射：

- deliveryBookkeeping.orphaned 每次由既有集合差实时计算，重启从原映射恢复后仍可看到。receipt-only / 用途未知 / 已取消 / 正常任务及归档不计为孤儿。
- 映射不是业务任务：不进入 tasks/archived，不制造 receipt debt、不改变守恒统计；提醒遍历任务集合，不把映射当待办。
- claim 只更新对应观察，不补 task；withdraw 通过原 MessageId 定位队列项，或按已 claim 的既有停止通知处理，不把动作解释成结清原业务。
- 同一权威/同一指纹重放已有孤儿 occurrence，返回同一明确观察，不再次 followup。不能利用这个观察绕过原验签/准入或改正文复用标识。

## 状态面

state、a2a_status 和 CLI status 可见 deliveryBookkeeping：

- orphaned：当前明确孤儿映射数；持久来源为原映射，不额外落诊断表。
- failures：当前插件实例真实接纳后出生提交写失败的观察次数，重启归零；已有孤儿映射的重放只返回同一观察，不增加 failures，也不覆盖 lastError。
- lastError（可选）：当前实例最近一次的 at 与 safeObservationCode 允许的 code，无路径、正文或异常原文。诊断不是业务提交，也不据此产生任务。

`receiptCapacity`（#eb6d20df）：回执保护这一关单独显示，**与 `deliveryCapacity`（512 条映射上限）是两个上限**。新活能否进来看的是这一关：`owed`（台账里欠回执的出站行）+ `retained`（24 小时保留期内需要出生行、状态不是 cancelled/failed、既不在台账也不在归档里的投递与派发预留）必须小于 `cap`（TASK_CAP=64），`available` 为 false 时一切非本任务的新活都被拒。state 另列 `holders`：占名额的每一条（taskId、种类 owed/delivery/dispatch、目标 sessionId、状态、createdAt、releasesAt，孤儿映射标 `orphaned`），按创建时间排序，最多 200 条，超出数在 `truncated`；不含正文。a2a_status 只给四个计数。拒收文案写明是这一关满了以及当时的 owed、retained 与上限。

**归档挤出不再算孤儿（#eb6d20df 根因）**：归档只留 `ARCHIVE_CAP`（64）条已结清行，任务投递映射却保留 24 小时。修复前，一天内结清超过 64 个任务后，被挤出归档的已结清任务，其投递既无台账行也无归档行，被算作孤儿并占这一关名额；结清满 128 个即拒收一切新活，与在途任务无关。现在已结清任务被挤出归档（运行中或重启恢复时截断）时，其投递映射去掉 `taskExpected`，不再计入这一关和 `orphaned`；映射本身保留，防重与撤回照旧。

**属主作废真正的孤儿**：`POST /__dsh_a2a/receipt-capacity/void` `{task_ids, reason}`，认已登录的 DSH 浏览器主人，或在已通过控制面鉴权的请求上带不带 scope 的属主代理令牌（带 scope 的拒绝；只有 API 凭据不行），一次 1–64 个 taskId（取自 `receiptCapacity.holders`）。只作废此刻仍是孤儿的投递（置为既有状态 `failed`，不新增状态），其他一律拒绝并原样保留；每条作废写入审计（taskId、目标会话、时间、理由、`by`：`owner-browser` 或 `owner-delegate`，后者带 `delegateId`，与属主代理审计里的 `id` 一致，审计行记 `action: receipt-capacity.void` 与请求的 `task_ids`；此前写下的记录不回填，一律是 `owner-browser`），随台账持久化，最近 20 条显示在 `receiptCapacity.voids`。在生产主机上执行属于对生产状态的操作，须先经属主决策卡。

## 明确限制与非目标

本修订不选择“磁盘恢复后自动补记出生行”的可选方案：不新增持久保存原任务/授权/body 的恢复队列，现有映射不足以无损重建完整任务出生事实。修复磁盘不等于自动恢复债权一致性；接收方孤儿可能仍需基于原 task 的人工对账。调用方债保留，不能以此限制为由伪结清。

保持既有映射容量和保留窗口，不提供无限历史去重。超出窗口后的归档/回收不被表述成 task 已完成。旧 #351 提醒最后一次送达观察提交失败的保守降级不在本修订内。

## 工程验收索引

[双路径与真实调用方故障用例](../../tests/mesh/admitted-bookkeeping.spec.ts) 覆盖异步、同步 CLI 转发（含读取轮 final 重入）、调用方 pending、孤儿恢复、独立 claim/withdraw、idle reminder 空任务集合、相同请求不再投递；同时覆盖映射保留但幂等记录缺失的重放，返回标记而非拒绝，且不增加真实写失败计数。测试重启后的控制读取和直接重放使用无连接池复用的独立连接，不增加任何请求重试。故障由隔离的真实账本写入口抛出，不使用生产数据。

[client 用例](../../tests/unit/client.spec.ts)、[CLI 用例](../../tests/unit/cli-args.spec.ts)、[映射恢复用例](../../tests/unit/gh356-followup-delivery.spec.ts) 分别守文案/标记、用途恢复、防盲重放。反向变更逐项检查响应观察、caller 债、恢复计数、防重放与显示。这些是工程测试，不是业务验证器 spec-run。高档非作者精确头确认后，仍须全局回复才能合并；不部署、不改生产配置、不补历史积压。
