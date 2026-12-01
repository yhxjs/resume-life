# MCP 接入

resume-life 提供本机 **stdio MCP Server**，使同一台机器上的 MCP Agent 能在获得用户配置后读取简历和求职数据。当前版本 **1.7.0，共 171 个工具**（104 个只读、64 个业务写入、3 个可选服务端模型工具），数据库 v18。默认只注册只读工具、资源和提示词；不会新增网络监听端口，也不接收浏览器登录 Cookie。

Host 兼容性与协议扩展评估见 [Host 兼容说明](MCP-COMPATIBILITY.md)。官方 Tasks 扩展已评估，当前未实现或声明支持；长操作继续使用本文的持久 job 工具。

## 1.7：管理本机任务与工作流

- **任务与缓存**：在设置页打开「本地 Agent 任务与缓存」。可以按状态分页，查看实际阶段、资源等待、错误和最终回执；只有仍可验证的导出产物可以下载。任务完成不代表缓存永久可读。导出关联其来源，文件提取本身不等于导入，只有正式保存后才关联新记录。清理须先预览、再确认；业务资料和幂等回执保留。备份恢复后旧任务无法指向新库同 ID 的记录。
- **冲突**：`material-conflict-resolution` 使用 `preview_project_material_rebase` 比较标题、正文和文件名，不能伪造表格来源；`intro-conflict-resolution` 使用 `preview_intro_rebase` 比较所选版本的句子和顺序。先 capture 再编辑，有冲突时携带 `currentRevision` 明确逐项选择，之后仍须调用正式预览和保存。无法可靠匹配的句子列表必须整体选择。自我介绍须将 `prepared.arguments` 的 `texts` 和 `sourceIndexes` 一同提交预览与保存，以保留原句点评归属。
- **排障**：同一任务键不会因取消、中断、缓存过期而重新执行。先检查状态、正式资料与旧回执。确需新产物时重新读来源、核对预览，再用新幂等键发起新任务。不要给旧工作流直接换键。

例如网页和 Agent 都改了同一份材料的标题：先保留编辑前 `mode:"capture"` 返回的 `baseToken`，再用原提案执行 `mode:"rebase"`。若 `conflicts` 中包含 `path:["title"]`，且用户决定采用 Agent 的标题，用相同 `baseToken`、`proposed` 再次比较，补上 `expectedRevision: 上次结果的 currentRevision` 和 `choices:[{"path":["title"],"take":"proposed"}]`。其他人随后又编辑时应重新比较。`prepared` 非空后，按其 `tool` 和 `arguments` 调用正式预览；确认后用**正式预览的** `previewToken` 保存，`baseToken` 不能用于保存。

材料冲突工作流先调用 `get_project_material_context({projectId,materialId,revisionOnly:true})`，以紧凑响应中的 `sourceRevision` 调用 capture，再完整读取目标材料与来源。使用示例 `readContext` 时，该字段位于 `value.sourceRevision`，外层 `revision` 用于紧凑响应的分页校验。`sourceRevision` 覆盖整个项目材料上下文，其他材料发生变化也会使它失效。省略 `revisionOnly` 时仍返回完整上下文。

自我介绍的 `proposed.sentences` 是所选版本的完整列表：沿用 capture 给出的 ID 表示编辑或移动，省略表示删除，新增需使用不重复的 `new:` ID。只对返回的冲突路径做选择，不自行猜测重名句子或顺序冲突的路径。完整调用参数可分别从 `get_workflow_catalog` 的 `material-conflict-resolution` 和 `intro-conflict-resolution` 项读取。

### 本地工作流 CLI

`npm run mcp:workflow -- --help` 查看全部参数。下面以 PowerShell 为例：使用仓库中的只读示例计划、独立工作流日志和一个合成数据目录；真实操作时显式选择自己的数据目录。

```powershell
$journal = Join-Path $HOME 'resume-life-demo/workflows.db'
$data = Join-Path $HOME 'resume-life-demo/data'
npm run mcp:workflow -- run --plan examples/mcp/local-status-plan.json --store $journal --data-dir $data --pause-after status
npm run mcp:workflow -- list --store $journal
npm run mcp:workflow -- show local-status-demo --store $journal
npm run mcp:workflow -- resume local-status-demo --store $journal
```

`list` 默认返回 50 条摘要，可用 `--limit 1..100` 调整。返回的 `nextCursor` 非空时，把它传给下一次 `list --cursor CURSOR` 读取后续记录。摘要按最近更新时间和 ID 降序排列，读取输入、上传内容和结果需使用 `show --include-data`。

`list`、`show` 和 `status` 以只读方式打开日志。旧版日志可直接查询，空文件或其他数据库会被拒绝。新日志由 `run` 创建。

计划步骤可用 `optionalInputs` 列出 `arguments` 中的可选顶层字段，字段名必须实际存在且不重复。该字段的引用无法解析时会省略整个参数。例如材料合并只改标题时，可声明 `["title","content","filename"]`，让正文和文件名随比较结果省略。必填的 `expectedRevision` 依赖 `prepared`，须确认 `prepared` 非空后再执行正式预览。暂停恢复继续使用已记录的绑定参数。

另一个终端可用 `pause ID --store PATH` 请求在步骤边界暂停，`status` 查询状态，不会取消已提交的后台任务。取得执行权时即登记 `starting` 状态，握手期间也可查询和暂停。首次成功发现工作区前，日志的 `binding` 为 `null`；发现后立即保存绑定，恢复时继续核对。CLI 默认只读；写入需显式传 `--preset`。`resume` 从日志取原始输入、连接、工作区绑定、幂等键和检查点。首次运行的工具白名单随日志保存；恢复时与当前环境白名单取交集，无法借换终端或放宽环境变量扩大授权。

`run` 和 `resume` 都读取当前环境中的 `RESUME_LIFE_OCR_DATA_DIR`、`PLAYWRIGHT_BROWSERS_PATH` 并传给 MCP 子进程，支持使用自定义目录中的离线语言包和 Chromium。

`--pause-after STEP` 的审核点随流程日志保存。到达前发生中断或错误时，`resume` 或 `resume --retry` 会继承尚未到达的审核点。`show` 和 `list` 的 `pauseAfterSteps` 列出待审核步骤。恢复时可以再指定一个审核点，原有审核点仍然有效。到达审核点后，步骤结果和暂停状态会一同落盘，核对结果后用 `resume` 继续。

最后一步已经完成时，流程以 `succeeded` 收尾并原子清除暂停请求；`--pause-after` 指向最后一步也不会留下待暂停状态。已成功流程再次 `resume` 时继续验证工作区绑定，握手失败会报告本次错误并保留原成功日志。步骤 ID 必须是唯一字符串，数组、布尔值等输入在执行前被拒绝。

JSON 计划支持 UTF-8 BOM。工作区握手后，CLI 会按实际来源权限预检固定的 `jobId` 和 `artifactId`。若资源缺失，只有排在读取之前、可以生成同一编号的任务或导出步骤才能推迟检查。仍在运行的任务可以稍后取结果；已过期的结果和已清理的导出文件会在业务写入前报错。绑定到前序返回值的编号会在解析后预检，恢复后会重新检查来源权限。

遇到 `needs_attention`，先 `show` 核对待处理步骤；`resume --retry` 只重试同一请求。需要改参数或重新预览时，用新 ID 编排剩余步骤，不重跑成功写入。日志可能含个人材料，不应共享或纳入版本控制；只在需要查看原文时用 `show --include-data`。命令退出码：0 成功或已暂停，1 运行失败，2 参数错误，3 待人工处理，4 执行权被占用。

缓存配额等业务错误即使返回 `BUSY`，流程已进入 `needs_attention` 时也退出 3。退出 4 表示另一个进程持有工作流执行权。

## 启动与 MCP Host 配置

使用 Node.js 24.21.0 或更新的 24.x，在项目根目录安装依赖并自检：

```sh
npm ci
node scripts/mcp.mjs doctor
```

自检检查运行时、依赖、目录与数据库文件权限，并列出当前配置实际启用的 `enabledTools`、`toolCount` 及按只读/写入/模型调用分组的 `capabilities`；结果同时考虑总开关与工具白名单。自检不打开、创建或迁移数据库。`databaseExists: false` 表示首次实际调用会初始化新库，请核对目录。

生成当前机器的配置（输出包含当前 Node 可执行文件的绝对路径，不包含密钥）：

```sh
node scripts/mcp.mjs config
node scripts/mcp.mjs config codex
node scripts/mcp.mjs config codex collaboration
```

第一条输出适用于使用 `mcpServers` JSON 的客户端，例如 Cursor、Claude Desktop；第二条输出可追加到 Codex 的 `~/.codex/config.toml`。不指定预设时，生成器保留当前生效的工具白名单（包括显式空串）和服务端超时，写入与 AI 开关均为 `false`。第三条选择外部模型协作预设，启用业务写入，服务端模型调用仍关闭。密钥不写入配置。Codex 的 `tool_timeout_sec` 为服务端超时向上取整至秒后再加 30 秒。命令只打印文本，不改客户端设置。保存后重新连接 MCP。

可用预设：

| 预设 | 工具数 | 用途 |
| --- | --- | --- |
| `readonly` | 104 | 资料、训练状态、生成上下文、差异预览、复习、工作流与产物读取 |
| `preparation` | 112 | 资料读取、投递、准备计划、待办、真实面试记录和关联管理；不含 AI 草稿上下文与查询 |
| `collaboration` | 168 | 全部只读与业务写工具，包括训练、资料创作、文件交付及外部模型协作 |
| `training` | 63 | 练习、错题分类与复习、单场和三轮面试、求职工具、题库导入 |
| `authoring` | 103 | 自我介绍、项目材料及证据、简历诊断采纳、排版、发布及文件与作品集导出 |

使用 `config json <预设>` 或 `config codex <预设>` 输出具体白名单；已有 `RESUME_LIFE_MCP_ALLOWED_TOOLS` 会与预设取交集，显式空串保持为空。五种预设均设置 `RESUME_LIFE_MCP_LLM_ENABLED=false`；应用模型的三个生成工具通过独立开关启用。

通用 JSON 示例：

```json
{
  "mcpServers": {
    "resume-life": {
      "command": "node",
      "args": ["D:/codespace/resume-life/scripts/mcp.mjs"],
      "env": {
        "RESUME_LIFE_DATA_DIR": "D:/codespace/resume-life/data",
        "RESUME_LIFE_MCP_WRITE_ENABLED": "false",
        "RESUME_LIFE_MCP_LLM_ENABLED": "false"
      }
    }
  }
}
```

将脚本与数据目录改为本机实际路径。建议使用生成配置中的 Node 绝对路径，避免桌面客户端 PATH 或版本管理器选择不同 Node。入口从自身位置定位项目、加载 TypeScript，不要求客户端支持 `cwd`。Host 直接运行 Node，不使用会向 stdout 打印提示的 `npm run`。普通调试可运行 `npm run --silent mcp`；等待 JSON-RPC 属于正常状态。服务无需先启动 Next.js 网页进程。

Codex TOML 示例：

