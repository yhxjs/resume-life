# 贡献指南

感谢你为简历奕生（resume-life）贡献代码、测试或文档。

## 开发边界

- 项目面向本机单用户使用，提供单用户本地登录，不引入注册、多用户、租户体系、远程托管或自动发布服务。
- 使用 Node.js `24.21.0`，并保持 `package.json` 中的版本范围。
- 不提交真实简历、求职记录、数据库、上传头像、OCR 模型、API Key 或含个人信息的截图。
- 新增数据库写入优先放在 `src/lib` 领域模块；多表写入使用现有事务工具。
- LLM 调用使用 `@/lib/safe-llm`；用户内容作为不可信输入传递。
- 分页使用 `parsePaginationParams`；CLI 提示词只通过 stdin 传入。

## 本地准备

先使用自己的 Node 版本管理器准备 Node.js 24.21.0，并通过 `node --version` 确认。

```powershell
node --version
npm ci
npm run setup:ocr
npx playwright install chromium
```

POSIX shell：

```bash
npm ci
npm run setup:ocr
npx playwright install chromium
```

`npm ci` 会执行 picomatch 4.0.7 的固定哈希补丁，保留上游包身份与许可证。不要跳过安装脚本；若因本地配置跳过，先运行 `node scripts/patch-picomatch.mjs`，再执行 `npm run check:dependency-security`。未知版本或源文件漂移需要重新审查，不能跳过校验。

## 验证顺序

开发中先运行定向测试、lint 和类型检查：

```bash
npm test -- <changed-test-file>
npm run lint
npm run typecheck
```

发布前运行覆盖率和完整检查；`check:release` 已包含依赖审计、公开资产检查、全量单测、lint、类型检查、构建、构建追踪和 E2E，无须逐项重复执行：

```bash
npm run test:coverage
npm run check:page-coverage
npm run check:release
```

页面覆盖率按当前页面和布局计算，行覆盖率至少 80%，文件命中率至少 90%，关键入口必须命中。全量覆盖率要求行 85%、函数 78%、分支 77%。

完整检查需要 Chromium 和已准备的 OCR 语言包。PR 中填写实际执行的命令、平台和结果。

`audit:dependencies` 使用官方 npm 审计接口。生产依赖的门槛为 moderate，完整依赖的门槛为 high。限时例外和输出见[安全政策](SECURITY.md)。

提示词评测默认使用虚构数据和离线快照，例如 `npm run eval:prompts -- --suite=intro`；其他套件名称以 `--help` 为准。`npm run eval:vision` 默认生成合成图片与提示快照。两者不加 `--live` 就不调用模型。真实模型评测需要显式配置与人工启动，可能向选定服务发送输入并产生费用；发布验证不调用真实模型。

## 测试与文档维护

- 回归测试围绕可观察的结果：响应、持久数据、用户交互、冲突和取消。Mock 用于外部模型、网络或故障注入；核心校验与事务保留真实执行。
- 不用源码字符串、局部变量名、文件行数或整段中文文案证明行为正确。类型系统已保证的约束无需再用正则扫描；配置测试检查生效的范围、权限和门槛，不复制整个配置对象或固定 worker／分片数量。
- 架构与安全检查可以覆盖禁止依赖、受限请求解析和私有数据隔离；可执行的边界优先直接验证。API 路径、字段和错误码属于接口契约，不能当作实现细节删掉。
- 文档以当前代码、配置及可执行检查为准，说明用法、接口、限制和可复现的验证命令。
- 提示词测试检查实际输入、规则接线、输出协议与存储结果；不要逐字复制提示文案来证明模型遵守语义约束。语义质量由带审阅准则的评测判断，离线快照与合成模型只验证接线和协议。固定实验可以限定对照变量，但不应限制生产提示词的无关排版或普通用例数量。

## 提交变更

提交信息应说明行为变化和验证命令。保持变更聚焦，不降低覆盖率阈值、不删除真实后端契约测试，也不要用跳过测试掩盖失败。

## 拉取请求

请说明：变更动机、影响范围、脱敏后的复现步骤、运行环境、实际验证结果和已知限制。UI 变更只使用虚构数据截图；涉及隐私或安全问题时不要公开提交详情。
