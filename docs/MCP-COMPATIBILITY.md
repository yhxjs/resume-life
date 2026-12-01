# MCP Host 兼容性

本机 MCP 使用 stdio。官方 Inspector CLI 验证 legacy（2025-11-25）和 modern（2026-07-28）协议；Codex Host 由 `check:mcp:codex` 单独验证。全部检查使用隔离配置和合成数据，不调用模型或修改用户的 Host 配置。

## 复跑方法

在已安装项目依赖的原生系统目录执行；Windows 与 WSL 不共用 `node_modules`：

```sh
npm ci --prefix scripts/mcp-host-dependencies --ignore-scripts --no-audit --no-fund
npm run setup:ocr
npx playwright install chromium
npm run check:mcp:hosts -- --report .test-artifacts/mcp-hosts/ci-report.json
```

Linux runner 缺少浏览器系统库时使用 `npx playwright install --with-deps chromium`。专用锁文件固定 Inspector 2.16.0、其 x64 Node 24.22.1、SDK 2.4.0 和 ext-tasks 0.2.3；服务使用项目 Node。其他架构需提供该架构可执行的合格 Node 路径。

已安装 Codex CLI 时，运行 `npm run check:mcp:codex`；Windows 可通过 `RESUME_LIFE_CODEX_BIN` 指定 `codex.exe`。不需要 Inspector 的脚本单测可用 `npm test -- src/mcp/hosts-compatibility.test.ts`。

## 覆盖范围

| 场景 | 检查点 |
| --- | --- |
| 发现、错误与重连 | 两代协议发现授权工具，区分无效参数和不存在的记录，重启后读回结果。 |
| 写入与竞争 | 实际创建、预览、保存和同键重放；两个独立客户端写同一 revision 时只允许一个成功。 |
| PDF 与本地 OCR | 导出 PDF，分页读取并核对 SHA-256，分块上传并走本地 OCR，检查标记文本与同键重放。 |
| 持久任务 | 提交前取消无回执；执行进程中断后原键不重启；提交后取消仍能读取原结果。 |
| 协议回退 | SDK 探针检查旧协议握手与未声明 Tasks 时的普通调用回退，不计为额外 Host。 |

脚本使用正式入口 `scripts/mcp.mjs`，为每次运行创建独立配置、数据库和产物目录，结束后回收。报告包含平台、Node 与依赖版本、源码摘要、实际调用、回执和完整性检查。工具总数与权限以生成的 [能力契约](MCP-TOOLS.md) 为准；发现工具不等于逐一执行全部业务工具。

GitHub Actions 的 `MCP checks` 在 Windows/Linux 矩阵执行这些检查。Host 验证不代表完整 `check:release`，也不覆盖真实模型效果或远程 HTTP MCP。

## 保留的验证记录

2026-12-01 的 Inspector 报告对应提交 `e511aad71fdd9db4ab8dd1c0c99505e17909f5ac`，服务 1.7.0、数据库 v18。Windows/Linux 报告均为 `ok:true`，两代协议各发现 104 个只读工具，并通过上表的写入、PDF/OCR、取消和中断场景。

原始报告位于本机忽略目录 `.test-artifacts/mcp-20261201/`，不随 Git 分发。以下摘要用于识别历史报告；当前版本的兼容性以重新运行上述检查所得的报告为准：

| 报告 | SHA-256 |
| --- | --- |
| `ci-windows/ci-report.json` | `e1581b5890224aa4758e5a46d2df1acfefbd7033c596ae71992cd60ba810f9f3` |
| `ci-linux/ci-report.json` | `74dd42b3164ecb3c374a7bb6403acfa56f05f04908cdb3fb8dfa07afda2c3b19` |

Codex 的保留记录来自 2026-11-26 的 Windows 本机测试（CLI `0.171.0-alpha.13.2`、DB v15），覆盖只读与协作工具发现及工作流样例，不能替代 v18 的 Codex Host 验证。检索测量见 [MCP 检索基准](MCP-SEARCH-BENCHMARK.md)。

## Tasks 支持边界

服务不声明 `capabilities.tasks` 或 `extensions["io.modelcontextprotocol/tasks"]`。长操作通过普通工具 `start_mcp_job`、`get_mcp_job`、`list_mcp_jobs`、`get_mcp_job_result`、`cancel_mcp_job` 管理。

SDK requester 的即时调用回退已验证，但不构成 Tasks 生命周期支持。V1 实验性 Tasks 与 V2 扩展的能力声明、结果读取及取消协议不同；接入需要专门适配，并保持现有幂等回执、权限、取消和备份恢复语义。当前没有第二套任务队列或未实现接口的使用承诺。

协议参考：[V1 Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks)、[V2 Tasks](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html)、[扩展适配文档](https://modelcontextprotocol.github.io/ext-tasks/typescript/adapters-and-schemas.html)。