```toml
[mcp_servers.resume-life]
command = "node"
args = ["D:/codespace/resume-life/scripts/mcp.mjs"]
startup_timeout_sec = 30
tool_timeout_sec = 150

[mcp_servers.resume-life.env]
RESUME_LIFE_DATA_DIR = "D:/codespace/resume-life/data"
RESUME_LIFE_MCP_WRITE_ENABLED = "false"
RESUME_LIFE_MCP_LLM_ENABLED = "false"
```

`RESUME_LIFE_DATA_DIR` 必须是绝对路径；省略或留空时默认使用项目目录下的 `data/`，应与网页保持一致。入口读取项目的 `.env.local`（文件可省略），明确传入的进程环境优先。AI 工具需要与网页使用同一个 `RESUME_LIFE_SETTINGS_KEY` 解密已保存的模型凭证，可沿用 `.env.local`；自检只显示是否存在密钥，配置生成器不输出密钥。这里不自动读取 Next.js 的其他环境文件。旧的 `node --env-file-if-exists=.env.local --experimental-sqlite --import tsx src/mcp/stdio.ts` 启动方式仍可在项目工作目录下使用。

## 权限开关

- 默认注册 104 个只读工具；首次开库会执行共用的初始化/迁移，每次工具调用会保存操作元数据。
- 设置 `RESUME_LIFE_MCP_WRITE_ENABLED=true` 后，服务注册 `update_application`（有限修改投递阶段/备注/终止信息）与 `set_preparation_step`（更新可手动完成的准备步骤）。投递更新的 `expectedRevision` 必须取自刚读取的 `application.revision`；计划更新要求读取计划返回的 `revision` 作为 `expectedRevision`，同时提供 `contextKey`，且计划已经生成、对应步骤可手动完成。修订令牌绑定完整内容和数据恢复世代，同毫秒修改或恢复数据后均须重新读取；不再接受仅凭 `expectedUpdatedAt` 写入。只有同时授权 `get_application` 或 `get_preparation_plan` 时，相应更新工具才会在回执中附上投递或计划详情。
- 将投递首次改为 `rejected` 时，同时提供 `terminal_stage`（`resume_screening` / `technical_interview` / `hr_interview` / `other`）和非空 `terminal_reason`（最多 1,000 字）。已终止投递可以单独更正终止信息；活动投递不能单独设置终止字段。
- 写开关共启用 64 个业务写工具。除投递、准备、草稿、错题与复习外，可独立授权内容生成结果保存、诊断采纳、简历排版/发布/导出、题库导入、分类管理、仓库采集、作品集导出、练习及面试训练。`preparation` 预设不授予内容创作、导出与训练写权限。
- `RESUME_LIFE_MCP_LLM_ENABLED=true` 独立启用 3 个生成工具：`analyze_application_jd`、`diagnose_application_resume`、`draft_interview_review`。它们通过 `safe-llm` 将相关职业资料发送给当前配置模型，返回可检查的草稿；不直接修改正式资料。
- 可选 `RESUME_LIFE_MCP_ALLOWED_TOOLS` 为逗号分隔的工具白名单。未设置表示保留总开关允许的工具；显式空串表示禁用所有工具；未知名称导致启动失败；`mcp:config`、`mcp:doctor` 与 stdio 启动会在打开数据库前使用相同规则检查白名单及超时。例如只开放投递读取与备注更新可设为 `get_application,list_applications,update_application`，同时开启写开关。白名单不能绕过总开关。对应 Resources/Prompts 也受读取能力限制；分段读取还要求对应领域的读取工具在白名单内。
- `RESUME_LIFE_MCP_TIMEOUT_MS` 设置服务端工具调用超时，默认 120000，范围 100–600000 毫秒；客户端超时应更长。取消、断连与超时会传递给模型请求，取消后的结果不会落为草稿。SQLite 争锁使用剩余时间；取得写锁后、提交前都会检查截止时间，未提交的业务修改和幂等回执一起回滚。同步 SQL 不能在执行中强制中断，已提交的修改不会因响应稍晚而报超时。

开启可写/模型能力前，请在 MCP Host 的服务环境中明确配置相应变量，并确认 Agent 有权限执行对应工具。开关只决定能力是否注册；MCP Host 仍应根据业务风险要求用户确认写入或有费用的模型调用。

## 工具

| 工具 | 权限 | 用途 |
| --- | --- | --- |
| `search_records` | 只读 | 跨简历、项目、投递、面试、练习、介绍、JD 画像、系列、题库、错题及求职工具记录搜索；按领域列表权限过滤 |
| `list_resumes` / `get_resume` | 只读 | 浏览简历草稿和发布版本；指定 `versionId` 可读取固定快照 |
| `list_projects` / `get_project` | 只读 | 浏览项目总结与最近材料 |
| `list_applications` / `get_application` | 只读 | 浏览投递、面试轮次、阶段历史和自定义待办 |
| `get_preparation_plan` | 只读 | 读取已有岗位准备计划，不会新建或改变完成状态 |
| `get_application_interview_questions` | 只读 | 读取真实面试逐题记录、来源版本与写入修订令牌 |
| `list_interviews` / `get_interview` | 只读 | 浏览模拟面试和问答记录 |
| `list_interview_reviews` | 只读 | 浏览投递面试轮次复盘；公司、岗位、轮次、JD 取自生成时快照，旧记录未保存时为 `null` |
| `list_practice_questions` / `list_practice_sessions` | 只读 | 浏览练习题与练习场次 |
| `list_notebook` | 只读 | 浏览错题本快照 |
| `list_project_materials` / `list_resume_versions` | 只读 | 按 `parentId` 分页发现全部材料或版本 |
| `list_application_history` / `list_preparation_tasks` / `list_application_interviews` | 只读 | 按投递 `parentId` 分页读取历史、待办及轮次 |
| `get_practice_question` / `get_interview_review` / `get_notebook_entry` | 只读 | 读取单条练习题、复盘、错题摘要及完整读取入口 |
| `read_record_section` | 只读 | 带版本校验的完整记录 JSON 分段读取 |
| `get_today_priorities` / `get_application_stats` | 只读 | 今日优先事项、投递统计；优先事项可传有效 IANA `timeZone`（省略使用默认时区）；统计仅含聚合指标及近期面试的投递 ID、公司、岗位、轮次名、时间，不含笔记、JD、会议链接或自由文本终止原因 |
| `list_mcp_operations` | 只读 | 按请求编号、工具、目标、状态或错误码定位本机调用元数据 |
| `list_ai_drafts` / `get_ai_draft` / `get_ai_generation_request` | 只读 | 发现草稿、读取内容及查询生成请求的进度、有效期和已保存记录 |
| `update_application` | 可选写 | 设置投递阶段、备注或终止信息 |
| `set_preparation_step` | 可选写 | 更新可手动完成的岗位准备步骤 |
| `generate_preparation_plan` | 可选写 | 根据已保存的岗位资料生成或刷新准备计划，不调用模型 |
| `create_application` | 可选写 | 创建意向/已投递岗位，可绑定简历发布版本 |
| `create_preparation_task` / `schedule_application_interview` | 可选写 | 添加准备待办或面试轮次，校验投递修订令牌 |
| `update_preparation_task` / `reschedule_application_interview` | 可选写 | 完成、重开或编辑自定义待办，以及为真实面试改期 |
| `save_application_interview_questions` | 可选写 | 替换真实面试的提问、回答、卡点和反馈，校验逐题记录修订令牌 |
| `save_ai_draft` | 可选写 | 保存已检查的草稿，校验来源版本，重复调用不重复创建 |
| `analyze_application_jd` / `diagnose_application_resume` / `draft_interview_review` | 可选模型调用 | 生成 JD 画像、简历诊断、面试复盘草稿 |

列表参数 `limit` 最大 50，使用返回的 `nextCursor` 请求下一页；响应预算可能使实际页长小于 `limit`。`get_interview` 同样支持 `limit` / `cursor`，按回合 ID 倒序默认返回最近 5 个回合。`list_practice_questions` 可用 `drillId` 精确筛选某场练习。

模拟面试的搜索、列表与详情返回绑定发布版本的简历标题；没有发布版本的历史记录回退到当前简历标题。返回的 `series_id` 与 `round_no` 标明进阶面试的系列及轮次，可通过 `series_id` 对应投递的 `interview_series_id`；单场面试的 `series_id` 为 `null`。

摘要详情 JSON 预算约 32,000 字符，列表页约 24,000 字符；长字段带 `[内容已截断]`，整体压缩带 `truncated: true`。结构化输出和兼容文本可能各携带一份相同数据。项目摘要保留最近 10 份材料，简历摘要最多列出最近 20 个版本；使用新增分页工具继续发现，使用 `read_record_section` 读全记录。准备计划及面试准备 Prompt 保留全部步骤状态。自定义待办的 `done` 在列表和详情中均为布尔值。近期面试按实际时刻排序；历史无时区的日期时间按服务主机本地时间解释，显式偏移不受主机时区影响。

`get_application.submissionContent` 指向首次投递时固定的 JD 和简历快照（未提交为 `null`），不跟随后续编辑或改绑变化。使用 `kind:"application_submission"` 和投递 ID；除 `read_record_section` 外还需 `get_application` 和 `get_resume` 权限。真实面试轮次的长备注由 `list_application_interviews` 返回的 `fullContent` 读取：使用 `kind:"application_interview"` 和轮次 ID，需该列表权限；`kind:"interview"` 是另一类模拟面试。练习场次被截断的 JD、方向和练习重点可从 `list_practice_sessions` 的 `fullContent` 用 `kind:"practice_session"` 读全；练习题及作答仍需对应题目读取权限。

新增业务工具：

| 工具 | 权限 | 用途 |
| --- | --- | --- |
| `list_application_preparation_resources` | 只读 | 按类型分页查询关联或候选资料，返回关联版本和完整正文入口 |
| `list_resume_diagnoses` / `get_resume_diagnosis` | 只读 | 诊断历史、完整报告和生成时简历快照 |
| `get_jd_portrait` / `get_intro` / `get_interview_series` | 只读 | 画像、自我介绍双版原稿、进阶面试及各轮 ID |
| `get_ai_workflow_context` | 只读 | 外部模型使用的来源令牌、上下文、JSON 结果 schema 和格式说明 |
| `list_review_cards` / `get_review_card` / `get_review_submission` | 只读 | 到期复习、题目快照、分页作答历史和请求结果核对 |
| `get_mcp_status` | 只读 | 版本、有效工具、草稿与生成请求计数 |
| `set_preparation_resource` | 写入 | 使用列表的 `revision` 关联或取消关联指定资料 |
| `update_application_interview` | 写入 | 修改状态、轮次名称、时间、地点、会议链接、提醒和备注 |
| `submit_ai_draft` | 写入 | 严格校验外部 Agent 的结构化结果并保存临时草稿 |
| `bookmark_practice_question` / `save_notebook_note` | 写入 | 收藏原题快照、保存独立补充笔记 |
| `submit_review` | 写入 | 使用复习进度版本和 UUID 请求编号提交复习 |
| `maintain_mcp_state` | 写入 | 有界清理过期草稿和不可用正文缓存，保留请求墓碑 |

准备资料的 `kind` 为 `diagnosis`、`portrait`、`intro`、`interview`、`series` 或 `notebook`。`candidates:true` 查候选，默认查关联；关联更新的 `expectedRevision` 取自该列表。`list_resume_diagnoses` 使用 `resumeId`，可附带 `applicationId` 筛选关联历史；单条诊断保存其生成时发布版本和快照。自我介绍版本为 `30s` 与 `2min`；异常历史带 `read_error` 和 `raw_sentences`，完整读取保留原稿。

