# MCP Host 兼容性

本机 MCP 使用 stdio。Inspector CLI 覆盖 legacy（2025-11-25）和 modern（2026-07-28）协议。检查使用隔离配置和合成数据，不调用模型或修改用户的 Host 配置。

## 运行检查

在已安装项目依赖的原生系统目录执行；Windows 与 WSL 不共用 `node_modules`：

```sh
npm ci --prefix scripts/mcp-host-dependencies --ignore-scripts --no-audit --no-fund
npm run setup:ocr
npx playwright install chromium
npm run check:mcp:hosts
```

Linux 缺少浏览器系统库时，使用 `npx playwright install --with-deps chromium`。Inspector、验证 SDK 和 Windows/Linux x64 Node 的版本由[检查依赖清单](../scripts/mcp-host-dependencies/package.json)固定。其他架构可通过 `--inspector-node` 指定兼容的 Node 可执行文件。MCP 服务使用项目的 Node 环境。

已安装 Codex CLI 时，运行 `npm run check:mcp:codex`；Windows 可通过 `RESUME_LIFE_CODEX_BIN` 指定 `codex.exe`。不需要 Inspector 的脚本单测可用 `npm test -- src/mcp/hosts-compatibility.test.ts`。

## 覆盖范围

| 场景 | 检查点 |
| --- | --- |
| 发现、错误与重连 | 两代协议发现授权工具，区分无效参数和不存在的记录，重启后读回结果。 |
| 写入与竞争 | 实际创建、预览、保存和同键重放；两个独立客户端写同一 revision 时只允许一个成功。 |
| PDF 与本地 OCR | 导出 PDF，分页读取并核对 SHA-256，分块上传并走本地 OCR，检查标记文本与同键重放。 |
| 持久任务 | 提交前取消无回执；执行进程中断后原键不重启；提交后取消仍能读取原结果。 |
| 协议回退 | SDK 探针检查旧协议握手与未声明 Tasks 时的普通调用回退，不计为额外 Host。 |

GitHub Actions 的 `MCP checks` 在 Windows 和 Linux 上运行 Inspector 与 SDK 探针。工具和权限见 [MCP 能力契约](MCP-TOOLS.md)。

## Tasks 支持边界

服务不声明 `capabilities.tasks` 或 `extensions["io.modelcontextprotocol/tasks"]`。长操作通过普通工具 `start_mcp_job`、`get_mcp_job`、`list_mcp_jobs`、`get_mcp_job_result`、`cancel_mcp_job` 管理。

客户端未协商 Tasks 扩展时可使用普通工具调用。长任务用法见 [MCP 接入](MCP.md#持久任务和重连)。

协议参考：[V1 Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks)、[V2 Tasks](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html)、[扩展适配文档](https://modelcontextprotocol.github.io/ext-tasks/typescript/adapters-and-schemas.html)。
