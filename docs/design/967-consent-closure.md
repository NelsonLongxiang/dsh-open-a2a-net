# #967 属主同意闸门收尾裁定草案

状态为待属主裁定。核对基线为 [next/0.8 @ 622a4c0b](https://github.com/NelsonLongxiang/dsh-open-a2a-net/commit/622a4c0b65cf072cabf1187b6b2586bfdb16e340)。本稿承接 [#967 的最小改法设计](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/967#issuecomment-7588327453)。

## M1 · 认可四入口方案并按清单结案

建议一次确认原议题的三个选项。O1 采用绑定提案 ID 和内容哈希的结构化同意。O2 认可现有插件确认面，由浏览器属主决定。O3 四个入口按同一验收口径结案，覆盖组队蓝图、提交 issue、总工规则和成员规则。[原议题](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/967) · [结构化同意 #1043](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1043) · [默认开启 #1139](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1139)

- [ ] 核收默认配置下四个执行入口的回归。普通消息无法放行，匹配提案及内容哈希的浏览器批准才可执行，拒绝或过期确认保持拒绝。两个规则入口的宿主级回归已随 #1186 合入。#1333 补齐同一默认配置下的四入口验收，仍是 Draft。[#1186](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1186) · [#1333 及验证记录](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1333)
- [ ] 核收 README 的确认面说明和发布说明的默认值、回退方式。属主认可 O1、O2、O3 后，把裁定和版本证据写入 #967，再由议题维护人结案。[确认面说明](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/622a4c0b65cf072cabf1187b6b2586bfdb16e340/README.md#L350) · [发布说明](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/622a4c0b65cf072cabf1187b6b2586bfdb16e340/docs/release.md#L39)

## M2 · 给旧时间闸确定退出条件

建议沿用发布说明中的一个版本兼容窗口。窗口结束且依赖显式 `superagentStructuredConsent: false` 的宿主完成迁移后，在满足条件的首个发布版本退役旧闸门。属主可直接指定目标版本，并以迁移核收为发布前置。各宿主当前配置使用情况待核实。宿主维护席汇总不含敏感配置的迁移回执，开发席据裁定另开移除 PR，议题维护人把目标版本和移除 PR 记入 #967。[默认值](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/622a4c0b65cf072cabf1187b6b2586bfdb16e340/src/config.ts#L309) · [兼容入口](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/622a4c0b65cf072cabf1187b6b2586bfdb16e340/src/index.ts#L2442) · [升级约定](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/622a4c0b65cf072cabf1187b6b2586bfdb16e340/docs/release.md#L39)

## M3 · #1224 保持关闭，引用已合入实现

建议维持 #1224 的关闭状态，在 #967 记录替代交付。待确认概况实现提交 `b49879b8` 已随 #1225 集成，当前基线包含 `ownerConsentWaiting` 只读查询。没有浏览器可用时，运维可经 `a2a-net status` 查看等待项，确认仍在现有浏览器确认面完成。若属主需要无浏览器的确认入口，另提需求并裁定其授权方式。[原 Draft #1224](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1224) · [集成 #1225](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1225) · [运维提示实现](https://github.com/NelsonLongxiang/dsh-open-a2a-net/commit/b49879b8cbbd77bffca7fd46f07a15e7d132da2c) · [当前状态面](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/622a4c0b65cf072cabf1187b6b2586bfdb16e340/src/index.ts#L2177)