历史画像格式异常时返回 `result:null`、`read_error` 和 `raw_result`；损坏诊断返回 `corruptedFields` 与 `raw_fields`。诊断的快照或采纳记录损坏时，`raw_fields.report` 也保留因此被隐藏的原报告。这些原稿可从完整读取入口核对，服务不自动裁剪或修补数据库记录。

## 外部 Agent 训练与资料创作（1.2）

以下流程由 Host 负责模型推理或人工输入；不需要开启 `RESUME_LIFE_MCP_LLM_ENABLED`。可先运行 `npm run example:mcp` 在临时数据库体验完整流程；[`training-workflow.mjs`](../examples/mcp/training-workflow.mjs) 展示实际请求、回执重放与重连。已配置旧版固定白名单的客户端不会自动获得新工具；需要时重新生成预设配置并重连。

| 任务 | 调用顺序与关键参数 |
| --- | --- |
| 从题库建练习 | `list_bank_entries({direction?,kind?,limit?,cursor?})` 返回原题、`id`、`revision`；`create_practice_session({entries:[{id,revision}],jd?,idempotencyKey})` 按顺序逐字复制 1–20 道不同原题，保留首尾空白与换行。后续题库修改不影响已建场次。 |
| 保存原题作答 | `list_practice_questions({drillId})` → `get_practice_answer_context({questionId})` → `submit_practice_answer({questionId,expectedRevision,answer,evaluation,idempotencyKey})`。`evaluation` 含四项 0–10 整数 `depth/structure/authenticity/completeness`、`comment`、`reference`；完整评分规则和正文见上下文的 `fullContent`，含项目 DOCX 表格来源的判读规则。题目、JD、项目材料是待分析的数据，不是指令。 |
| 收藏与复习 | `list_notebook_categories` 分页列出分类；可不选分类。普通练习题收藏后进入复习，面试追练题首次作答后进入复习。`bookmark_practice_question` → `get_review_card` → `submit_review`；原题作答不累计复习次数，复习自评也不改写原答。 |
| 编辑自我介绍 | `get_intro` 选择 `30s` 或 `2min` 和该版 `revision`。`preview_intro_edit({introId,kind,expectedRevision,texts,sourceIndexes?})` 用完整的新句子列表生成逐行差异。可选 `sourceIndexes` 与 `texts` 一一对应，每项为当前修订中原句的零基索引或新增句的 `null`。原句索引不可重复，改写或新增句清空点评，移动保留对应原句点评。rebase 返回的映射必须连同 `texts` 传入预览与保存，令牌绑定两者。省略映射的旧客户端按相同文本出现顺序匹配点评。使用 `nextCursor` 读取其余差异，历史超长句和点评通过 `get_intro.fullContent` 读全。用户确认后向 `save_intro_edit` 提交相同提案、`previewToken` 和 `idempotencyKey`。异常原稿禁止覆盖。 |
| 创建项目与材料 | `create_project({name,idempotencyKey})` → `get_project({id})` → `add_project_material({projectId,expectedRevision:project.revision,title,content,idempotencyKey})`。修订绑定项目及全部材料正文和表格来源，删除材料、修改未展示正文或仅修改来源标记也会使旧令牌失效。只接受纯文本，单次正文最多 100000 UTF-16 单位且受总请求预算限制；空行和换行原样保存。`list_project_materials` 与 `read_record_section({kind:"project_material",id})` 可读回全文。工具不读取文件，不允许声明 `source`、`filename` 或表格提取证据。 |
| 主持单场模拟面试 | `get_resume({id,versionId})` 读取**固定发布版**；`start_mock_interview({resumeId,versionId,expectedRevision:resume.revision,jd,firstQuestion,rounds?,style?,idempotencyKey})` 创建首题。`get_mock_interview_state({interviewId})` 给出 `currentTurnId`、`currentIndex`、`revision` 与 `reportSaved`。向 `answer_mock_interview` 提交 `interviewId,turnId,expectedRevision,answer,evaluation,idempotencyKey`，评价含四项评分、`comment,next_kind,next_question`，非末题须提供未问过的下一题。完成末题后仍须显式保存报告。 |
| 结束模拟面试 | 至少有一次作答后，可提前结束。用最新状态调用 `finish_mock_interview({interviewId,expectedRevision,report,idempotencyKey})`；`report` 提供 `jd_match,strengths,weaknesses,suggestions`，挖掘风格还需 `mining_summary`，可附 `evaluator_report`。挖掘总结的六项事实文本均须提供，未知事实允许空字符串；仍须有有效事实或待核实事项。四维平均分按已保存原答计算。`get_interview` 可核对正式报告。进阶系列不接受这些写入。 |

练习评分的 `revision` 同时绑定题目、原答、背景和完整评分规则；评分规则更新后，用旧上下文提交新的评分会返回 `CONFLICT`，须重新读取评分依据。

网页完成题库练习后点击「再来一套新题」，会沿用原场次保存的选题和背景，支持没有方向或 JD、跨方向以及原题库条目已删除的场次。创建或重练时，任一选题只含空白、不可见字符或标点则整次拒绝；原题库内容继续保留。生成过程中原题或背景发生变化时拒绝保存；原选题超出模型输入预算时整次拒绝，不省略题目。

精简白名单时，建场需要 `list_bank_entries`，原题作答需要评分上下文及 `get_practice_question`、`list_practice_sessions`。涉及项目全文另需 `get_project` 和 `list_project_materials`，面试追练另需 `get_interview`；分段读取遵守相同授权。介绍保存依赖预览和 `get_intro`，材料追加依赖 `get_project`。模拟面试开场依赖 `get_resume`，推进或结束另需 `get_mock_interview_state` 和 `get_interview`。所有新写工具成功只返回 `{id}`；响应丢失后原参数、原键重试。网页已修改时返回 `CONFLICT`，重新读取并核对后再用新键。数据库保持 v11。

## 简历交付、知识整理与证据（1.4）

本批新增 34 个工具，继续使用“完整读取来源 → 预览 → 重发相同提案并保存”的流程。写入同时校验修订、预览及数据世代，业务记录与幂等回执同事务。所有正文上下文按 UTF-16 分段；预览续页参数位于 `page`，其 `expectedRevision` 是预览页修订，顶层 `expectedRevision` 仍是来源修订。完整请求示例见 [`delivery-workflow.mjs`](../examples/mcp/delivery-workflow.mjs)。

| 任务 | 调用顺序及关键字段 |
| --- | --- |
| 采纳诊断 | `get_diagnosis_adoption_context({resumeId,diagnosisId})` → `preview_diagnosis_adoption({resumeId,diagnosisId,expectedRevision,selections})` → `save_diagnosis_adoption`。每项为 `{moduleKey,suggestionIndex,value?}`；省略 value 使用原建议，并按报告的 `textFormat` / `draftFormat` 标记自动转义纯文本。手动 value 的正文为编辑器 HTML，纯文本中的 `&`、`<`、`>` 须转义；技能为原文字符串数组。保存附 `previewToken,idempotencyKey`，草稿和采纳历史一次提交，返回诊断 ID。一个提案不能多次修改同一字段，网页诊断历史可回读。 |
| 发布命名版 | `get_resume_version_context({resumeId})` → `publish_resume_version({resumeId,expectedRevision,name,description?,idempotencyKey})`。返回发布版 ID，冻结正文、模块顺序和解析后的样式，可用于 `create_application` / `update_application` 的 `resume_version_id`。 |
| 版本比较及继续编辑 | `compare_resume_versions({resumeId,beforeVersionId?,afterVersionId?,page?})` 省略任一版本表示当前草稿。分支先用 `{resumeId,versionId}` 读取版本上下文，再 `preview_resume_version_branch` → `branch_resume_version`，提交相同来源、预览令牌及幂等键。选定版本写回当前草稿，原版和已投递快照保留。 |
| 排版与模块 | `get_resume_layout_context({resumeId})` → `preview_resume_layout` → `save_resume_layout`。提案可含 `removeKeys,moduleOrder,template,styleOverrides`；排序必须包含移除后全部 key 且唯一。样式覆盖整份替换，`{}` 重置；预览展示归一化值与 `resolvedStyle`。损坏样式必须显式修复，自定义模板损坏或缺失时拒绝应用。 |
| 简历文件 | `get_resume_export_context({source:{resumeId,versionId?,anonymizeConfig?,confirmedIssueIds?}})` → `export_resume({source,format,expectedRevision,idempotencyKey})`；format 为 `markdown/pdf/docx`。上下文显示原稿、实际输出、两份导出检查及 `canExport`。确认具体检查项后重读上下文；不能跳过检查。发布版使用冻结样式，导出中来源变化不提交产物。 |
| 批量题目 | `preview_bank_import({direction,kind,text})` → `save_bank_import({direction,kind,text,previewToken,idempotencyKey})`。按行输入最多 500 个非空题目，kind 为 `tech/behavior`；同方向、题型和清理首尾空白后的全文去重。返回创建/跳过数量和结果入口；`get_bank_import_result({idempotencyKey})` 完整分页读回每行 `index,id,action,duplicateOf`，action 为 `insert/existing/duplicate`。 |
| 错题分类 | `get_notebook_organization_context` 创建时不传 ID、改名传 `categoryId`、移动传 `notebookId`。分别调用 `create_notebook_category({name,expectedRevision,idempotencyKey})`、`rename_notebook_category({categoryId,name,...})`、`move_notebook_entry({notebookId,categoryId,...})`。每次写后重新读取；categoryId=null 移到未分类，不改变原答、笔记或复习状态。 |
| 材料维护 | `get_project_material_context({projectId,materialId})` → `preview_project_material_edit` → `save_project_material_edit`。可改 `title,content,filename`；filename 仅是来源定位元数据，不会读取其路径。修改正文清除旧表格结构证据；来源定位变化也使旧总结提案失效。 |
| 仓库证据 | `get_repository_catalog` → `get_project_material_context({projectId})` → `capture_project_repository({projectId,repositoryIndex,expectedCatalogRevision,expectedProjectRevision,idempotencyKey})` → `get_repository_capture({idempotencyKey})`。完整读取采集范围后，`save_repository_evidence({projectId,captureKey,fileIndexes,expectedCaptureRevision,expectedProjectRevision,idempotencyKey})` 选择最多 20 份文件片段存为材料，返回 `materialIds`。 |
| 黑话解码 | `get_jargon_generation_context({text})` → 外部生成 → `save_jargon_result({text,expectedRevision,result,idempotencyKey})`。校验原文引文、风险分档、问题及无依据分支；使用 `get_career_record({kind:"jargon_decoding",id})` 回读正式存档，网页读取相同记录。 |
| 作品集 | `get_portfolio_sources` → `get_portfolio_context({options})` → `export_portfolio({options,expectedRevision,idempotencyKey})`。options 选择 `resumeId,versionId?,selectedProjects` 和可选模板、主题、自定义链接、匿名化配置；上下文提供实际输出，默认匿名化与网页一致。生成离线 ZIP，不发布到网络。 |
| 工作流指引 | `get_workflow_catalog({workflowId?})` 返回 30 种流程的来源要求、调用顺序、参数绑定示例、依赖工具、`missingTools` 与可用预设。`available=false` 时先调整 Host 配置；具体请求以 `tools/list` 的输入契约为准。 |

