# A2A 架构图

[a2a-architecture.drawio](a2a-architecture.drawio) 两页：系统模块总览、收发通道全景。用 draw.io 打开和修改，
导出查看用的 PNG（页码从 1 起）：

~~~sh
drawio --export --format png --page-index 1 --output overview.png docs/arch/a2a-architecture.drawio
drawio --export --format png --page-index 2 --output channels.png docs/arch/a2a-architecture.drawio
~~~

框里用「文件#名字」指到代码，例如 `src/origin-claim.ts#verifyOriginClaim`。名字是那个文件里的函数、类、变量或路由；
不写行号，行号每次改代码都会变。

`tests/unit/architecture-audit.spec.ts` 随 `pnpm verify` 一起跑，核三样：指到的文件和名字还在，没有行号，箭头两头都有框。
改名、挪文件时它会说出是哪个框，改那个框即可。框里的说明写得对不对，仍要人看。

其他：

- [canvas-member-provenance.drawio](canvas-member-provenance.drawio)：画布成员来源确认的流程。
- [update-20261029.md](update-20261029.md)：10-29 那次更新的记录，其中的锚点清单和脚本已经删掉。
- `verify/` 里三份 `*-architecture.*`：10 月的候选判据，照当时的脚本写，没有用于正式验证。