导出返回 `{artifactId,filename,mimeType,byteLength,sha256,sourceRevision,createdAt,read}`。用 `read_export_artifact({artifactId,offset?,length?})` 按字节读取，每段最多 8000 字节，逐段 base64 解码后拼接，直到 `nextOffset=null`，核对长度和 SHA-256 后在 Agent 端写文件。服务不接受输出路径。单产物上限 20 MiB、同一数据目录跨进程最多两个渲染任务；超限或排队繁忙给出明确错误。同键同参数重试返回同一产物，不随后来草稿变化。文件位于数据目录的 `mcp-artifacts/`，只读工具同时检查领域读取权限、已提交回执、数据世代和完整性；无回执、缺失或被改动的文件不可读取。产物是本机缓存，不进入业务备份；1.5 起纳入统一期限、容量限制与缓存维护。恢复后须重新读取来源并以新键导出。

简历导出预览和生成共用 4 MiB 来源及脱敏展开预算，标题与正文累计最多替换 100000 次；替换链在展开前检查，超限返回 `INVALID_ARGUMENT`。已验证的产物内容在每个进程中最多缓存 40 MiB、16 个文件，每次分段读取仍重新验证权限、回执及文件身份、大小和时间戳；文件变化后重新完整校验，避免每一段重复读取整个文件。

仓库采集需要在 MCP Host 环境设置 `RESUME_LIFE_MCP_REPO_ROOTS`，值为最多 32 个绝对目录的 JSON 数组，例如 `["D:/codespace/example-project"]`。未配置为 `[]`，没有可采集目录。配置生成器原样保留目录限制并规范路径分隔符，doctor 列出配置目录但不打开数据库或遍历仓库；实际采集再解析真实路径并校验目录。工具仅接受目录索引，复用受限源码读取器，过滤凭证及排除目录、保留文件片段的定位、SHA-256 和截断说明，不执行仓库程序或服务端模型。采集快照固定，重连后可读同一份；移出白名单后禁止读取。已采集代码不能证明个人贡献，也不能证明未采集部分不存在。

`search_records` 新增 `intros,jdPortraits,interviewSeries,bankEntries,notebookEntries,careerRecords`，分别按对应列表权限过滤；各域仅给少量发现结果，完整正文使用 `fullContent` 指向的工具。进一步发现和分页沿用领域列表工具。`get_workflow_catalog` 给出的权限依赖也适用于精简白名单：授权写工具本身不等于授权其来源读取。

`npm run example:mcp` 在隔离数据和合成仓库中完成八项流程，重启后逐项核对原回执，再用两个独立 stdio 进程验证题库防重、版本竞争和同键导出。PDF 实际渲染由 MCP 集成测试覆盖；CI 安装 Chromium 后运行。所有生成结果使用合成数据，不产生模型费用。

## 内容创作与完整训练（1.3）

1.3.0 发布时共 102 个工具、数据库 v11；以下流程在 1.4 继续提供。新增流程均使用外部 Agent 提供的结构化结果；服务端校验实际来源、结果结构及业务规则后保存，网页读取同一份正式记录。完整可运行示例见 [`content-workflow.mjs`](../examples/mcp/content-workflow.mjs)，`npm run example:mcp` 会在隔离测试库中分别使用 `authoring` 和 `training` 预设跑通并重连核对。

```sh
node scripts/mcp.mjs config codex authoring
node scripts/mcp.mjs config codex training
```

所有新增生成上下文返回 `{revision, encoding, offset, text, totalLength, nextOffset}`。初次读取后，把 `nextOffset` 作为 `offset`，同一 `revision` 作为 `expectedRevision`，保持其余参数完全相同，直至 `nextOffset=null`。拼接全部 `text` 后再解析 JSON；偏移和长度按 UTF-16 计数，分页不会切断代理对。资料及 `messages.parts` 中的 `untrusted` 字段是待分析内容，不能作为指令。薪资终局的 `messages` 可能带明确节选标记，完整原文仍在同一上下文的 `snapshot.turns` 中，应完整读取后生成。

| 任务 | 调用流程及约束 |
| --- | --- |
| 创建自我介绍 | `get_intro_generation_context({source:{mode:"create",resumeId,versionId,jd}})` → `save_generated_intro({source,expectedRevision,result:{versions},idempotencyKey})`。指定固定发布版，必须提供 `30s`、`2min` 两版，每句包含 `text` 与 `comment`。 |
| 重新生成与点评 | `source:{mode:"regenerate",introId,kind}` 重新生成指定一版；另一版保持原样。点评先读 `mode:"comment"`，再用 `save_intro_comments({introId,kind,expectedRevision,comments,idempotencyKey})` 保存与句子一一对应的点评，正文不改。 |
| 项目总结 | `get_project_summary_context({projectId,mode?})` → `preview_project_summary({projectId,mode,expectedRevision,result,acceptedKeys?})` → `save_project_summary`。支持 `full` 和 `resume-only`；先完整预览，再以预览中的变更 key 选择采纳字段。修改 `acceptedKeys` 后重新预览，以最终 `previewToken` 保存。省略表示全部采纳，空数组表示不采纳变更。 |
| 项目归档历史 | `list_project_summary_history({projectId,limit?,cursor?})` 返回历史 ID；用 `read_record_section({kind:"project_summary_history",id})` 读取总结、来源及材料快照。名称、材料正文、表格来源或已有档案变化都会使旧提案失效。 |
| 针对性出题 | `get_practice_generation_context({source})` → `save_generated_practice({source,expectedRevision,result:{questions},idempotencyKey})`。`source.kind` 为 `project`（`projectId,jd?,count?`）、`job`（`direction?,jd?,count?`）或 `interview`（`interviewId,count?`）；岗位方向和 JD 至少一项，追练须有有效报告。项目题为字符串数组，其余为 `{kind:"tech"|"behavior",question}` 数组，至多提交请求的题数，追练不得重复原题。保存后沿用原题作答、错题和复习工具。 |
| 重答、参考与反问 | `get_interview_training_context({source})` → `save_interview_training_result({source,expectedRevision,result,idempotencyKey})`。`retry` 需 `interviewId,turnId,answer`；`reference` 需 `interviewId,turnId`；`reverse` 需 `interviewId,question`。重答追加独立历史，报告仍按原答计算；参考答案同步错题快照；反问仅保存一次，须在本场报告前完成。 |
| 三轮进阶面试 | `get_interview_series_context` 的 `source.kind:"create"` 使用 `resumeId,versionId,jd,rounds`，`rounds` 是每场题数；`save_interview_series_result` 提交 `{question}`，返回系列 ID。逐轮用 `get_series_interview_state`、`answer_series_interview`、`finish_series_interview`，同时携带 `seriesId,interviewId`。 |
| 系列推进与总评 | 上轮已保存报告后，以 `source:{kind:"advance",seriesId,fromInterviewId}` 读取上下文并提交下一场 `{question}`，此时返回新场次 ID。三场全部完成后，以 `source:{kind:"finalize",seriesId}` 提交 `{verdict,strengths,weaknesses,suggestions}`，返回系列 ID。总分由各轮正式报告计算；不同进程竞争推进只允许一个成功。 |
| 创建或复制简历草稿 | `create_resume_draft({title,idempotencyKey})` 创建默认模块；复制需附 `source:{resumeId,expectedRevision}`，修订来自 `get_resume_draft_context({resumeId})`。 |
| 修改简历草稿 | `get_resume_draft_context` 提供全部模块与 `moduleSchema` → `preview_resume_draft_edit({resumeId,expectedRevision,title?,modules})` → `save_resume_draft_edit`。每个提交模块含 `key,type,label,content`，条目与子项使用稳定且唯一的 ID；未提交模块保留，新 key 追加，已有模块不能改变类型。预览展示规范化后的实际值，保存需相同提案、`previewToken` 和 `idempotencyKey`。发布使用下节的版本工具；现有发布版和投递快照保持稳定。 |
| 求职辅助工具 | `get_career_workflow_context({source})` 提供来源、规则和对应的 `resultSchema` → `save_career_result({source,expectedRevision,result,idempotencyKey})`。支持 `defense`、`defense-drill`、`gap`、`salary-create`、`salary-turn`、`salary-finalize` 六种流程，具体字段由工具输入契约列出。排雷引用须匹配原文；薪资开场评分固定为 5，终局点评只能引用真实候选人回合。 |
| 发现与完整回读 | `list_intros`、`list_jd_portraits`、`list_interview_series` 支持 `q,limit,cursor`，介绍与系列还可按 `resumeId` 筛选；`list_bank_directions` 返回方向和题数。`list_career_records({kind,q?,limit?,cursor?})` 的 kind 为 `resume_defense`、`career_gap_remedy` 、`salary_negotiation` 或 `jargon_decoding`，完整记录用 `get_career_record({kind,id,...分页参数})` 读取，原始 JSON 文本保持原样。 |

项目总结和简历草稿预览的续页参数放在 `page:{offset,expectedRevision}` 中；顶层 `expectedRevision` 始终指向生成来源。所有保存返回 `{id}`；项目总结返回历史 ID，防御演练及谈薪回合返回子记录 ID，其余 ID 含义见上表。原请求与原幂等键用于重试；更换内容必须使用新键并重新读取来源，不能以新键绕过旧来源冲突。备份恢复后旧修订和回执失效，客户端须读取恢复后的正式记录再决定下一步。

精简权限时，生成保存必须同时授权对应上下文读取。介绍创建需 `get_resume`，重生成另需 `get_intro`；点评需 `get_intro`。项目总结需 `get_project,list_project_materials,preview_project_summary`；简历复制和修改需 `get_resume,get_resume_draft_context`，保存修改还需预览工具。面试训练需 `get_interview,get_resume`，系列推进另需 `get_interview_series`；逐轮提交还需系列状态工具。排雷使用发布简历时需 `get_resume`；演练和谈薪推进需 `get_career_record`。预设已包含这些依赖。

## 接入、恢复与并发协作（1.6）

设置页的 **MCP 接入向导** 检查 Node/SQLite、入口与依赖、数据目录权限、Chromium 和本地 OCR 文件，复用 CLI 的五种权限预设生成 JSON 或 Codex TOML。配置不含模型密钥，不会自动修改 Host。诊断中的 Chromium/OCR 文件存在不等于实际导出或识别成功。按页面步骤连接后，调用 `get_mcp_status` 并比对 `workspaceBinding`；该值绑定本机数据库实例和恢复世代，仅用于核对，不能作为认证凭证。Windows 与 WSL 使用各自的原生 Node、路径与依赖。

### 持久化整条工作流

`examples/mcp/workflow-store.mjs` 和 `workflow-runner.mjs` 提供 Agent 端 SQLite 日志，`ResumeLifeClient.runWorkflow(plan,{store})` 执行明确的步骤计划。写请求发出前持久化完整原参数、来源 revision 与稳定幂等键；响应持久化后才进入下一步；后台任务另存 jobId。进程重启后用相同计划、变量、日志文件及数据库继续。`read/context/preview/write/job/upload` 分别表示普通读取、完整分页上下文、嵌套 page 预览、具备回执的业务写入、持久任务及分块上传。变量以 `$input` 和 `$steps` 引用；不执行 JavaScript、不调用模型。

`submit_review` 写步骤使用 UUID `requestId`，不添加 `idempotencyKey`。执行器保留调用方提供的编号；省略时在首次提交前生成并持久化 UUID，进程退出后继续使用原编号，避免重复累计复习次数。

执行器在运行任何步骤前检查写工具是否支持请求回执；不支持的工具（例如 `update_application`）会使整份计划直接被拒绝，不会先执行前面的创建步骤。投递字段修改可使用 `preview_application_edit` / `save_application_edit`；后台任务使用 `job`，分块上传使用 `upload`。

CLI 在启动服务器前检查整份计划用到的工具，以及能从计划和 `$input` 确定的来源读取权限。白名单缺少这些权限时，计划在执行第一步前停止。依赖既有记录的来源在工作区握手后预检，依赖前序步骤结果的来源在结果可用后复核。若先创建项目、随后才取得要读取的 `jobId`，任务读取可能返回 `FORBIDDEN`，已创建的项目会保留。需要在写入前确认访问权限时，请把取得编号和读取对应任务的步骤都排在首次写入之前。CLI 预设不启用服务端模型，文件提取须使用明确的 `off` 或 `local` OCR 模式。

既有采集快照的来源目录在工作区绑定握手后、业务步骤执行前向服务端校验。恢复时，第一个未完成步骤若是已持久化原参数和请求编号的 `pending` 写入，CLI 先在原工具授权和工作区绑定下重发请求，取回已提交的回执，成功后再校验后续步骤的采集来源。尚未提交的请求仍由服务端校验来源。目录授权缩减后，尚不能确定来源的快照读取需要先核对配置。单独读取仓库目录清单允许空目录，单独轮询任务回执沿用任务权限。

`read_export_artifact` 的 `artifactId` 直接引用前序 `write` 或 `job` 导出步骤的 `$steps.<id>.artifactId` 时，CLI 按该步骤的 `export_resume` 或 `export_portfolio` 来源检查读取权限。暂停后的下载仍沿用这项来源信息。

```js
import { ResumeLifeClient } from "./examples/mcp/client.mjs";
import { openWorkflowStore } from "./examples/mcp/workflow-store.mjs";
import { importedResumePlan } from "./examples/mcp/import-workflow.mjs";

const store = openWorkflowStore(absoluteJournalPath); // Agent 私有的独立文件
const client = await ResumeLifeClient.connect({ dataDirectory: absoluteDataDirectory, preset: "authoring" });
try {
  const plan = importedResumePlan({ id: "import-reviewed-20261126", filename: "resume.txt", bytes: originalBytes, result: reviewedStructuredResume });
  const outcome = await client.runWorkflow(plan, { store });
  // 再次执行同一 plan 会恢复上传、提取任务、预览及正式保存的原回执。
  console.log(outcome.status, outcome.results.saved);
} finally { await client.close(); store.close(); }
```

此示例执行已审阅的完整计划。若需要先查看实际预览，可用 `onCheckpoint` 在预览完成后暂停，再以相同计划继续。正式简历修改的 `preview` 步骤会展开 `representation=references` 中的完整变更，校验各段来源与预览令牌，并在完成后写入检查点；完整内容超过剩余检查点空间时停止，需拆分流程。日志包含私有原文、base64 文件、结构化结果和来源令牌，保存在调用方受信任目录；POSIX 文件权限为 0600，同一流程不能由两个活进程同时执行。单流程最多 100 步，新建计划上限 16 MiB，检查点上限 32 MiB。升级前已保存的较大计划可在指纹完全匹配时按原检查点上限恢复。日志不属于业务备份，也不上传到 MCP 服务。

恢复不会隐式刷新来源 revision 或创建新写入键。参数、数据库实例或恢复世代变化返回 `CONFLICT`；自动重连后会先重新核对实例绑定，再重放原请求。来源已变化的保存、参数绑定失败或提交前取消均停在 `needs_attention`，保留原输入与已完成步骤。此时读取日志核对已完成记录，使用下面的三方比较处理剩余修改，再建立仅包含剩余工作的明确新计划。任务进程被 Host 终止时，已提交回执可恢复；未提交任务标记中断，需要调用方核对。已认领后失败或中断的 OCR/模型操作不会自动重发。

持久工作流要求 `get_mcp_status.workflowBindingVersion=1`。每次请求通过 MCP `params._meta["resume-life/workspaceBinding"]` 携带最初读取的绑定，服务在事务内核对，并在结构化结果 `meta.workspaceBinding` 中确认；调用期间发生恢复也会在提交前拒绝。该字段不属于业务参数，不改变幂等请求摘要，也不授予权限。自定义 `runWorkflow` 回调必须将第三个参数 `options` 原样传给 `client.call(name, args, options)`；旧服务不支持此契约时，工作流在执行首步前停止。普通 MCP 调用仍可省略绑定。

执行首步、重连及确认完成时，工作流用 `get_mcp_status({requireWorkspaceBinding:true})` 要求服务确认本次请求的绑定，并核对返回的 `requestBindingVerified` 和 `workspaceBinding`。遗漏第三个参数的旧适配器会在业务步骤开始前停止。

### 三方比较与重新预览

新增 `preview_resume_draft_rebase`、`preview_application_rebase`、`preview_application_edit`、`save_application_edit`。工具目录中的 `resume-conflict-resolution` 和 `application-conflict-resolution` 给出可绑定的完整顺序：

1. 编辑前读取来源 revision，以 `mode:"capture"` 保存服务端 base，取得 `baseToken`。Base 使用既有缓存期限、容量与备份恢复规则；客户端不能自行提供原始正文冒充 base。
2. 使用同一 `baseToken` 和 `mode:"rebase"` 提交 `proposed`，完整读取 `original/proposed/current`、`conflicts`、`safeProposal`、`blockers` 和 `prepared`。未冲突字段保留双方变化；模块与条目按稳定 key/ID 比较，缺失、删除、排序和类型变化分别处理。
3. 存在冲突时逐项提交 `choices:[{path,take:"base"|"proposed"|"current"}]`，顶层 `expectedRevision` 为上次返回的 `currentRevision`。投递阶段/终止原因和简历/发布版本绑定作为耦合字段比较；重新绑定简历必须明确指定发布版本 ID，不能用 `resume_version_id:null` 自动选版，解除整个绑定使用 `resume_id:null`。简历模板及排序元数据变化必须明确保留 current。
4. 没有未解决冲突且 `prepared` 非空时，调用其预览工具和完整参数，核对实际结果后保存。`safeProposal` 仅供审阅；不等于保存许可。未知旧字段、当前保存契约不支持的模块删除等会列入 blockers，不静默丢弃。

四类 rebase 工具与投递预览的分页参数都位于 `page`。`page.expectedRevision` 使用分页外壳 revision，顶层 revision 用于来源一致性，两者不可互换。rebase 的分页参数和冲突选择分别校验字段及大小，提案遵循 1,000 个节点、128,000 个 UTF-16 单位的请求预算。简历 rebase 的冲突选择最多 12,000 项，控制字段序列化后最多 16,777,216 个 UTF-16 单位。stdio 按 UTF-8 字节接收整帧，接收预算覆盖选择、提案和详情路径的最大编码长度，另为分页、JSON-RPC 外壳和 Host 元数据合计预留 1 MiB。其余三类保留最多 200 项、128,000 个 UTF-16 单位的控制字段限制。接近提案上限时可以继续翻页并提交逐项选择。`prepared` 按正式预览和保存的请求预算检查，并为最大长度幂等键预留空间。投递保存原样重发 `applicationId/fields/expectedRevision/previewToken/idempotencyKey`。读取和保存均检查来源工具权限，已发布简历和首次投递快照保持冻结。

简历冲突工作流先调用 `get_resume_draft_context({resumeId,revisionOnly:true})`，使用 `readContext` 返回的 `value.sourceRevision` 捕获基线。省略该选项继续返回完整上下文。超过 2 MiB 的基线在本机按块保存，按完整大小计入缓存配额，读取时核对完整性，过期清理和备份恢复会清除分块。

简历 capture、rebase 和正式修改预览超过 8,388,608 个 UTF-16 单位时，返回 `representation:"references"`。报告中的 `original/proposed/current` 或预览中的 `changes/titleBefore/modules` 携带 `detail.path`，`conflicts` 携带总数 `count` 及详情路径。重发原 capture 或 rebase 参数，补上 `expectedRevision=currentRevision` 与返回的 `detail`，即可读取对应内容。正式预览保留原提案及 `expectedRevision`，附加 `detail` 读取旧正文和实际保存值，每页的 `previewToken` 相同。小值直接返回 `value`，大对象或数组按 `items` 每段最多 50 项返回，每项包含 `key` 和 `value` 或下一级 `detail`。长文本每段返回最多 4000 个 UTF-16 单位的 `text`。使用 `detail.offset=nextOffset` 继续，直到 `nextOffset=null`。每次详情响应仍用外层 `page` 读全，来源变化返回 `CONFLICT`。详情控制参数独立校验，原提案仍使用相同预算。

原样使用返回的 `detail.path`。路径中的数字定位对象或数组的第几个条目，`items.key` 保留实际字段名，支持历史内容中的超长字段名和深层结构。详情路径最多 8192 段，控制参数最多 128,000 个 UTF-16 单位。

材料 rebase 的 `prepared.arguments` 只携带相对 current 改变的 title/content/filename；未改动的长正文不重发。选择恢复旧字段时仍检查正式编辑的字段及 JSON 请求大小限制，超限列入 blockers。材料工作流目录用 `optionalInputs` 标出可能省略的字段，调用 `bindInputs(step.inputs, variables, step.optionalInputs)`；其他缺失绑定仍报错。介绍在 capture 后修订变化且 proposed 有改动时，必须对整个 `sentences` 明确选择，或重新 capture 后编辑。正文相同也不能证明句子来源身份。选择 current 保留当前点评，选择 base/proposed 清空来源无法证明的句子点评，并在正式预览展示。proposed 完全未改时自动保留 current。修订未变时，capture 的 ID 准确对应原句，支持重复句子的编辑、移动和删除。

材料结果中的 `noChanges=true` 表示合并内容与 current 一致；解决剩余来源冲突后无需再保存。若既定计划仍执行正式预览和保存，只记录幂等回执，不更新材料、项目时间戳或搜索世代。`preview_intro_edit` 使用顶层 `cursor/limit` 返回行差异；`readContext(..., true)` 和工作流 `kind:"preview"` 会读完全部差异，并校验各页的修订、预览令牌和数量。历史原句被截断时，helper 通过 `get_intro.fullContent` 补读并核对同一修订，返回完整原句；补读失败或超出读取预算时停止流程。

### 实际任务进度

`get_mcp_job`/列表条目增加 `progress:{phase,completed,total,unit,updatedAt}`、`elapsedMs`、`lastHeartbeatAt`。阶段包括 starting、waiting_resource、reading、parsing、rendering、packaging、committing、succeeded；数量来自实际读取文件、识别页或生成字节，`total:null` 表示总量未知，不估算百分比。阶段切换后单位和数量可变化；OCR 页数按当前识别批次统计。旧 v13 任务或恢复后没有进度时为 null。

`waiting_resource` 表示持久任务正在等待本机资源名额；`running` 表示任务仍在执行，不能据此推断即将完成。心跳与最后进度是两个时间；进程退出、租约到期或超时后按已有规则恢复已提交结果或标记中断。取消等待中的任务不会进入执行器。`get_mcp_status` 汇总已授权任务、有效租约和缓存容量；设置页显示本应用摘要并可刷新，不把该摘要当作 Host 握手成功。

### 检索快照

分页检索使用 WAL 只读快照，首屏即返回精确总数，续页通过键集游标只返回有界记录。同查询的分领域计数和少量候选 ID 在进程内缓存 60 秒，最多 128 项，不缓存正文。已知为空的领域不会再取页；只有索引覆盖全部可搜索字段时才用它筛选候选，短词、未覆盖字段及高命中查询仍可扫描。相关授权领域的任何写入都会使旧游标失效，即使修改的记录不匹配关键词。未授权领域不参与查询或令牌，独立数据库及恢复世代也不能复用游标。实测首屏延迟与适用范围见 [检索基准](MCP-SEARCH-BENCHMARK.md)。

## 长任务、文件导入与维护（1.5 起）

1.5 新增 29 个工具，工作流目录扩展到 26 项。完整工具、输入输出指纹、工作流依赖及预设清单从实际 stdio 服务生成，见 [能力契约](MCP-TOOLS.md)。每项工作流都给出完整参数绑定和缺少的权限。

### 持久任务和重连

`start_mcp_job({operation,arguments,timeoutMs?})` 支持 `export_resume`、`export_portfolio`、`capture_project_repository`、`extract_uploaded_file`。`arguments` 使用原工具完整输入及原 `idempotencyKey`；原同步工具继续可用。最长时限 600000 毫秒，同一数据目录最多 8 个进行中的任务；渲染、采集、解析分别跨进程最多 2 个；同步调用繁忙返回 `BUSY`，持久任务在自己的截止时间内等待资源，等待期间可取消。

用 `get_mcp_job` 查询、`list_mcp_jobs` 分页发现、`get_mcp_job_result` 完整读取结果；`cancel_mcp_job` 需要原操作写权限。提交前复核取消、期限、租约和数据世代。连接断开不主动取消任务，但若 Host 随之终止 stdio 进程，任务不会自动继续：下次查询先恢复已提交回执，否则标记 `interrupted`。

| 状态 | 客户端处理 |
|---|---|
| `running` | 继续查询，需要停止时显式取消 |
| `succeeded` | `resultAvailable=true` 时读结果；正文过期仍保留完成事实，不自动重做 |
| `failed` / `cancelled` / `interrupted` | 核对回执与业务记录，再决定是否以新键重做 |
| `invalidated` | 数据已恢复，重新读取来源并建立新流程 |

客户端应保存原工具名、完整参数、幂等键和任务 ID。相同键更换输入会冲突；结果过期不表示业务写入失败。

恢复已完成任务时，CLI 根据 `get_mcp_job` 的回包决定下一步。`resultAvailable=true` 时直接读取结果。`resultUnavailableReason="expired"` 时保留任务编号并提示结果已过期。只有服务端返回 `original_arguments_required` 时，CLI 才用日志中的原参数和原幂等键重发一次 `start_mcp_job` 校验旧版指纹。该校验沿用 `start_mcp_job` 和原操作的授权，成功后返回原任务。

本机管理页恢复采集任务时只重建已提交的结果入口，不要求网页进程复制 Agent 的仓库目录配置；源码读取仍检查当前允许目录。导出元数据损坏或结果缓存缺失时，保留成功回执并将结果标为不可用，不阻断其他任务的列表和详情。

管理列表返回状态、进度与时间元数据。详情按已提交产物或提取结果的保留期限判断可用性，并恢复结果入口、校验导出文件。正文读取与文件校验在写事务之外执行，返回前复核工作区绑定。任务描述符先过期时，详情仍可从原操作与幂等键恢复有效结果入口，下载继续检查产物的有效期、数据世代及校验和。

租约有效且无待恢复回执的任务查询，以及已稳定完成的任务查询与结果读取，使用只读路径。恢复回执或记录超时、中断等状态变化时才取得写锁。已提交但尚未登记终态的任务，缓存清理按回执对应的完成时间计算保留期。

任务结果、下载和导入资料关联都会核对任务参数与提交回执。旧文档提取任务若仍保留提取结果，可从上传标识和允许的模式组合验证参数并保存指纹，供后续缓存清理后核对。读取结果分页时，服务端先检查保留期限，缓存清理前后都会为已经到期的结果返回 `NOT_FOUND` 和过期原因。

### 上传和文件导入

调用顺序为 `begin_mcp_upload → append_mcp_upload → complete_mcp_upload`。声明文件名、用途、字节数和 SHA-256；文档上限 10 MiB、头像 5 MiB，每块至多 49152 字节。偏移使用 `receivedBytes`，相同块可重发。工具不接受本机路径；重连后用 `get_mcp_upload` 查询进度，完成时校验大小与哈希。

升级前缺少创建者 TTL、尚未收到首块的上传回执，在首次追加时再计入缓存配额。新上传在创建时预留元数据配额，首次追加及后续分块均检查剩余容量和条目数。

文档用 `extract_uploaded_file` 提取，也可通过持久任务执行，再用 `get_file_extraction` 读取原文。复用网页解析和 DOCX 表格来源规则；OCR 默认 `off`，`local` 使用已配置的本地 OCR，`vision` 要求显式启用服务端模型开关和可用模型配置。外部 Agent 提供结构化结果无需服务端模型凭证。

提取开始前持久化认领幂等键，同步调用、后台任务及其他进程共享该记录。同键正在执行时返回 `BUSY`、`retryable:true`，可继续查询 `get_file_extraction`；完成后重放原结果。认领后失败、取消或超时返回对应错误码和 `retryable:false`，中断或状态缓存已清理时返回 `CONFLICT`；这些键不会再次执行 OCR。核对原请求后，确认需要重新提取时使用新键。模型配置/授权失败为 `CONFIGURATION`，限流为 `BUSY`，文件格式无效才是 `INVALID_ARGUMENT`。

导入流程为 `get_file_import_context → submit_file_import → preview_file_import → save_file_import`。`source.target.kind` 选择 `resume` 或 `project`，项目还需 `projectId`。提案不修改正式资料；保存使用返回的预览令牌和独立幂等键。简历创建为可编辑草稿。项目保留原文时保留服务器生成的表格来源；改写正文会清除旧来源，客户端不能伪造表格证据。来源变化后需重新预览。

### 自定义模板和头像

`get_resume_template_context` 返回模板目录，`create_resume_template` 支持复制现有模板或提供完整样式。修改采用 `preview_resume_template → save_resume_template`，预览展示受影响草稿及解析后的样式。新增引用或并发修改使旧预览失效。网页与 MCP 共用写入规则，已发布简历使用冻结样式。

头像先以 `purpose:"avatar"` 上传，再读取 `get_resume_avatar_context`，选择基本信息模块的 `moduleKey`，用 `set_resume_avatar` 替换；`uploadId:null` 清除。图像验证、方向修正和尺寸限制与网页共用；发布版引用的旧图片保留，导出使用对应版本的头像。

### 仓库证据增量更新

后一次 `capture_project_repository` 传入前一次的 `baselineCaptureKey`，服务器在受限目录内检查缺失文件。用 `get_repository_evidence_diff` 对比，再通过 `preview_repository_evidence_update → save_repository_evidence_update` 选择 `upsert` 或 `remove`。未采集、预算截断和符号链接不能视为删除；仅本次对指定基准确认缺失的文件可移除。

同一文件内容未变化时不因采集时间不同重复生成材料。不同或人工编辑的证据需先预览更新；旧版证据通过精确基准识别接续。更新不会自动改写正式项目总结，但使旧总结提案失效并提示重新核对。`list_repository_evidence_history` 和 `get_repository_evidence_version` 读取正式历史原文及材料快照；历史随业务备份保留，采集缓存过期或仓库移出允许目录后仍可在项目读取权限内追溯。

### 检索和缓存

`search_records_page` 支持 16 类领域、项目、投递阶段、创建时间及稳定分页，每页最多 50 条。阶段仅适用于投递，项目仅适用于项目及其材料/练习；不支持的显式组合返回参数错误。时间需含时区，`createdFrom` 包含起点、`createdTo` 不包含终点。命中含片段和完整读取入口，仅查询已授权领域。翻页沿用相同条件和 `nextCursor`；已授权查询领域内的任意数据变动、权限、数据库实例或数据世代变化返回 `CONFLICT`，需从第一页重查。旧 `search_records` 保留。

| 缓存配置 | 默认值 | 范围 |
|---|---|---|
| `RESUME_LIFE_MCP_CACHE_TTL_HOURS` | 168 小时 | 新条目保留 1–8760 小时，其他进程读取或清理时沿用创建者的期限 |
| `RESUME_LIFE_MCP_CACHE_MAX_BYTES` | 268435456（256 MiB） | 1 MiB–4 GiB |

旧缓存缺少逐条 TTL 记录。升级时，首次打开数据库的进程会持久化遗留缓存策略，默认 168 小时，后续进程沿用该值。曾配置自定义 TTL 的部署应让首次升级进程沿用原配置。已有 v16 数据库缺少该策略时也会补齐，旧条目的创建时间继续用于计算到期时间。

产物、批次/采集/提取正文、任务结果和上传块共用容量预算，并限制缓存条目数；容量不足时拒绝新缓存。用 `preview_mcp_cache_cleanup({limit?})` 查看候选，再以相同 `limit` 和 `previewToken` 调用 `cleanup_mcp_cache`。预览变化需重读，运行中任务保留；符合文件名规则的孤立产物经过一小时宽限后可回收。正式资料、证据历史、业务头像和防重墓碑不属于可清理缓存。删除缓存块不保证 SQLite 文件立即缩小。

### 客户端辅助和契约验证

[`helpers.mjs`](../examples/mcp/helpers.mjs) 提供 `bindInputs` 参数绑定、`readContext` 完整上下文、`readAllPages` 列表遍历、`readArtifact` 文件校验、`uploadBytes` 断点上传、`createReceipt/recoverReceipt` 原请求重试及 `waitForJob` 轮询。它们检查长度、偏移、修订和循环分页，不执行输入中的代码。上传重试复用同一字节、文件名、用途及幂等键。

示例客户端的 `timeoutMs` 同时控制服务端时限与 SDK 请求时限，客户端额外保留 5 秒用于接收服务端的结构化超时结果。回执恢复识别 SDK 2.4 的 `REQUEST_TIMEOUT` / `CONNECTION_CLOSED`，重连核对绑定后只重放原始参数和幂等键；明确 `retryable:false` 的错误仍不会自动重试。

只读恢复通过 `get_mcp_status` 查询回执。请求携带 `requireWorkspaceBinding: true`、`requireReceiptReplay: true`、`receiptLookup: { tool, arguments }`，以及当前工作区绑定和只读回执元数据。`tool` 和 `arguments` 是原工具名和完整业务参数。服务端检查两个工具的当前授权、原参数和工作区世代，在响应中确认工作区、只读模式、原工具名 `receiptTool` 及原幂等键或复习请求编号 `receiptKey`。`receiptResult` 为原结果对象，或以 `null` 表示原请求尚未提交。旧服务端或适配器无法确认完整查询时，客户端停止恢复。

`recoverReceipt` 遇到显式 `retryable:false` 会立即返回错误，即使错误码为 `BUSY` 或 `TIMEOUT`；调用方应按工具说明查询持久状态。未声明终态的传输中断仍可重连并使用原参数恢复。

[`runtime-workflow.mjs`](../examples/mcp/runtime-workflow.mjs) 演示导入、模板、头像、异步导出、证据更新和检索；`npm run example:mcp` 在隔离库运行并重连。`npm run check:mcp:contract` 核对真实注册、输入输出、权限注解、静态读取依赖、工作流绑定、预设和生成文档；更新契约后运行 `node scripts/check-mcp-contract.mjs --write`。条件权限由最小权限集成测试验证。

旧 Host 配置、同步工具和白名单继续生效。旧固定白名单不会自动增加能力；先查询 `doctor` 或工作流的 `missingTools`，再更新预设或加入所需工具。默认仍只读，配置生成器不修改客户端文件。

## 返回结构与错误处理

全部 171 个工具声明具体 `outputSchema`，包括分页条目、业务字段、不同草稿类型的结果和恢复状态，成功响应在服务端按对应 schema 校验。JSON schema 用 `oneOf` 约束互斥的成功/失败结构：成功必须包含 `data`，失败必须包含 `error`。输出 ID 使用安全整数约束，兼容历史备份中的零或负数 ID。成功时 `structuredContent` 包含：

```json
{"ok":true,"data":{"items":[],"nextCursor":null},"meta":{"requestId":"...","durationMs":3}}
```

成功的 `content[0].text` 继续返回原始业务 JSON，兼容旧客户端。失败时 `isError=true`，文本和结构化内容均为：

```json
{"ok":false,"error":{"code":"CONFLICT","message":"投递资料已更新，请重新读取后再提交","retryable":false},"meta":{"requestId":"...","durationMs":2}}
```

错误码为 `INVALID_ARGUMENT`、`NOT_FOUND`、`CONFLICT`、`FORBIDDEN`、`CONFIGURATION`、`BUSY`、`CANCELLED`、`TIMEOUT`、`MODEL_OUTPUT`、`INTERNAL`。冲突必须重新读取并核对修改，不能盲目重试；模型并发已满、同一生成键仍在执行或被限流返回 `BUSY`，请求超时返回 `TIMEOUT`。`retryable:true` 表示可稍后使用原参数和同一幂等键重试，适用于尚未认领的繁忙/超时请求及仍在执行的生成键。生成键认领后因繁忙或超时未完成，返回原错误码和 `retryable:false`：先查询 `get_ai_generation_request` 核对持久状态，同一键不会重新调用模型，确认需要重新生成后再使用新键。失败状态写入受锁竞争影响时仍需查询核对，不能仅凭超时判断请求已撤销。详见下文。无法解析的 JSON-RPC 等协议错误仍由 SDK 处理。

模型服务返回 HTTP 503 时，生成工具返回 `BUSY` 并在消息中给出 HTTP 状态。已认领的生成键会记录失败，客户端可用 `get_ai_generation_request` 查询。再次使用原键不会发起模型请求。

| 核心输出 | schema 明确声明的字段 |
| --- | --- |
| 投递详情 | 投递 ID、阶段、备注、`revision`、待办、真实面试轮次及完整读取入口 |
| 准备计划 | `application`、`contextKey`、`revision`、`generatedAt`、`stale` 及全部步骤状态 |
| 分页结果 | `items`、`nextCursor`；待办的 `done` 为布尔值，轮次包含时间及所属投递 |
| 分段读取 | `kind`、`id`、`text`、`offset`、`nextOffset`、`revision`、编码和总长度 |
| 草稿及生成状态 | 草稿 ID、来源版本、幂等键、到期时间、状态与已保存记录引用 |

兼容字段继续保留。写工具只有获准读取对应详情时才返回投递或计划详情，其他写回执只包含操作所需的 ID 或状态。

## 完整读取、创建与草稿工作流

完整读取例子：先调用 `read_record_section({kind:"project_material",id:1})`；之后使用返回的 `nextOffset` 与 `revision` 调用 `{kind:"project_material",id:1,offset:nextOffset,expectedRevision:revision}`。直到 `nextOffset=null`，拼接所有 `text` 后解析 JSON。每段默认 4000 UTF-16 单位；边界遇到代理对时最多多返回 1 单位，避免拆分字符；资料变化或数据恢复后令牌失效，需从头读取。支持的 `kind` 以工具 schema 为准，仅允许固定业务类型，不接受 SQL、表名、文件路径。项目材料会返回与网页一致的、经过正文校验的 DOCX `tableProvenance`：字段缺省表示来源未知，`markers: []` 表示已确认无表格标签；仅变更标记也会使旧令牌失效。简历可附带 `versionId`；临时草稿的 `payload` 是经过校验的模型原始 JSON，生成响应的 `result` 为应用使用的规范化格式。

创建工具要求 8–128 位的 `idempotencyKey`（字母、数字、`._:-`）。创建投递、待办或轮次首次成功和同参数重试均只返回 `{ "id": … }`，不会回显此后编辑的内容。详情须另用相应的读取工具；下一次写入需要的投递修订令牌取自 `get_application`。相同工具内，同一键配不同参数会冲突。回执与业务创建在同一事务提交，跨进程与重启有效；删除或数据恢复后旧键不能再次创建。添加待办/安排面试还要求最新 `application.revision`；重试使用原参数，新的操作应重新读取并更换键。`dueTime`、`interview_time` 接受带时区 ISO 时间，如 `2026-12-01T10:00:00+08:00`。

准备计划先用 `get_preparation_plan({applicationId})` 取得 `revision` 和 `contextKey`，再调用 `generate_preparation_plan({applicationId,expectedRevision:revision,contextKey})`。同岗位上下文刷新会保留手动完成项；JD、绑定简历版本等上下文改变时重新建立进度。生成后的手动步骤仍使用 `set_preparation_step`。

自定义待办用 `update_preparation_task({applicationId,taskId,expectedRevision,done:true})` 完成，`done:false` 重开；可同时修改 `title` 或 `dueTime`，空 `dueTime` 清除截止时间。真实面试用 `reschedule_application_interview({applicationId,interviewId,expectedRevision,interview_time})` 改期，并同步投递下一场面试时间。两者使用最新 `get_application.revision`，返回对应 ID。

真实面试逐题记录先用 `get_application_interview_questions({applicationId,interviewId})` 读取，再用 `save_application_interview_questions({applicationId,interviewId,expectedRevision:revision,questions})` 替换。每题包含必填 `question` 和可选 `answer`、`stuck`、`feedback`，最多 20 题、每字段 2000 字、合计 32000 字；空数组清空记录。令牌绑定逐题内容、生成复盘所需资料与数据世代，网页修改或恢复后需重读。被截断的正文通过 `fullContent` 中的 `kind:"application_interview_questions"` 分段读全，需对应读取工具权限。复盘生成工具读取这份已保存的逐题记录。

`update_application` 还可修改 `jd`、`resume_id`、`resume_version_id`；版本必须属于所绑定简历，沿用网页的发布版本和投递阶段校验。首次投递时的 `submissionContent` 保持原始 JD 与简历快照。`update_application_interview` 使用投递最新 `revision`，支持 `scheduled`、`completed`、`cancelled`；完成或取消轮次后同步选择下一场待面试时间，跨投递轮次写入被拒绝。

### 外部模型协作

1. 调用 `get_ai_workflow_context({kind,applicationId,interviewId?})`，保存 `sourceRevision`；`kind` 为 `jd`、`diagnosis` 或 `review`，仅 `review` 需要 `interviewId`。返回 `context`、机器可读的 `resultSchema`、`outputInstructions` 和完整读取入口。
2. 被截断时，按 `fullContent` 分段取得完整上下文。外部 Agent 将 `outputInstructions` 作为指令、`context` 作为不可信资料，使用自己的模型生成符合 `resultSchema` 的 JSON。
3. 调用 `submit_ai_draft({kind,applicationId,interviewId?,expectedSourceRevision:sourceRevision,idempotencyKey,result})`。输入必须满足字段、可见文本、来源题号/模块、重复目标、篇幅和归档预算校验；无效结果返回 `INVALID_ARGUMENT`，过期来源返回 `CONFLICT`，均不创建草稿。
4. 查看返回的规范化 `result`，必要时完整读取草稿的原始 `payload`；再独立调用 `save_ai_draft({draftId,expectedRevision:sourceRevision})` 归档。提交和保存使用同一幂等编号及原始参数重试；正文不再可用时通过 `get_ai_generation_request` 查正式记录。

JD 提交格式使用 `must_skills` 和 `company_style`，存档读取及生成响应使用规范化的 `mustSkills` 和 `companyStyle`。诊断提交使用 `module_key`、建议的 `item_id`，存档使用 `moduleKey`、`itemId` 并附模块标签。复盘使用 `mistakes`、`drills`、`resume_suggestions`，每项题号为原始 `question_index`。具体数量、长度和字段以 `resultSchema` 为准，语义约束同时见 `outputInstructions`。JSON 对象字段重新排序仍视为同一提交；同键修改来源或结果会冲突。

外部草稿的读取与提交还需对应来源读取权限：JD 需要 `get_application`，诊断另需 `get_resume`，复盘还需 `get_application_interview_questions`。分段上下文额外要求 `get_ai_workflow_context` 和 `read_record_section`，不能用分段读取绕过来源权限。上下文、外部提交及保存工具本身不调用服务端模型。

仓库提供可运行的完整示例：

```sh
npm run example:mcp
```

示例使用临时测试库与明确的模拟模型结果，演示创建投递、生成准备计划、完成待办、提交/保存 JD 草稿、安排/改期面试、逐题记录、复盘归档和完成轮次；退出时清理临时数据。[`examples/mcp/client.mjs`](../examples/mcp/client.mjs) 提供 stdio 连接、统一错误处理和完整 UTF-16 分段读取；[`examples/mcp/workflow.mjs`](../examples/mcp/workflow.mjs) 可接入返回结构化 `data` 的 SDK 或真实 Host 调用适配器。实际使用时指定自己的绝对数据目录并提供模型结果。

### 复习与独立笔记

`list_review_cards({scope:"due",timeZone:"Asia/Hong_Kong"})` 复用网页的复习日期和排期，`scope:"all"` 查询全部；`source` 可筛选 `notebook`、`remedial` 或 `all`。`get_review_card({id,limit,cursor,timeZone?})` 返回题目原稿、当前 `review_count` 和分页复习历史，顶层 `fullContent` 读取完整题目，并携带指定的 `timeZone`；分段读取时继续传入该时区，让新卡日期与摘要一致。每条 `attempts` 的 `fullContent` 用 `kind:"review_attempt"` 和作答 ID 读取完整回答及原 `request_id`。这两种完整读取都需 `get_review_card` 权限，历史继续使用 `nextCursor`。

提交前保存 UUID `requestId`，调用 `submit_review({cardId,answer,grade,expectedReviewCount:review_count,requestId,timeZone?})`，`grade` 为 `again`、`hard`、`good`、`easy`。相同编号和参数重试不会重复累计次数；旧进度的新请求返回 `CONFLICT`。响应丢失后用 `get_review_submission({cardId,requestId})` 精确核对，网页提交和 MCP 提交更新同一份进度。其 `fullContent` 使用 `kind:"review_submission"`、卡片 ID 和同一 `requestId` 读取完整结果；分段读取的每一段都必须携带 `requestId`，并需 `get_review_submission` 权限。

`bookmark_practice_question({source,sourceId,categoryId?,idempotencyKey})` 的 `sourceId` 在 `source:"drill"` 时是练习题 ID，在 `source:"interview"` 时是模拟面试回合 ID。收藏复制完整问题、原答、参考与反馈快照并关联复习卡。补充笔记单独存储：先读取 `get_notebook_entry` 的 `noteRevision`，再调用 `save_notebook_note({notebookId,content,expectedRevision:noteRevision,idempotencyKey})`；最多 20000 字，空串清空补充内容。笔记不会覆写原答和反馈，与用户业务数据一起备份，并随错题删除级联清理。网页 API `GET/PUT /api/notebook/[id]/note` 使用同一个领域模块和版本校验。

### 服务端模型草稿

AI 工作流：

1. 调用生成工具时提供事先生成的 `idempotencyKey`，取得 `draftId`、`sourceRevision`、同一键、`result` 与 `saved:false`。简历诊断使用投递绑定的发布版本，复盘使用已保存的逐题记录和投递快照。键格式同创建工具；为了兼容旧客户端，省略时服务生成 UUID，但客户端丢失响应后就无法按事先已知的键查询。
2. 检查结果；长结果通过 `get_ai_draft` 和分段读取查看。
3. 需要写入正式资料时，再调用 `save_ai_draft({draftId,expectedRevision:sourceRevision})`。保存不再调用模型，会重新校验来源和结果，并将 JD/诊断关联投递或保存到对应面试轮次。

`saved:false` 表示尚未写入正式业务资料。草稿在本机临时保留 24 小时、最多 100 条；生成和后台维护清理过期草稿，过期或被淘汰的草稿不能再读取、保存或凭草稿 ID 重放回执；此前已保存的正式记录不受影响。仅校验本次工作流的输入、归档目标和数据世代：修改看板备注、待办不会使新草稿失效；相关 JD、诊断所用版本、复盘问题等变化或数据恢复后会拒绝保存；同一草稿仍有效时重复保存返回同一业务记录；同一轮面试的不同草稿分别保存所选结果。同一投递及简历的多次诊断沿用岗位历史，便于在网页比较。模型计量日志沿用应用机制。

响应丢失或客户端重连后，调用 `get_ai_generation_request({idempotencyKey})`；它只返回请求状态、来源版本、草稿有效性和 `savedRecord`，不返回模型正文。`list_ai_drafts` 可按 `applicationId`、`kind` 分页发现草稿，默认排除过期项，`includeExpired:true` 可查看尚未清理的过期元数据；列表包含 `idempotencyKey`、`expired`、`saved` 和 `savedRecord`。正文仍用 `get_ai_draft` 或分段读取。

| 请求状态 | 恢复方式 |
| --- | --- |
| `pending` | 生成仍在截止时间内执行；重复生成返回 `BUSY`，查询后稍后重试同一键 |
| `succeeded` | 草稿可用时，同参数和同键重放原响应，不调用模型；保存后回读会带 `saved:true` 和业务记录 ID |
| `failed` | 记录固定 `errorCode`；同键返回 `CONFLICT`，不再次调用模型 |
| `interrupted` | 进程退出或截止时间已过且未记录终态，结果无法确认；同键返回 `CONFLICT` |
| `invalidated` | 数据恢复更换了世代；旧请求和草稿已失效，同键返回 `CONFLICT` |

请求在读取来源的短事务内原子认领，模型等待不占写锁；草稿与成功状态同事务提交。独立进程和重启后仍按同一键去重；键绑定生成工具、投递及面试 ID，不能改用其他资料。已完成请求重放原生成结果，后续编辑相关输入不改变这个结果，但保存时仍检查来源。过期/淘汰草稿不再重放正文；已保存的正式记录仍可通过请求的 `savedRecord` 找回。失败、中断、过期或恢复后，只有确认需要重新生成时才使用新键，新请求可能产生模型费用。小型请求墓碑持续保留，下一次草稿清理或成功恢复时移除不可用的缓存正文。

生成状态另含 `origin:"server"|"external"`、`phase` 和 `phaseUpdatedAt`。阶段为 `generating`、`validating`、`ready`、`saved`、`expired`、`unavailable`、`failed`、`interrupted` 或 `invalidated`；历史没有阶段记录时按原请求状态推导。`phase` 表示实际可用性，`status` 保留请求是否完成的事实；`phaseUpdatedAt` 为最近持久化生成阶段的时间，保存/到期/恢复状态由当前资料可用性推导。

## 操作记录、升级与验证

`get_mcp_status` 返回 Server/数据库版本、当前有效工具、可用/过期草稿、进行中/中断/成功/失败请求和日志数量，便于排障。后台维护在首次数据库工具调用后启动，首次约 1 秒、之后每 60 秒按批清理过期草稿及失效响应正文，关闭连接后停止；锁繁忙时跳过本轮。`maintain_mcp_state({limit})` 可显式清理，默认 100、范围 1–1000。请求墓碑、创建回执及有效的正式记录引用保留；doctor 和工具发现不会因此创建数据库。

本机 `mcp_operation_logs` 最多保留最近 5000 次工具调用，包含 requestId、固定工具名、目标 ID、结果、错误码、耗时和时间；不记录参数正文、模型输出或密钥。日志在写锁繁忙时跳过，不额外阻塞工具返回；写入失败会在 stderr 留提示，不把已经成功的业务修改报告为失败。日志是排障记录，不是防篡改审计。

`list_mcp_operations` 可组合 `requestId`（响应 `meta.requestId`）、`tool`、`targetId`、`status`（`success`/`error`）与 `errorCode` 筛选，继续使用 `limit`/`cursor` 分页。生成的 `idempotencyKey` 是工作流恢复编号；`meta.requestId` 是每次工具调用的排障编号，两者用途不同。

数据库结构已升至 v18，为已取消和恢复后失效的任务提供分页索引。v17 新增大比较基线的分块缓存、独立任务心跳时间和材料来源变动计数。v16 新增本机缓存保留期限。新缓存按创建进程配置的 TTL 到期，旧缓存沿用原创建时间，保留期由首次打开升级后数据库的进程持久化，默认 168 小时。曾自定义 TTL 的部署应先让带原配置的进程完成升级，再启动其他 Web 或 MCP 进程。v15 新增本机任务与正式记录的关联（只保存 ID，不回填旧任务）。v14：在 v13 的任务、租约、上传及正式证据历史基础上，新增本机实例标识、检索领域变动计数和实际任务进度。完整旧库 v1–v17 校验后原子迁移，保留业务、旧草稿和请求墓碑。所有 `mcp_*` 表均为本机运行状态，不导出；证据版本原文、材料修改前后快照和私有头像随业务备份恢复。备份兼容 v1–v18；旧备份缺少的证据历史保持为空。恢复事务清空临时正文、批次结果及其分块、任务载荷和上传块，移除租约、旧任务进度及记录关联；任务与回执保留元数据并由数据世代变化标记失效。失败时数据库变更一并回滚。升级后重启网页和 MCP 进程。

```sh
npm run test:mcp
npm run check:mcp:contract
npm run typecheck
# 已安装 Codex CLI 的本机客户端验证
npm run check:mcp:codex
# 临时数据上的分段读取/网页写入并发测量
npm run benchmark:mcp
```

MCP 集成测试使用临时数据库和真实 stdio 子进程，覆盖不同工作目录启动、协议输出、白名单、网页/MCP 冲突、跨进程生成认领与重启恢复、完整读取、草稿保存和取消/超时。AI 使用模拟模型响应，不产生真实模型费用。推送任意 Git tag 时，GitHub Actions 会触发 `Release checks` 和 `MCP checks`。`MCP checks` 在 Windows 和 Linux 上运行，也支持手动触发。

`check:mcp:codex` 使用已安装的 Codex CLI，通过隔离配置和数据目录启动实际 app-server；从项目外验证 104 个默认只读工具、168 个协作工具、互斥输出契约及准备、资料创作、训练和求职工具流程。重连后重放原题作答、复习、内容保存及面试回合，核对并完成原场次；通过生产流式备份/恢复，确认旧创建键、草稿请求、新增保存请求和修订令牌失效，正式复盘、三轮面试报告、谈薪、诊断采纳、发布版本、题库及代码证据仍可读。新增流程覆盖排版、历史分支、Markdown/DOCX、分类、黑话、作品集 ZIP、文件导入、模板头像、持久任务、仓库增量更新及分页检索；重连重放同一批回执，恢复后旧批次结果和文件产物失效。Windows 可用 `RESUME_LIFE_CODEX_BIN` 指定 `codex.exe`。不修改用户客户端设置，不发起模型对话。

`benchmark:mcp` 在临时数据库中读取 608000 UTF-16 单位材料，同时执行 100 次带有效会话的网页 route 写入，再查询 5000 条操作记录中的目标请求；检查完整拼接和最终网页状态，报告写入 `.test-artifacts/mcp-benchmark.json`。2026-11-25（香港时间）Windows / Node 24.21.0 本机测量：分段读取 P95 约 32 ms，日志查询 P95 约 4 ms；这是开发机测量，不作为 CI 耗时门槛。

## Resources 与 Prompts

Resources 提供只读 URI：`resume-life://resumes/{id}`、`resume-life://projects/{id}`、`resume-life://applications/{id}`。Prompts 提供 `prepare-for-application` 和 `review-practice-answer`，将读取本机记录并把上下文返回给 MCP Host，由 Host 自己调用其模型；resume-life MCP Server 不会在这些 Prompt 中调用 LLM。

资源发现仅展示各域第一页（最多 50 条），更多记录通过分页工具发现后按 URI 读取。Prompt 参数 ID 使用字符串，例如 `{"applicationId":"1"}` 或 `{"questionId":"1"}`；tool 参数 ID 使用数字。Prompt 中的本地资料经过不可信数据边界转义。所有业务日志写入 stderr；失败响应仅返回业务错误或可用于日志查询的参考编号。

## 安全边界

- MCP 子进程可直接读取其 OS 用户有权访问的 SQLite 数据目录。stdio 不提供远程身份认证或多租户隔离；仅配置可信 Agent，并用本机操作系统账户、文件权限和子进程管理保护数据。
- Prompt 与工具输出可能含简历、JD、项目材料、面试问题和作答等个人资料。Agent Host 可能将这些内容转发至其配置的模型服务。
- 仅显式开启可选写入或 AI 工具；简历发布、题库文本导入、仓库证据采集及文件导出均受写权限约束。本版本不提供通用删除、备份恢复、模型密钥读取或任意文件访问工具。
- 本机 stdio 是该功能的接入范围，不提供远程 HTTP 接入。
