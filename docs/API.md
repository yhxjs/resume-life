# API 契约

本应用提供[本机单用户登录](ADR.md#adr-0004)。本文列出 HTTP API 的认证、响应、分页、流式事件、备份和业务端点。具体字段及校验以对应的 `route.ts` 为准。

端点清单由 `src/lib/__tests__/docs-capability-contract.test.ts` 与实际导出方法核对。

## 1. 认证与来源校验

- **会话鉴权**：凭证使用 scrypt 哈希保存；服务端只存会话令牌的 SHA-256 哈希。客户端通过 `resume_life_session` HttpOnly cookie 携带令牌。会话有效期为 7 天，业务 API 访问时滑动续期，续期至少间隔 1 小时。
- **公开路径**：`/api/auth/*` 与 `/api/health` 不需要会话，`/login` 页面公开。其他 `/api` 路由需要有效会话，未登录返回 `401 {"error":"未登录或登录已过期，请重新登录"}`。
- **页面与头像**：非登录页面缺少会话 cookie 时重定向到 `/login`，直接读取业务数据的首页会校验会话。`/uploads/` 下的公开路径返回 `404`，头像由受鉴权保护的 `/api/uploads/[name]` 从私有数据目录读取。
- **首次初始化**：`POST /api/auth/init` 只接受回环 `Host`（`localhost`、`127.0.0.1` 或 `::1`，可带端口）；已初始化时还必须设置 `RESUME_LIFE_AUTH_REINIT=true`，成功逃生门请求会清除当前进程中的该变量并覆写凭证、清空全部会话，其他数据不动。远程 Host 即使开启该变量也返回 `403`。`GET /api/auth/status` 返回 `{initialized, allowReinit}` 供登录页选择表单。
- 页面和 API 请求先经 `src/proxy.ts` 校验来源：
  - 请求打到的 `Host` 必须属于白名单。默认只含 `127.0.0.1` / `localhost` / `::1`；反向代理对外使用其他域名时，把它写进 `RESUME_LIFE_ALLOWED_HOSTS`（逗号分隔）。条目可写成裸域名、`域名:端口` 或 `https://域名`，一律归一化成主机名后比较；无法解析的条目被丢弃并记一条 `origin.allowedHosts` 的 warn。
  - **使用请求 `Host`**，缺省时取请求 URL 的主机，不使用 `x-forwarded-host`。代理需保留原始 `Host`。
  - 读请求（GET）同样校验 Host：否则恶意页面可以靠 DNS rebinding 读走本机简历与 JD。
  - 变更请求（POST / PUT / PATCH / DELETE）若带了 `Origin`，还要求 `Origin` 中的主机和端口与请求 `Host` 一致。
- 来源校验不通过统一返回 `403 {"error":"拒绝非本机来源的 API 请求"}`（先于会话校验）。

## 2. 请求与响应约定

- **导入正文**。`POST /api/import/parse` 生成的 `work`、`projects`、`custom` 条目可以使用 `description` 或 `descriptionItems`。两者都有内容时，分条用换行拼接后必须与全文相同，比较时统一换行符并忽略首尾空白。不一致时返回 `502` 和完整 `extractedText`，供重试或手工整理。本地 OCR 允许空白页，有可见内容却未识别到文字时返回对应页号。

- **PDF 读取方式**。文件表单的 `pdfMode` 默认为 `auto`。PDF 可用 `image` 将整份文件按页送入配置的 OCR，最多 5 页，适用于文字层漏字或乱序。其他模式、非 PDF 使用 `image`、JSON 文本请求携带 `pdfMode` 均返回 `400`。表单传 `extractOnly: "true"` 时只返回 `{extractedText,ocr?}`。结构化解析失败后可复用已提取的原文，重新提取则需要原文件。

- **DOCX 来源回执**。提取成功后返回完整 `extractedText` 和 `sourceReceipt:{version:1,id,expiresAt}`，包括没有原生表格的 DOCX。`expiresAt` 为 Unix 毫秒。模型解析失败后可提交 `{text,sourceReceipt:id}` 重试，重试沿用回执及其到期时间。模型收到按顺序拼成原文的 `tableDocument.segments`，其中不含回执编号、哈希、会话或有效期。

- **来源失效与清理**：回执绑定真实登录会话、当前数据世代和正文逐字哈希，有效期固定至签发后 30 分钟或会话到期中的较早者；普通进程重启或切换同数据目录下的进程仍可使用。格式错误或客户端提交 `tableProvenance/tableDocument/segments/provenance` 返回 400；未知、他人、已清理或过期回执统一返回 `410 / IMPORT_SOURCE_EXPIRED`，有效回执与提交正文不符返回 `409 / IMPORT_SOURCE_MISMATCH`；库内来源损坏脱敏 500。模型等待后再次检查来源、会话与世代，不返回失效来源的可用草稿。已提取原文在容量拒绝时仍返回，`429 / IMPORT_SOURCE_CAPACITY` 带 `Retry-After`；每会话 8 条/4 MiB、全局 64 条/16 MiB 的逻辑额度包含每条 512 字节开销，不驱逐其他有效回执，不承诺 SQLite 物理文件上限。`POST /api/import/source/discard` 接受 `{sourceReceipt:id}`，按当前会话幂等清理并统一返回 204，编号不得放 URL。请求体、提取和模型实际外发预算仍分别校验，不截断或删掉来源绕过 413。

- **来源恢复**。导入页在该标签页保存与原文绑定的回执。改动原文会清除该绑定。回执失效或与正文不符时，可重新上传或明确按纯文本解析。刷新不会自动重新解析。

- **路径 ID** 通常为规范十进制正安全整数。`1` 有效，`01`、`+1`、`1e0`、`0x1` 或带空白的值无效。历史简历的详情、复制来源、版本列表和版本快照还接受规范写法的零或负安全整数。新发布、编辑、删除和业务绑定要求正 ID。查询参数和 JSON 字段以相应端点为准。
- **JSON 请求**：通常要求 `Content-Type: application/json`，不匹配返回 `415`，无效 JSON 返回 `400`，超过默认 1 MiB 上限返回 `413`。同时接收文件与 JSON 的路由可按各自契约返回格式错误，例如 `/api/import/parse` 将无效请求格式统一返回 `400`。
- **润色待填框架与正文语言**：新生成框架统一用 `[TBD: 待补内容]`，保留 `TBD` 标记，冒号后的内容按目标语言书写；兼容简短 `[待补充]`／`[待補充]`、独立的 `待补充`／`待補充`（可带一个句末标点）及已识别的法语、德语、日语待填标记。无来源的新生成结果只接受完整短标记或闭合括号框架，裸标记后不能附说明或经历句；带说明统一置于括号内，历史正文读取不受此生成校验影响。无原文框架的来源和关键词仍须为空，常规导出会阻断这些标记，勾选数字确认不能跳过。裸中文待填指令须从文字边界开始，不从“申請填寫”“跟進待確認訂單”等正常职责中截取词片段。语种识别仅用于 JSON 示例，不生成强制正文语言指令；完整目标中的转换方向、多语种、疑问、条件式或可选要求交由模型解释，示例语言不得覆盖实际正文要求，未指定时沿用原文。
- **简历润色输入**：`POST /api/resumes/[id]/polish` 请求体必须为对象。可选 `text`、`targetRole` 及 `context` 内的 `company/title/name/role` 必须是字符串，`sourceParagraphs`、`originalSourceParagraphs` 必须为全字符串数组，`context` 必须为对象；显式 `null` 或错误类型返回 `400`，不丢弃部分材料后生成。`moduleType` 只取 `work/projects/summary`，缺省为 `projects`；`mode` 只取 `star/quantify/summary/condense`，缺省按模块取 `summary` 或 `star`。工作/项目的 `summary` 仍归纳所属模块的经历，自我评价模块才提炼个人优势，均保留已有事实限定。二次精简用 `originalSourceParagraphs` 传入本轮原始事实，将 `text/sourceParagraphs` 中的待编辑草稿作为未确认结果对照；该字段仅允许 `condense`，其他模式返回 `400`。显式空数组表示没有原始事实，只允许待补框架、空来源和关键词，不把草稿当新证据；省略保持原有直接改写兼容，客户端精简 AI 草稿须携带原始资料。来源编号仍定位本次草稿条目，页面再映射回原始资料。原始资料及转义同样计入完整模型输入预算，超限 `413` 且零外发。空白原文仍允许生成待补充框架，润色响应不直接写入简历。
- **简历条件保存**：`GET /api/resumes/[id]` 返回标题／模块 revision 和 `resume.dataGeneration`（未恢复过数据时为 `null`）。标题、模块及整份草稿 revision 绑定当前恢复世代与对应实体；模块增删、改名、排序、模板及样式的 PATCH 必须原样携带读取到的 `dataGeneration`，编辑器正文保存也携带该世代。显式提交的世代必须匹配当前值；恢复后旧令牌、旧世代或已消失模块的写入返回 `409`，客户端保留草稿，需重新读取并人工合并。打印页模板切换使用页面加载时的世代，冲突后不自动换取新世代重试。
- **简历创建回执**。`POST /api/resumes` 可带小写 UUIDv4 的 `Idempotency-Key`。首次返回 `201 {id,title,request_id}`，同编号和草稿再提交返回 `200` 和原 ID。修改草稿后复用编号返回 `409`，原简历已删除返回 `410`。匹配时忽略对象字段顺序和标题两端空白，保留正文、富文本、内部空白与数组顺序。省略编号时，每次请求独立创建。
- **核对导入结果**。`GET /api/resumes/requests/[requestId]` 返回 `{request_id,status:"succeeded",id}` 或 `{request_id,status:"deleted"}`。编号无效返回 `400`，尚无回执返回 `404`，在途写入仍可能提交。回执跟随创建事务保存，删除简历后仍保留编号，成功恢复备份时清除。导入页只在原工作区核对原编号和完整草稿。结果未确定时，可用原编号和原稿显式重试。
- **题库批量导入**：按去重后的非空题目计数，每次最多 500 道；超限整批返回 `400`，不写入前 500 道，原文应保留用于分批。
- **练习生成题量**：请求题量按整数限制为 1–20。模型有效题目去重后超过请求题量或为空时返回 `502` 且零写入；不足请求题量但非空时允许创建，`201` 的 `count` 返回实际持久化题量。
- **上传请求**：`multipart/form-data`，整体上限 12 MiB，单文件上限 10 MiB。超限返回 `413`，格式错误返回 `400`。
- **资源预算**：认证失败窗口、密码校验并发和 LLM 总并发由数据目录旁的 `process-budgets.db` 跨进程共享；视觉模型请求最多 5 张图片、单张 5 MiB、总计 20 MiB；仓库目录浏览最多返回 200 个子目录并带 `truncated`。
- **错误形状**：业务 API 的 JSON 失败响应含可读的 `error` 字段，路由可附带业务错误码和恢复信息。探活、SSE 与附件流另见各自契约。未预期的 500 会返回 `requestId`：

  ```json
  { "error": "服务器内部错误，请稍后重试", "requestId": "3f2a…" }
  ```

  用 `requestId` 在服务进程的 stdout/stderr 中查找相关事件，例如 `llm.request`。
  已由路由处理的响应通过 `x-request-id` 响应头提供同一 ID；非流式模型调用自动继承请求关联 ID，路由返回的 502 会记录仅含关联 ID 和状态的脱敏诊断事件。
- **关联 ID**：请求可带符合 `[A-Za-z0-9._:-]{1,128}` 的 `x-request-id` 头，服务端会沿用它；无效或缺失时生成 ID。路由自身生成的错误响应与相关日志共用 ID；框架捕获的渲染异常日志也沿用有效请求头，但框架生成的响应不保证附带同一 ID。
- **浏览器草稿**。简历编辑和导入只恢复当前标签页内与该工作区匹配的草稿。无归属或来自其他工作区的旧内容可在设置页查看或复制。清理范围和保留方式见[数据生命周期](DATA-LIFECYCLE.md)。
- **写入结果未知**。浏览器遇到中断、超时或无效的写入响应时，先核对原记录或请求回执。重新读取不重发写请求。只有端点明确支持幂等键时，才可凭相同输入和原键重试而不重复创建。离开页面可以停止本地等待，已经提交的事务仍然有效。

- **缓存**：API 响应默认不可缓存；头像接口 `GET /api/uploads/[name]` 返回 `Cache-Control: private, no-store`。恢复备份可能用新内容覆盖同名头像，恢复事务会更新头像 URL 的持久 `?v=<UUID>`，避免复用被同名内容替换前的资源标识。头像文件仍按不含查询参数的文件名读取。
- **恢复冲突**：普通 API 请求绑定开始时的数据世代；备份恢复后，旧请求不能提交模型、解析或其他异步结果。尚未开始响应的请求返回 `409 {"error":"数据已恢复，请刷新后重新操作"}`；已经开始的 SSE 发送 `error` 事件并停止，不发送成功的 `done`。客户端应整页刷新后重新发起操作。
- **生成命令锁**：同一应用进程内，命令锁按数据目录、恢复世代与命令编号隔离。同一世代的重复命令仍在模型调用前返回冲突；刷新到恢复后的新世代后，旧世代的命令锁不再阻塞新命令，旧任务的完成或释放不能解除新锁，也不能提交旧结果。此锁不替代跨进程的事务与条件写入校验。
- **客户端数据世代**。浏览器文档从 `resume-life-data-generation` meta 取得世代，通过 `X-Resume-Life-Data-Generation` 用于 JSON、SSE、上传和下载。普通 API 响应也返回此头。初始值 `initial` 对应简历 JSON 的 `null`。带 `Sec-Fetch-Site` 的受保护变更请求缺少世代头时返回 `409`。携带旧世代的读写请求同样返回 `409`。若请求还携带工作区绑定，世代或绑定冲突会返回 `code: "WORKSPACE_BINDING_CONFLICT"`。成功恢复后须整页刷新。认证与健康探针豁免该检查。未传 Fetch Metadata 的脚本可省略世代头，也可回传读到的值获得冲突保护。

简历 Markdown、PDF、DOCX 的导出 POST 都使用上述有界 JSON 解析，且请求体必须为对象；`{}` 表示普通导出。传入 `anonymizeConfig` 时必须提供完整有效的 `AnonymizeConfig`（各项 `enabled` 为布尔值、`mode` 使用对应合法枚举、`customRules` 为有效替换规则数组）；无效配置返回 `400`，不会回退为未脱敏附件。非法 JSON、错误 Content-Type 和超限请求分别返回 `400`、`415`、`413`，且不生成附件。

三种格式的 GET/POST 在渲染前均检查模块完整性；损坏模块返回 `422 {"error":"导出已暂停：部分模块数据损坏，请修复后重新导出。","corruptedKeys":["work"]}`，不生成附件。`skipExportCheck: true` 仅跳过数字/占位符核对，不能绕过完整性检查。自定义脱敏规则在内建遮盖之后应用于全部可见的基本文本字段（姓名、性别、年龄、电话、邮箱、地点、生日、链接），不改头像路径和排版元数据。

简历 DOCX 导出使用 `GET/POST /api/resumes/[id]/export/docx`，返回 `application/vnd.openxmlformats-officedocument.wordprocessingml.document` 附件。POST 接受 `{ confirmedIssueIds?: string[], anonymizeConfig?: AnonymizeConfig }`；未确认数字或残留占位符返回 `409`，脱敏前后均检查。文档保留模块顺序、正文、标题、列表、加粗、常用文字颜色与换行，并按当前模板生成顶栏、头像、章节装饰和双栏。职位与日期位于同一行；脱敏附件名使用脱敏后的标题，头像按脱敏设置处理。Word/WPS 的分页、边缘横幅和圆角效果可能与浏览器生成的 PDF 有细微差异。

双栏 DOCX 与网页共用模块分流规则，按 `asideModules` 的模块类型或具体 key 分配；省略或空数组沿用经历主栏、其他内容侧栏的默认规则，非空但无匹配时侧栏为空。导出保留 `asidePosition`、侧栏宽度/背景/边框、内边距和栏间距；技能标签底色按所在栏背景合成。

自我介绍详情 `GET /api/intros/[id]` 的每个版本包含 `revision`。手动保存 `PATCH /api/intros/[id]/versions/[kind]` 必须提交 `{ sentences, baseRevision }`；缺失或格式无效返回 `400`，版本已改变或恢复导致修订失效返回 `409`，不会覆盖已保存内容。手动句子数组必须包含 1–60 句，每句正文为非空字符串且不超过 800 个 UTF-16 码元，点评若提供须为不超过 300 个码元的字符串；非法或超限整组返回 `400`，不会过滤句子、截断正文或写入部分内容。重新生成和重新点评 POST 接受 `{ kind, baseRevision? }`；省略时使用请求开始处理时的服务端快照，提交时仍检查快照。三种成功写入均返回 `{ kind, sentences, revision }`，下一次操作使用新令牌。页面遇到冲突会保留编辑草稿，获取最新版本后由用户核对并再次保存。

历史版本读取只校验句子结构，不套新生成的篇幅上限；正常正文与点评不截断，省略的点评兼容为空字符串。原稿 JSON 损坏、不是非空列表、存在无效/空白正文或非文本点评时，详情保留该版本并返回 `sentences: []`、`read_error` 和完整存储字符串 `raw_sentences`，不筛掉异常项。其 `revision` 仍绑定原始存储内容；即使提交当前修订，普通保存也返回 `422`，不会用部分句子覆盖原稿。可显式确认重新生成本版：模型失败保留原稿，成功只替换选中版本。准备页及资料候选列表共用同一历史结构校验；异常短版显示原稿异常提示，正常摘要最多展示 400 个码元，不改写原稿。

演练页写入结果未知时，重新读取同一版本核对修订，保留未确认的编辑内容。其他页面也可以推进修订，因此修订变化不能用作本次命令的回执。

创建 `POST /api/intros` 的 `resume_id` 必须为 JSON 数字类型的正安全整数；布尔值、数组、字符串、null、缺失及非正/不安全整数返回 `400`，不会隐式转换成其他简历 ID、调用模型或创建记录。详情 GET/DELETE、手动保存、重生成及重新点评的路径 ID 也统一要求转换后为正安全整数，非法时返回 `400`；合法 ID 对应记录不存在仍返回 `404`。创建保持 SSE 协议，但不再转发未校验的模型 `delta` JSON；两版完整校验并事务保存后才发送 `done { id }`，失败发送 `error`，保活继续生效。合并生成达到模型输出上限时会丢弃截断结果，再按 30 秒版与 2 分钟版分别生成；只有两版均完整有效才一起保存。确认未写入的生成失败以 SSE `error` 的 `outcome: "not_saved"` 标记，可直接重试；其他失败不带该标记，提交状态仍需核对。页面核对完成 ID 为正安全整数后导航；完成事件损坏时保留输入、重读历史供用户核对，不自动发起第二次创建，也不按简历与 JD 猜测唯一结果。

创建在同一提交事务内重新确认本次所选发布版仍存在、属于原简历，且实际传给模型的职业材料未变，再创建介绍、两版句子及投递资料关联。材料变化或删除时发送明确的 SSE `error`，不保存晚到结果；投递 JD、绑定或存在性变化时保留相应业务错误。模型等待期间不持有写事务；修改当前草稿、标题排版、其他版本或后来发布新版本，不影响已固定的本次材料。省略发布版时只在请求开始时选择最新版本，提交时不重新选择。数据恢复继续由既有全局世代保护拒绝旧任务；关联写入失败时仍整组回滚。流已开始后的这些错误保持 HTTP `200` 的 SSE 错误事件，不自动再次调用模型或创建记录。

工坊创建结果不明确时，保留简历选择和 JD，调用者可重新读取历史核对。历史没有新记录只代表该次读取，没有持久创建回执。

面试主作答与重新作答评分均要求四维完整、有限的 0–10 整数评分和非空点评。重评还要求非空参考答案，模型返回非法结构时返回 `502`，不追加重答历史或修改既有参考答案；历史记录中的空评分仍可读取。模型可重试 HTTP 错误的 `Retry-After` 秒数或 HTTP 日期会作为最小等待时间，与既有退避取较大值；等待期间仍受调用总截止时间和客户端取消约束。

### 保存版本与损坏数据

排版保存额外要求携带读取到的 `resume.styleRevision`（请求字段 `styleRevision`）；缺失或失配返回 `409`，不写入任何字段。此令牌只绑定排版、简历与恢复世代，正文保存不会自动推进客户端的排版基线。排版冲突保留本页微调值，需重新加载最新设置并人工合并。

草稿 `style_overrides` 无法解析为对象时，读取保留原始记录、返回 `resume.styleCorrupted: true` 和明确警告，默认样式仅用于修复预览。版本发布、Markdown/PDF/DOCX、作品集及打印均拒绝损坏排版，跳过数字核对不能绕过此限制。用户在编辑页显式选择“使用模板默认排版修复”或保存排版调整后解除限制；修复仍要求原始 `styleRevision` 和数据世代，不能覆盖其他页面的新排版。

`GET /api/templates` 对损坏样式返回 `corrupted: true`；其 `style` 仅为修复预览的默认样式，原始记录保持不变。选择器禁用损坏模板；样式工厂经用户确认载入修复草稿，显式保存后才解除损坏状态。应用、发布或导出损坏模板返回 `422` 与修复提示。打印页加载自定义模板失败时也禁止直接打印，不能默默换用默认模板。

样式工厂经用户确认才载入修复草稿或删除模板。删除自定义模板后，引用它的简历回退到经典单栏，正文及简历级样式覆盖保留。删除结果未知时，使用完整的 `GET /api/templates` 核对当前模板，不自动重复删除。

浏览器打印与服务端导出同样拒绝非空 `corruptedKeys`。“无需核对”只跳过数字和占位符检查。

## 3. 分页

游标分页，稳定排序，不使用 offset：

- 查询参数 `limit`（默认 50，上限 100）、`cursor`（上一页返回的 `nextCursor`）。
- 响应形状：

  ```json
  { "items": [], "nextCursor": null }
  ```

  `nextCursor` 为 `null` 表示没有下一页。客户端在「加载更多」时把上一次的 `nextCursor` 原样回传。`/api/interviews` 与 `/api/interviews/series` 还返回独立统计的 `total`（不受关键词和分页游标影响），用于展示累计场次。
- 参数非法（非数字、越界）返回 `400`。

采用游标分页的还包括投递和准备资料、练习、题库、错题本、模拟面试和题目图谱、项目材料和总结历史、复习卡和复习历史、模型计量日志，以及 MCP 任务列表。项目详情使用 `materials_next_cursor` 返回材料游标。复习详情使用 `attempts` 返回复习记录，并使用 `nextCursor` 返回游标。

历史记录接口 `/api/intros`、`/api/tools/jd-portraits`、`/api/tools/jargon-decodings`、`/api/tools/career-gap-remedies`、`/api/tools/salary-negotiations` 也按 `id` 降序分页，统一返回 `{ "items": […], "nextCursor": "…" | null, "total": 记录总数 }`，`total` 不受游标影响。未传分页参数时返回默认的前 50 条；读取全部历史记录需要逐页请求。

自我介绍历史返回创建时间与发布版 ID、编号和名称。未绑定发布版的历史记录对应三个版本字段均为 `null`。

`/api/resumes` 和 `/api/projects` 返回完整列表。

## 4. SSE 事件协议

长耗时 AI 流程（模拟面试出题、作答评分、自我介绍生成、项目总结）走 Server-Sent Events。响应头为 `Content-Type: text/event-stream`，每 15 秒发一次 `: keep-alive` 注释心跳。

事件类型：

| event | data | 含义 |
|---|---|---|
| `delta` | `{"text": "…", …extra}` | 增量文本，客户端拼接展示 |
| `done` | 业务载荷（如 `{"id": 12, "question": "…"}`） | 成功终态，流随即关闭 |
| `error` | `{"error": "…", "outcome": "not_saved"}`（仅在确认写入前失败时含 `outcome`） | 失败终态，流随即关闭；没有标记时不能据此断定写入结果 |

未预期的流处理异常会在 `error` 文案中附上日志关联 ID。已知业务错误可只返回业务文案；已开始的流通过 SSE 错误事件报告失败，不能再更改 HTTP 状态码。

共享 SSE 客户端兼容非流式 JSON 完成响应，但必须先成功解析 JSON；HTTP 2xx 的 HTML、空正文或损坏 JSON 不触发完成回调，而是报告响应无效，不能据此确认业务已保存。正常 JSON 载荷仍由业务回调校验，非 2xx 保留 HTTP 状态与服务端错误文案，主动取消继续静默处理。

## 5. 备份端点

导出的**密码在 JSON 请求体**；校验与恢复的**密码在请求头**，请求体是加密备份流本身。

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/backup/stats` | GET | 数据统计（各表行数、数据库文件大小），供设置页展示 |
| `/api/backup/export` | POST | 导出 `.rlbackup` 加密备份 |
| `/api/backup/validate` | POST | 校验并预览备份内容，不替换业务数据 |
| `/api/backup/restore` | POST | 替换当前业务数据，成功后切换数据世代 |

### 自定义请求头

- **`X-Resume-Life-Backup-Password`**。校验与恢复需要该头。将密码的 UTF-8 字节编码成无填充的 base64url，例如 `Buffer.from(password, "utf8").toString("base64url")`。请求体直接传入 `.rlbackup` 文件字节。
- **`X-Resume-Life-Preserve-Ai-Config`** — `restore` 专用，取值只能是 `"true"` 或 `"false"`，其他值返回 `400`。**缺省为 `true`**，即完整保留本机当前的 AI 配置。传 `"false"` 会用备份中的 Base URL、模型名等普通设置替换本机设置；用户备份不携带 API Key 或代理密码，需要重新填写。

`validate` 成功响应同时携带 `X-Resume-Life-Data-Generation` 和 `X-Resume-Life-Workspace-Binding`。客户端应保存这两个值，并在首次 `restore` 中原样提交。浏览器恢复请求缺少工作区绑定或身份已变化时返回 `409`，入口检查后还会在恢复事务持锁时复核。

### 导出请求体

```json
{ "password": "<YOUR_BACKUP_PASSWORD>", "confirmation": "<YOUR_BACKUP_PASSWORD>" }
```

将两个占位符都替换为自己的备份密码。请求使用 `application/json`，最多 4 KiB。密码长度为 12–256 个 Unicode 码点，两次输入不一致返回 `400`。成功时返回 `application/vnd.resume-life.backup` 流式附件，`Content-Disposition` 带文件名。

用户导出的 `settings` 行会将 `api_key` 与 `proxy_password` 清空，包括设备绑定的加密值；服务地址、模型名、协议与 OCR 模式等普通设置保持原值。

### 容器内容

加密容器（`.rlbackup`，manifest 格式版本 `1.0.0`）的明文按记录顺序为：

| 记录 | 说明 |
|---|---|
| `{ kind: "manifest" }` | 应用名、格式版本、数据库版本、导出时间、完整表清单、自增序列，以及 `files` 头像清单（`name` / `bytes` / `chunks`） |
| `{ kind: "row", table, data }` | 逐表按 rowid 游标分页导出的业务行 |
| `{ kind: "file", name, index, data }` | 数据库引用且可读取的 `data/uploads/` 头像文件，按 1 MiB 原始字节分块、base64 编码 |
| `{ kind: "end", stats, totalRecords, files }` | 各表行数、总记录数、头像文件数 |

`manifest.files` 与 `end.files` 都是必需字段：没有头像时分别填写 `[]` 与 `0`。头像分块缺失或长度与清单不符时，整次恢复失败。恢复先安装备份中的头像，再提交数据库变更；现库不再引用的头像随恢复清理，失败时还原。

### 恢复的原子性

备份格式、密码、大小、并发与数据世代错误各有对应状态码。恢复未提交且发生服务端异常时，响应为 `500` 并含 `requestId`：

```json
{ "ok": false, "error": "恢复失败，原数据未被替换，请根据关联 ID 排查", "requestId": "…" }
```

每次成功恢复前会先创建一份 SQLite 灾备快照（`VACUUM INTO`）和同名 `.uploads` 头像目录，最多保留 5 份；`snapshotCreated` 返回 SQLite 文件路径，手动回退还需一并还原其头像目录，参见排障指南。

设置页先读取目标工作区及统计，校验备份后由用户确认覆盖范围。成功时返回 `{ok:true,stats,snapshotCreated}`。校验与恢复的 `stats` 都只含备份原有的表。响应丢失或超时时先核对业务数据与灾备快照，再决定是否重新确认。相同的统计不能证明恢复已完成，接口不提供持久幂等回执。

## 投递快照

浏览器采集可在 `POST /api/applications` 中提供 `source_url`。地址须为 HTTP 或 HTTPS，长度上限为 8192 字符。服务端去除 `utm_*`、`gclid`、`fbclid` 参数以及 `#apply`、`#description`、`#details`、`#top` 锚点，保留职位编号所在的其他参数与片段。同一原链接重复创建返回 `409` 和已有 `applicationId`。`GET /api/applications?sourceUrl=...` 返回 `{application:{id,company,role}|null}`。列表及详情包含 `source_url`，旧记录为 `null`。

扩展确认投递时向 `PATCH /api/applications/[id]` 发送 `{confirm_submission:updated_at,resume_id,resume_version_id}`。服务端核对读取时的更新时间、意向阶段和首次投递状态，再原子更新关联发布版并生成快照。状态已变化返回 `409`，用户重新读取后核对。该请求沿用会话、来源、工作区和数据世代校验。

`POST /api/applications` 与 `PATCH /api/applications/[id]` 的 `resume_id`、`resume_version_id`、`interview_id` 和 `interview_series_id` 指定记录时须为 JSON 数字类型的正安全整数，格式无效返回 `400`。`resume_id`、`interview_id` 和 `interview_series_id` 可传 `null` 或空字符串解除关联。新绑定一份简历时，省略版本会选用它最新的发布版。PATCH 保留同一简历且省略版本时沿用已绑定版本；显式清空版本则重新选择该简历最新的发布版。

投递 POST/PATCH 的请求体必须为 JSON 对象；提供的 `company`、`role`、`salary_range`、`jd`、`next_interview_at`、`notes` 必须为字符串，错误类型（含显式 null）返回 400，不丢弃字段后创建或部分更新记录、阶段及投递快照。领域写入也执行相同校验。省略可选字段仍沿用创建默认值或 PATCH 保持原值；空字符串仍可清空可选文字，公司与岗位仍要求非空。首尾空白按既有规则清理，内部空格、换行、标签和实体字面量保持原样。文字字段的 null 拒绝与上述关联 ID 的 null 清空语义分别处理。

新建 `stage=applied` 的投递，或首次从其他阶段切换为 `applied` 时，服务端在同一事务中保存当时已落库的关联简历与本次 JD。每条投递只有一份固定快照；普通编辑、重复标记、阶段回退后再次投递和更换关联均不覆盖快照。未关联简历时仅保存 JD 和时间。历史已投递记录不会因普通编辑自动补造快照。内容损坏或合并后的记录超过备份容量时，整次保存回滚并返回 400。

`GET /api/applications/[id]/versions` 按需返回 `submitted`（`captured_at`、`resume`、`jd`）和 `current`（`resume`、`jd`、`warnings`）。没有快照时 `submitted=null`；没有对应简历时 `resume=null`。列表仅提供 `submitted_at`，不附带快照正文。快照字段不在 POST/PATCH 输入白名单中。

看板和面试日历均可回看投递版。差异按模块 key 对齐，比较正文、内联加粗/列表标记、模块顺序及 JD；头像、页面模板和间距不参与差异统计。

删除投递会级联删除其快照、阶段履历、真实面试轮次与复盘、准备待办及资料关联。简历与发布版、独立准备素材及已导出的错题、复习和练习保留。

## 岗位诊断历史

`POST /api/resumes/[id]/diagnose` 每次追加独立记录，保存岗位标识、岗位名称、JD、报告和模型调用前读取的简历正文快照。请求支持 `jd`、可选 `job_title`、已有岗位的 `job_id`，以及创建独立岗位的 `new_job=true`；已有岗位可修改 JD 后继续诊断。未指定岗位标识时默认复用相同 JD 的岗位。编辑器发起诊断前等待简历保存成功，基本身份联系方式仍不发送给模型。

诊断需要原样保存完整快照，调用模型前使用与历史读取、备份相同的存储结构校验。旧快照缺少归档字段、基本信息容器损坏或标题／模块排序类型错误时返回 `422`，提示核对修复后重新发布或恢复有效备份；不消耗模型调用、不写入不可读报告、不清洗原版本。仅排版异常不影响诊断快照归档。此要求独立于其他生成入口只读取职业材料的校验。

所选发布版本没有职业模块（仅含基本信息或零模块）时，在调用模型前返回 `422`，提示补充经历、技能等职业模块并重新发布后再诊断；不产生新报告。仍有职业模块但其内容为空时，可正常评估其信息缺失。自我评价 `text` 与技能 `items` 的模型改写建议使用显式空字符串 `item_id`；经历 `description` 则使用原条目 ID，不能混用模块 key。

简历模块保存拒绝同一经历列表内重复的非空显式 ID，也拒绝同一经历内重复副项 ID；缺省或空 ID 仍按既有规则生成，不自动给旧记录重新编号。诊断改写建议必须定位唯一模块和唯一经历；旧重复快照中的歧义建议整份拒绝，当前草稿目标重复时不应用建议或记录采纳，避免一次改写覆盖多个公司的正文。

`GET` 返回 `current`、同岗位的 `previous` 和不带快照正文的 `history`，也提供顶层 `jd`、`report`、`created_at` 字段。默认选中最新记录；可用 `job_id` 查询该岗位最新记录，或用规范正十进制安全整数 `diagnosis_id` 读取指定历史版本。首次诊断的 `previous=null`。

`PATCH` 接收 `diagnosis_id`、`module_key`、`suggestion_index` 和 `value`，记录建议被采纳时实际保存的文本和时间。服务端校验建议归属和简历已保存内容，未保存或已被其他修改覆盖时返回 409；重复采纳记录不重复计数。采纳只更新采纳记录，诊断报告和快照保持不变。历史界面同时展示曾采纳情况与当前文本保留情况；评分差异只比较同岗位相同模块，JD 变化单独提示。

## 6. 端点清单

投递准备页使用 `GET /api/applications/[id]/preparation` 返回投递信息、各类资料的前 5 条（含 `total`、`nextCursor`）与待办。`resources` 接口接受 `kind=diagnosis|intro|portrait|interview|series|notebook`，`candidates=true` 查询可关联的历史资料，沿用游标分页；POST/DELETE 的 JSON 为 `{ "kind": "intro", "id": 12 }`，取消关联不删除原资料。两种写入成功响应均为 `{ ok: true, preparation }`；写入和完整准备页快照读取都在同一事务内完成，成功后客户端可直接用该快照更新页面，不必再发起一次 GET，读取失败则写入一并回滚。`tasks` 的 POST 接受 `title`（1–200 字），PATCH 接受 `id`、`done`（布尔值），DELETE 接受 `id`，跨投递修改返回 404。

准备页将准备资料和待办绑定到当前投递。写入结果未知时可先刷新资料核对，待办标题不能用来推断提交归属。

诊断、自我介绍、JD 考点画像、模拟面试的生成接口支持可选 `application_id`。服务端校验投递存在且简历/JD 与当前投递一致，生成结果与资料关联在同一事务内保存；生成期间投递变更则拒绝归档。历史资料只按明确选择关联，不按相同 JD 推断投递。资料关联与待办随业务备份保留。

### 上场计划（岗位准备清单）

工具箱入口为 `/tools/preparation`，可搜索选择投递岗位，也可从投递准备页带 `applicationId` 直接进入。`GET /api/tools/preparation-plans/[id]` 返回当前岗位、`contextKey`、`generatedAt`、`stale` 与清单 `steps`。首次读取不创建清单；`POST` 提交 `{ contextKey }` 生成或更新，同一岗位上下文重复生成保留手动训练进度。`PATCH` 接受 `{ contextKey, key, done }`，只允许更新可执行的手动训练项。输入错误返回 400，岗位不存在返回 404，其余异常为 500 + requestId；写入及返回快照共用事务。

清单根据已保存资料生成，无需调用模型。资料仅认明确归属本投递且匹配当前 JD、简历发布版的记录；自我介绍须有可读的双版本，考点画像和诊断须可读取。进行中的模拟面试提供继续入口，完成后自动更新进度。缺失资料可逐项调用已有生成接口，传递当前岗位、JD 与发布版本；练习题优先采用该岗位画像中的具体问题。每项分钟范围与剩余总时长均为一次整理或练习的参考估算。

手动训练完成记录保存于 `application_preparation_plans`，按岗位隔离，纳入业务备份并随投递级联删除。岗位、JD 或简历版本变化会使旧清单失效，重新生成后重新记录训练进度。网络或坏确认不显示为完成，先刷新清单核对后再继续；切换岗位或离页后的迟到响应不替换当前计划。

### 真实面试逐题复盘

`/api/applications/[id]/interviews/[interviewId]/review` 只接受属于该投递的真实面试轮次：

- `GET` 返回 `{questions,input_hash,material_error,latest,selected,history}`；`questions` 是当前草稿，材料有效时 `material_error=null`，`input_hash` 覆盖逐题记录、公司、岗位、JD 和固定简历的职业上下文，`latest` 是最新确认快照。`?recap_id=123` 可读取该轮的指定历史快照到 `selected`；提供时必须为规范正十进制安全整数。每份快照的 `exports` 标记已加入的错题、追练套题 ID 与已创建的待办；必填的 `source_context` 返回 `{company,role,round_name,jd}` 四个文本字段，旧记录未保存资料时为 `null`，明确为空的 `jd` 保持空字符串。
- 已有投递时间时只使用当时保存的简历快照；当时未关联简历则保持无简历背景，不使用之后补关联的版本。尚未固定投递快照时使用当前绑定的发布版。职业字段损坏时，`GET` 仍返回 `200` 和已有逐题记录／历史复盘，但 `input_hash=null`、`material_error` 为修复提示，不伪造空材料摘要。保存逐题记录、生成前及保存生成结果前仍严格检查完整性，损坏返回 `422`；摘要必须是 64 位十六进制字符串，空值或非字符串返回 `400`。
- 复盘生成请求取消时返回 `499`，不归档晚到结果、不修改已有快照或导出关联，并释放命令锁。未取消的模型错误仍返回 `502`，可按原记录重试。
- `PUT` 接收 `{expected_hash,questions}`，每题包含必填的 `question` 和可留空的 `answer`、`stuck`、`feedback`。最多 20 题，每字段最多 2000 字，总计最多 32000 字。空数组可清空草稿；版本冲突返回 409。
- `POST` 接收 `{expected_hash}`。至少保存一题后，一次 AI 调用生成 `mistakes`、`drills`、`resume_suggestions`，各条用 `question_index` 指向确认时的原题。结果和原题以不可变快照保存；同一完整输入重复确认直接返回已有结果，相关投递上下文变化后可生成新结果并保留历史。保存或确认使用过期摘要、或生成期间逐题记录或投递上下文变化均返回 409，不保存过期结果。模型只读取简历的职业字段（已投递时读取当时快照，尚未投递时读取绑定发布版本），排除全部基本身份、联系方式、文档标题和排版字段，不修改存储快照。AI 结构无效返回 502。
- `POST .../review/export` 接收 `{recap_id,action}`，`action` 为 `mistakes|drills|resume_suggestions`。用户确认后分别批量加入错题本、创建可直接开始的追练套题、创建本投递的简历修改待办；同一复盘版本重复请求不会重复创建。导出依赖已存复盘和所属轮次，不因当前简历材料损坏失败；回包中的 `input_hash`／`material_error` 与 GET 一致。追练响应另含 `drill_id`。跨投递或跨轮次返回 404。
- 新复盘在保存结果的同一事务中记录生成时的公司、岗位、轮次名称及 JD。导出追练使用该版本的 JD（包括明确为空的 JD），错题来源和追练标签使用当时名称；后来修改投递或轮次、删除导出目标后重新导出均不改变这份来源。旧复盘没有保存这些资料时仍可导出，JD 留空并标注“生成时岗位资料未保存”，不从当前投递回填。已导出的独立记录不自动重写。

逐题草稿与确认快照通过 `application_interviews` 关联原投递；删除轮次会级联删除它们。已确认导出的错题、练习与待办作为独立记录保留。

### 模拟面试首题的材料提交边界

`POST /api/interviews` 使用请求开始时指定的发布版，省略版本时使用当时最新的发布版。若保存前简历、版本归属、模型使用的职业材料或关联投递的 JD、绑定发生冲突，流以 `error` 结束，不发送首题或创建场次。

另行编辑草稿、发布其他版本或修改未发给模型的排版和身份字段，不影响这次请求。发生冲突时可先读取历史，核对材料后重新开始。

### 模拟面试逐题作答的提交依据

`POST /api/interviews/[id]/answer` 保存前会核对场次配置、题目、已答历史，以及本次评分实际使用的简历材料和前轮反馈。若这些依据发生变化、当前题已答或已有下一题，客户端收到 SSE `error`。流已开始，此错误通过事件发送。

评分、收藏空字段补齐、下一题或面试结束状态在同一事务中保存。冲突时可保留回答草稿，重新读取场次再提交。固定版本只使用该版本的职业材料，未绑定版本的历史场次使用当前草稿。

### 模拟面试参考、重答与报告的职业材料复核

逐题 `reference`、`retry` 和场次 `finish`、`evaluator-report` 使用本次生成开始时的职业材料。保存前若材料、版本归属或可读性发生变化，返回 `409`。参考或重答的题目已删除时返回 `404`。

同编号、同原答的已保存重答可直接读回，即使材料后来发生变化。因材料冲突未保存的重答可在核对后使用原编号重试。

### 模拟面试 ID 边界

`POST /api/interviews` 的 `resume_id` 和 `POST /api/interviews/[id]/answer` 的 `turn_id` 必须是 JSON 数字类型的正安全整数。格式无效返回 `400`。

单场、进阶面试及其题目的路径 ID 都要求正安全整数，格式无效返回 `400`。找不到场次或系列返回 `404`。参考与重答的题目不存在或归属不符也返回 `404`。作答端点对已答题、无对应题目或已结束场次返回 `400`。

### 模拟面试原答评分与报告汇总

详情 GET 按原值读取四维完整、有限的 0–10 数字评分，保留历史小数，不取整或回写。未答题的空评分列或旧 `null` 仍显示为无评分；已答题缺分，或任意题的非空评分 JSON／结构损坏时，该题返回 `scores:null` 和非空 `scores_error`，原题原答及其他合法评分仍可查看。此显示占位不表示原存储已清空；客户端拒绝同时携带有效评分和错误标记的矛盾回复。原答视图显示核对提示，独立重答历史继续按自身状态读取，重答不会修复或覆盖原评分。

`POST /api/interviews/[id]/finish` 要求每道已作答题都有有效原评分，缺失或损坏时在模型调用前返回 `422` 和具体题号，不生成部分平均分或零分报告。未答题不参与汇总；合法小数直接参与各维平均，仅最终均值保留一位小数，综合分按五维规则计算。模型等待期间评分变化返回 `409`，不提交过期报告。核对或恢复有效原记录后，用户可明确再次生成；读取已有完整报告不会重算或改写其存储值。独立录用评估只使用原始问答，不依赖旧分数。

### 模拟面试报告与反问保存回执

`POST /api/interviews/[id]/finish` 成功返回 `{interview_id,report,evaluator_report,finished_at}`，没有独立评估时 `evaluator_report` 为 `null`。`POST /api/interviews/[id]/reverse` 成功返回 `{interview_id,ok:true,reverse}`。`interview_id` 标明结果归属的场次。

响应丢失、格式不完整或反问与所发问题不符时，保留草稿并通过详情 GET 核对。两个端点都没有持久幂等编号，一次未读到结果仍可能有写入正在进行。

### 模拟面试重答

`POST /api/interviews/[id]/turns/[tid]/retry` 接受 `{answer}`，可携带 UUID 格式的 `Idempotency-Key` 请求头（大小写归一）。成功返回 `{retry,retries,reference}`，其中 `retry` 为本次提交对应的版本，`retries` 为提交时的完整历史；`reference` 是原题参考，重答参考仅属于 `retry.reference`。

- 相同题目、相同编号和回答再次提交时直接返回已保存结果，不追加历史或再次评分；应用重启后仍可恢复。相同编号用于不同回答返回 409，非法编号返回 400。未传编号时保持每次独立重答的兼容行为，不按相同文本去重。
- 同一应用进程中，相同题目与数据世代的相同编号仍在评分时返回 409，稍后可用原编号重试；失败和完成后释放在途状态。提交事务再次检查该编号，避免并行提交重复写入，但不承诺多进程部署下所有模型调用都去重。
- 响应中断时调用方应保留编号；修改提交内容或已确认成功后的主动新作答使用新编号。原题、简历、JD、追问上下文及数据世代发生冲突时沿用现有保护，不能用旧页面覆写已恢复数据。
- 详情 GET 和重答回复中的历史为显示投影：旧记录缺失的 answer、comment、created_at 补空字符串，缺失 scores 补 null；已有空日期、无分数、小数分、长正文与缺参考保持兼容，不裁剪或转换错误类型。读取不回写；追加使用原存储记录，保留已有字段和扩展字段。
- 非数组、不可解析、字段类型损坏或重复编号的历史不可追加：调用模型前和提交事务内均校验，返回 422 并保留原记录。详情 GET 仍返回原题原答，并将该题 retries 置为安全显示用的空数组、附上 retries_error 提示；这不表示原历史为空，页面暂停重答，需刷新核对或恢复有效备份。客户端只在回执编号、实际提交正文和对应历史记录一致时确认成功，不用历史末条替代缺失回执。

### 首页今日重点

`GET /api/home/priorities` 接受可选的 `time_zone`（默认服务器本地时区，首页发送浏览器时区），返回 `{date,items}`。`date` 为该时区的 `YYYY-MM-DD` 日期；`items` 最多三项，不足时不补数，每项含 `id,kind,title,reason,badge,urgent,href,action`，`kind` 为 `interview|materials|review`。端点需要登录，所有响应禁止缓存；无效时区返回 400，读取异常返回统一 500，不以空列表掩盖失败。

顺序为：48 小时内面试、逾期复习、7 天内面试、缺失发布版简历或 JD、今日复习、其他准备资料。同一岗位的面试和资料缺口合并，全部到期复习合为一项；同一优先级的岗位按最近面试时刻、投递 ID 排序。已终止投递不推荐，Offer 岗位仅保留真实待面试提醒。资料只认投递明确关联的发布版本、自我介绍、JD 画像和简历诊断。

存在轮次记录时，只从 `scheduled` 轮次中选最近的未来时刻，取消、完成、无效和过期轮次不回退到遗留汇总时间；没有轮次时使用 `next_interview_at`。筛选和后续比较统一解析时间，带时区值按实际时刻处理，历史无时区时间沿用服务器本地时间语义，展示使用请求时区；读取不改写排期。正投递 ID 链接到对应准备页，历史零／负 ID 链接到投递看板，复习项链接到 `/reviews`。

### 间隔复习

- `GET /api/reviews`：`scope=due|all`（默认 due，包含逾期）、`source=all|notebook|remedial`、`time_zone`（IANA 时区，可选，默认服务器本地时区）、`limit`（1–100）、`cursor`。返回 `{items,nextCursor,summary}`；按存储到期日、ID 升序分页，条目的 `sort_date` 明确返回存储排序日期，游标基于该字段。未复习卡的展示 `next_review_date` 为用户当地今日，不能据此推断游标或排序。summary 为全局到期/来源/逾期/今日已复习题数，今日已复习按题去重，来源数量为到期题分区。
- `GET /api/reviews/:id`：返回题目、掌握程度、排期、原作答/参考/点评和历史 `{attempts,nextCursor}`；历史按 ID 倒序，支持 `limit/cursor/time_zone`，界面在主动回忆阶段不展示参考或历史。
- `POST /api/reviews/:id`：`{answer,grade,expected_review_count,request_id,time_zone?}`；answer 为 1–20000 字，grade 为 `again|hard|good|easy`，request_id 为每次提交生成的 UUID。返回 `{card,attempt}`；相同请求重试幂等，复习版本过期或复用编号提交不同内容返回 409。排期与历史在一个事务中保存，不覆盖原作答快照。
- `GET /api/reviews/:id/requests/:requestId`：按复习卡 ID 和原提交 UUID 只读返回 `{request_id,card,attempt}`；`card` 为当前排期，`attempt` 为该编号对应的原答与自评，后续复习或追练转收藏不改变原提交身份。未找到返回 404，非法 ID/UUID 返回 400，所有响应禁止缓存；不创建历史、不推进排期、不按同文回答或最近记录认领。
- 保存从同一事件同步串行并固定原答、自评、版本与编号；正常回包也按编号核对，坏回包、网络、408、5xx 和409先只读恢复。坏读取或串卡/编号/原答保留未知锁；只读404不证明在途写入不会完成，用户只能显式重试同一编号与同一正文，不自动重投或换稿换编号。409 后确实找不到本次提交才重载最新进度，保留草稿和自评；已确认保存后的历史刷新失败独立显示，重读不重复保存。详情和历史续页整份核对同一卡片、完整字段、递减历史 ID 及真实尾游标，拒绝坏页并保留原游标。
- 错题收藏即入列；追练题首次 AI 评分成功后入列；普通练习需要收藏后才加入。未复习卡始终纳入用户当地今日待学习队列，首次复习后才开始固定排期和逾期统计。收藏已在复习的追练题会沿用卡片和历史，删除原练习不影响已收藏题的复习。错题本列表与练习详情提供 `review_card_id`、`review_mastery`、`next_review_date`。
- SM-2 四档自评对应质量分 1/3/4/5：成功间隔为 1 天、6 天、之后乘难度系数，遗忘重置至 1 天；难度系数下限 1.3，间隔上限 365 天。按实际复习日和浏览器时区安排日历日期；掌握程度是复习进度标签，不是科学测得的记忆概率。
- `review_cards` 与 `review_attempts` 随加密备份导出与恢复。复习卡由符合条件的收藏或评分流程创建。

### 简历版本树

简历版本使用 `resume_version_id` 绑定已发布快照。新建投递、模拟面试、自我介绍、简历排雷和简历诊断时校验版本归属；省略版本则绑定当时最新已发布版本，未发布时返回 400。后续回答、重新生成与进阶续轮沿用原绑定。编辑器诊断显式选择已发布版本，投递准备页诊断使用投递绑定版本。

`GET /api/resumes/[id]/versions` 返回 `{ versions, base_version_id, draft_revision }`；列表仅包含版本 ID、所属简历 ID、版本号、父节点、名称、说明和发布时间，不含 `snapshot`。正文和排版快照经 `GET /api/resumes/[id]/versions/[versionId]` 按需读取。`POST` 接受 `{ name, description?, draft_revision }`，发布成功后将草稿来源推进到新版本。`POST .../[versionId]/branch` 接受 `{ draft_revision }`，将历史版本载入草稿；并发修改返回 409，不覆盖新草稿。版本本身没有编辑或删除接口。

`GET /api/resumes/[id]?format=autofill` 返回已保存草稿的 `{title,groups}`。传入 `version` 时使用该简历的指定发布版，每组包含 `type`、`title` 和 `{key,label,value}` 字段，富文本转换为保留换行的纯文本。草稿包含无法解析的模块时返回 `422`，版本参数格式无效返回 `400`，找不到简历或所属版本返回 `404`。

### 数据库与备份兼容

数据库结构版本为 `19`，包含业务表、本机运行表、认证表、索引、触发器与搜索结构。空数据库在事务中初始化。完整 v1 至 v18 数据库经校验后原子升级，保留已有业务、MCP 草稿与回执，失败回滚。已有 v19 数据库也须通过完整结构与外键校验。

加密备份接受 manifest 格式 `1.0.0`、加密容器头 `1` 和数据库版本 `1` 至 `19`，必须包含对应版本的全部业务表、序列、头像清单与结束计数。以下表随其引入版本开始进入备份；更早版本恢复后保持为空，不从当前资料或正文外观补造历史，旧格式也不能夹带新表。

| 引入版本 | 业务内容 |
| --- | --- |
| v4 | 真实面试复盘生成时的岗位资料快照 |
| v5 | 项目材料 DOCX 表格来源 `project_material_table_provenance` |
| v7 | 岗位准备清单 `application_preparation_plans` |
| v8 | 面试题目图谱及撤销快照 `interview_question_graphs` |
| v11 | 独立补充笔记 `notebook_notes`，原题快照保留 |
| v13 | 仓库证据历史 `project_repository_evidence`，包含原文与材料快照 |
| v19 | 投递的职位原链接 `application_sources` |

来源记录须通过严格 JSON 结构、正文哈希、项目归属及 UTF-16 标识范围校验，导出、暂存和恢复提交前均检查，损坏记录整份拒绝且不覆盖现库。合法来源 JSON 原样往返；无记录表示未知，明确的空标识数组仍保留。

认证凭证、会话、本机创建与导入来源回执，以及所有 `mcp_*` 运行表不进入用户业务备份。恢复事务清理本机创建与导入来源回执，清除 MCP 草稿、响应缓存、批量结果及其分块、任务载荷和上传块，移除租约并更换数据世代；MCP 创建及生成请求的防重墓碑保留，旧文件产物同步失效，失败一并回滚。恢复前的本机原库灾备快照仍可能包含这些运行数据。

MCP 生成请求原子认领、跨进程去重，草稿和成功状态同事务提交；重复请求重放缓存，不再调用模型。缓存保留期、升级和恢复后的使用限制见 [MCP 接入](MCP.md)。

### 项目目录删除与新建

删除项目会级联删除材料、总结与来源历史、项目练习及其作答。与被删除练习直接关联的复习卡和历史一并清理。独立收藏的快照及复习、已摘取到简历的内容保留。项目创建不提供持久幂等回执。

### 项目总结增量更新

总结保存返回 `revisionId`、`summary` 和 `summary_updated_at`。页面可回读同一项目核对已保存正文和版本。当前档案内容相同不等于本次请求的独立回执。

`POST /api/projects/[id]/summarize` 和仓库扫描的 SSE `done` 返回 `summary`、逐段 `comparison`（`new`/`changed`/`conflict`）、`materialChanges`、`materialFingerprint` 和 `revisionId`。`PATCH /api/projects/[id]` 保存总结时可带 `expectedRevisionId` 与 `proposal: { generated, acceptedKeys, source, materialFingerprint }`；携带的总结版本失配，或草稿对应的项目身份、生成时名称、材料与当前项目不符，均返回 409。逐段采纳会更新 AI 基线；保存文本恰好与本次新稿一致时也记录该文本来源，但未采纳的不同文案仍留在当前档案。首次草稿中直接改写 AI 文案会记录其原稿基线。纯手动保存、或未采用新稿内容的确认，不会把新材料标记为已总结。`GET /api/projects/[id]/summary-history` 按 ID 倒序返回 `{projectId,items,nextCursor}`，支持 `limit/cursor`，`projectId` 精确绑定路径中的项目身份。项目详情材料列表只返回元数据并支持 `limit/cursor`，单份正文通过 `GET /api/projects/[id]/materials/[mid]` 按需获取；材料编辑必须携带 `revision` 对应的 `expectedRevision`，过期返回 409。

`materialFingerprint` 是需原样透传的 64 位摘要，同时绑定项目 ID、生成开始时的名称和材料快照；保存时在事务内复核。同名且材料完全相同的不同项目也不能共用草稿。完整总结、简历三要素和源码扫描均遵循此规则；生成中或生成后改名须重新生成。旧版仅绑定材料的未采纳草稿升级后也须重新生成，已保存档案、历史和材料快照格式不受影响；无关时间戳、其他项目变化及同名写入不会使新指纹失效。

新生成总结区分深度面试分析与简历素材：五维字段每项最多 1,000 字，可分段展开有依据的机制、取舍与 STAR 过程；`techStack`、`brief` 各最多 200 字，`achievements` 最多 10 条、每条最多 300 字，文本总量最多 8,000 字。成果共享项目标题，不逐条重复项目名；明确有来源的项目整体发布状态在 `brief` 统一说明，局部任务的环境、分工与验证状态仍保留在对应成果中，不从版本号或单个未发布版本标题推断整项目状态。源码扫描对超长输出最多请求一次精简，与首次生成共用五分钟截止时间；修正后仍完整校验，不合格时报告具体字段与原因。

项目详情以项目 ID 隔离编辑。材料分页和刷新不会推进当前编辑正文的基准版本。新增、编辑或删除材料已获确认而列表刷新失败时，可单独重试读取，不重复写入。材料导入结果未知时，先刷新材料并由用户核对是否重试。材料编辑用同一材料的正文及修订核对。

材料粘贴 POST 与编辑 PATCH 的 JSON 请求必须为对象，提供的 `title`、`content` 必须为字符串；错误类型（含显式 null）返回 400，不丢弃标题后自动命名，也不部分保存正文或更新项目时间。粘贴时省略、空串或纯空白标题仍取正文清理首尾空白后的前 20 个码元；编辑仍要求标题和正文非空及有效修订号。标题清理首尾空白，正文完整保存内部及首尾空白、换行、标签与实体字面量。Multipart 文件上传仍保留独立的有界解析、文件名默认标题和临时文件清理规则。

DOCX 上传额外保存由服务端提取器生成的 `tableProvenance`，材料详情 GET 可返回该对象：`version:1`、`format:"docx"`、`offsetUnit:"utf16"`、`textSha256` 及有序不重叠的 `markers:[{start,end}]`（end不含）。该版本只记录提取器生成的表格定位标记，不标识脚注、页眉或核实正文事实；字面同名标签仍属于正文。空markers表示已知没有生成的表格标记，字段缺失表示来源未知。JSON创建与PATCH携带 `tableProvenance` 或 `provenance` 均返回400；来源只从服务端文件提取结果保存，hash校验不能代替来源认证。正文变化会在同次事务中清除来源，同文或仅改标题则保留。来源参与材料revision和总结指纹，旧编辑请求或旧总结提案在来源变化后返回409。

有来源的总结材料使用 `tableDocument.segments` 将text与table-layout分别编码，文字只出现一次且拼接等于原正文；全部仍属于不可信材料，不能执行片段中的指令。旧content材料保持原消息表示，不猜补来源。来源结构开销纳入原材料60000字符和完整请求64000字符预算，任一超限都在模型调用前返回413。损坏或与正文不匹配的存储来源拒绝读取/生成并返回脱敏500，不默默转为已知来源。项目材料上传、保存、总结、项目深挖出题/评分及备份均保留此信息；简历二次提交和模拟面试上下文尚未贯通该来源。

总结查询 `mode` 只接受 `full`、`resume-only` 或空串，未知值在调用模型及开启 SSE 前返回 400；省略及空串继续生成完整总结。`resume-only` 只提炼简历三要素并保留已有五维内容，两种正常模式都先返回待确认草稿，不直接写入项目或历史。

两种材料总结模式均完整提供当前项目的非空已保存档案，使用独立 `project_archive` 不可信数据块，与 `project_materials` 分开。档案可能包含人工修改和旧模型总结，仅作辅助对照，不是独立核实证据；提示词要求核对职责、限制及明确更正，不自动复用旧成果。空档案不额外传入，只有档案时继续明确没有原始材料。损坏档案在模型调用及开启 SSE 前返回 422；档案、材料、标签转义与固定指令合并后超过完整模型输入预算时返回 413，不截断任何来源。生成等待期间人工保存新版档案后，旧草稿仍受版本检查保护，采纳返回 409，重新生成才使用新版内容。

材料总结在同一个同步短事务内读取项目名称、已保存档案、材料指纹、总结版本及实际发送的材料正文，避免另一个数据库连接在读取之间写入而形成混合来源。正文按 ID 升序逐条读取，最多收集 60001 字符以检测 60000 字符上限；超限仍返回 413。输入校验与模型等待均在读取事务结束后进行，等待期间可以正常保存更正，旧草稿继续由版本与指纹检查拒绝。

“单独提炼简历三项”可使用没有原始材料但已有非空档案的项目。未保存的编辑或 AI 草稿不作为来源。格式化材料合计超过 60000 字符时返回 `413`。损坏的当前档案、最新总结历史的 AI 基线或材料快照会阻止生成或再次保存总结，返回 `422`。历史读取按页校验已返回的总结和 AI 基线，保留原存档。

`PATCH /api/projects/[id]` 的 `summary` 若提供，必须包含全部当前字段：正文各字段为字符串，`achievements` 为字符串数组；缺失字段、错误类型、未知字段、`null` 和数组根结构返回 400，不修改项目或新增总结历史。合法空字符串与空数组允许主动清空，总结采用整体替换语义。仅修改项目名称时可省略 `summary`。

`POST /api/projects/[id]/evidence-sources` 接受 `{repoPaths: string[]}`，原始数组须含 1–32 个非空目录，沿用仓库扫描的路径校验与受限源码读取，返回 `{sourceFiles}`，不调用模型或保存项目档案。每个文件含 `locator`、`content`、`truncated`、`capturedAt` 与 `receipt`；回执绑定当前数据世代、项目与全部文件字段，有效期一小时，服务重启后失效。创建练习时原样提交所选文件，不以客户端路径重新读盘。

`POST /api/projects/[id]/evidence-drill` 与 `/evidence-drill/recommend` 必须且只能选择一种依据：材料用 `materialId`、`revision`、`startLine`、`endLine`；代码用完整 `scanFile`、`startLine`、`endLine`；已保存档案用 `summaryKey`、完整 `summaryContent` 和连续原文 `summaryQuote`。摘录限 1–280 字，材料和代码行号从 1 开始。服务端核对材料修订、代码回执或当前档案正文；失配返回 400，项目不存在返回 404，损坏档案返回 422。题目保存来源、版本、定位和摘录；Word 材料仅保留所选范围的服务端表格来源，有定位说明时按顺序分别保存正文与定位片段，每段使用 JSON 字符串引用，避免提示词转义改变来源归属。普通正文与来源未知分开，未选择的表头和合并关系保持未知。后续评分及收藏复习使用已保存快照。

手动创建另需 `mode`、`baseline`、`change`：方式来自共用追问清单，原条件最多 80 字，变化条件最多 100 字，自定义变化不能为空。返回 `201 {id,count:1}`；同一项目内完全相同的依据与条件复用已有练习。智能推荐另需整数 `count`（1–5），成功返回 `201 {id,count,questions}`；材料不足可少于请求数量，每题附同一依据快照。模型等待不占用数据库事务，保存前重新核对依据；等待期间依据变化或项目删除返回 400，不保存题目。同项目已有推荐在运行时返回 409；模型输入超限返回 413，调用或返回题目校验失败返回 502，不保存部分结果。

目录浏览 `GET /api/projects/[id]/scan-repo?action=browse&path=...` 先验证项目 ID 与存在性；省略或空白路径时使用宿主用户主目录。指定目标不存在返回 `404`，目标为普通文件、系统报告 `ENOTDIR` 或路径含 NUL 返回 `400`，权限不足（`EACCES`／`EPERM`）返回 `403`，其他读取异常使用统一脱敏 `500`。失败不会改为浏览主目录，也不会伪装成空目录成功。成功返回 `currentPath`、`parentPath`、`drives`、`entries` 和 `truncated`；可见子目录按名称选取最多 200 项，再将带代码工程标识的目录排在前面，超过上限时 `truncated: true`。个别子目录的标识探测失败不阻止父目录列表。页面显示读取失败目标并禁用确认，显式重试同一目标；列表截断时提示可取消后输入完整路径重新浏览。浏览与重试不启动扫描或写入项目材料。

目录浏览取消时返回 `499`，已提交的文件系统操作返回后才可继续清理。

仓库扫描和关联预检的 `repoPaths` 原始数组最多 32 项（包括重复项），超过限制返回 400；等价路径在读盘前去重，之后仍按真实路径去重。`POST /api/projects/[id]/scan-repo?action=check-relation` 返回 `isRelated: true | false | null`、`reason` 与 `method: single | model | cli | heuristic`。`null` 表示无法确认关联，`heuristic` 表示模型/CLI 未能给出有效结果后使用启发式判断；界面需在未知或不相关时取得用户明确确认后继续。预检请求失败也必须明确确认，取消覆盖预检、确认等待和扫描全流程。

扫描与关联预检支持 `preferredCli: auto | codex | claude | custom`（默认 `auto`）。`custom` 必须提供 `customCli: {command: string, args?: string[]}`；其他模式不得夹带该字段。`command` 是命令名称或绝对路径（不加外层引号），最长 2048 字符；`args` 默认为空数组，最多 64 项、每项最多 4096 字符，程序与参数总计最多 16384 字符，不含控制字符。Windows 批处理另拒绝无法安全引用的字符及过长命令。结构错误在任何外部调用前返回 400；程序缺失等启动前配置错误通过扫描 SSE `error` 回传，不记为服务器 500。

`custom` 在扫描与关联预检中均使用同一配置，不调用自动探测的内置 CLI，也不将关联预检发给应用内模型。预检失败保持 `null / heuristic` 确认流程。扫描成功 `cliUsed` 为 `custom`；`GET /scan-repo` 仍仅探测内置 Codex / Claude，Auto 不会自动选用浏览器保存的命令。输入一律走 UTF-8 stdin，固定参数不进行 shell 拆分或提示词替换；输出使用现有文本 JSON 解析与八字段校验。具体接入和保存方式见 [自定义客户端](CUSTOM-CLI.md)。

源码扫描将本项目的非空已保存档案以独立 `project_archive` 转义块传入 CLI stdin，标为辅助对照、非独立核实证据；源码仍是判断实现的依据。档案与旧总结不能证明个人主导或实际上线。档案 JSON 损坏时在扫描及 SSE 前返回 422；档案序列化、标签与转义后独立上限为 40000 字符，超限返回 413，不截断档案、不启动 CLI，既有源码采集额度保留。直接领域扫描同样在探测和启动 CLI 前校验；空档案不附加上下文，目录关联预检不依赖档案。生成等待期间保存新版档案后，旧提案继续受版本检查保护，采纳返回 409，重试使用新版档案。

过滤和裁剪后至少需要一个文件含有非空白正文。若所有仓库都缺少正文，扫描通过 SSE `error` 提示“未采集到可用的源码或文档”，无需模型调用，项目和总结历史保持原值。可补充材料后重试。

扫描路由在请求 JSON 读取与路径校验完成后，用同步短事务一起读取当前项目名称、档案、材料快照和总结版本；不把请求体读取前的旧档案配上之后的新版本号。此时项目已删除返回 404，最新档案损坏或超预算分别返回 422／413；目录关联预检同样在读完请求体后复核项目存在。请求体收取、关联模型与 CLI 等待均不持有此读取事务，开始扫描后的修改仍由草稿版本和指纹在保存时复核。

### 设置与本地代理

`GET /api/settings/mcp` 返回本机 MCP 环境诊断、配置预设、目录和运行摘要。`POST /api/settings/mcp` 仅接受 `{preset,format}` 的 JSON（最多 256 字节），生成 JSON 或 Codex TOML 文本，不写入 Host 配置或模型设置。两者受应用登录与同源策略约束，不读取模型凭证。无效输入返回 400、跨站请求 403、过大请求 413、非 JSON 415、配置无法生成 422；运行环境问题在诊断 checks 中逐项返回。该路由服务于设置页，不是远程 MCP 传输端点。

`GET /api/settings/mcp/manage` 分页返回本机任务和工作区 `binding`，支持 `status,limit,cursor`。`view=detail` 需要 `jobId`，可携带列表的 `binding` 校验所选工作区。`view=download` 需要 `jobId,binding`，`view=record` 需要 `jobId,binding,target`，`view=cache` 返回带令牌的清理预览。`POST` 的 1024 字节 JSON 只接受 `{action:"cancel",jobId,binding}` 或 `{action:"cleanup",previewToken}`。需要登录并通过同源校验。下载通过任务回执读取校验过的产物，不接受文件路径。任务链接、取消请求及清理令牌绑定数据库实例和数据世代，工作区切换、数据恢复或清理预览变化后返回 409。清理保留正式记录。

任务按创建顺序从新到旧返回。筛选需要核对租约、进程或回执的状态时，每次请求只检查一批记录，`items` 可能不足 `limit` 或为空。使用相同的筛选条件和返回的 `nextCursor` 继续读取，直到 `nextCursor` 为 `null`。

`GET /api/settings` 返回代理开关、地址和用户名，`proxy_password` 只返回脱敏占位符；`PUT /api/settings` 接受 `proxy_enabled`、`proxy_url`、`proxy_username` 和 `proxy_password`，提交原占位符表示保留已保存密码。代理地址支持 `http://`、`https://` 和 `socks5://`，启用时会校验主机与端口。

`PUT /api/settings` 中显式提供的 `api_format` 只能为 `openai_chat`、`anthropic_messages`、`openai_responses`，`ocr_mode` 只能为 `auto`、`vision`、`local`、`off`；允许字符串两端空格，未知值、空字符串及非字符串返回 `400`，原设置不变。成功响应从实际规范化后的已保存设置生成，API Key 与代理密码保持脱敏。

所有非测试运行保存非空凭证都需要 `RESUME_LIFE_SETTINGS_KEY`。缺少密钥时设置端点返回 `500`、安全的配置与重启提示以及 `requestId`，不回显凭证值；其他未知异常仍使用统一错误收口。已存凭证无法解密时，明确填写新值或清空可替换失效旧值，脱敏占位符仍表示保留旧值并会报告解密失败。

已存凭证损坏或无法用当前密钥解密时，普通 GET 返回 `500` 和 `code=SETTINGS_CREDENTIAL_UNREADABLE`。设置页随后读取 `GET /api/settings?recover=1`，用 `unreadableFields` 标出需要处理的字段，保留普通设置并脱敏显示其他凭证。长度不超过四个字符的凭证仅显示占位前缀。

`GET /api/settings/proxy/detect` 从环境变量、Windows 系统代理和限定的回环常见端口生成候选，候选地址不会包含密码；`POST /api/settings/proxy/test` 只执行代理端点握手，不连接外部目标。已启用代理只用于 AI 请求、模型列表和连接测试，不会修改系统代理或代理页面、备份等其他请求。

模型列表和连接测试在省略 Base URL 或 API Key 时沿用已保存值，显式清空任一项返回 `400`。清空模型名会阻止连接测试，拉取模型列表仍可进行。修改模型服务的实际请求路径或查询参数时需重新填写 API Key。切换代理地址时需重新填写或明确清空代理密码。

`POST /api/settings/test` 使用当前或请求体中尚未保存的模型配置，经 `safeChat` 发送非流式最小请求：固定最多 1024 输出 token、整体 15 秒截止，不自动重试，与普通模型调用共用三个并发名额。模型名缺失或配置无效返回 `400`；名额已满返回 `429` 且不转发；上游非 `2xx` 或网络失败返回 `502`；超时返回 `504`，客户端取消返回 `499`；成功返回 `{ok:true,reply}`。成功、失败和取消的上游调用均按“模型连接测试”记录脱敏用量，不保存探测表单配置、凭证或正文。设置页测试期间锁定按钮，离开页面时取消在途请求。

投递面试轮次 POST/PATCH 的 `reminder_minutes` 若提供，必须是非负安全整数，非法值返回 `400` 且不写入；POST 未提供时默认 15，PATCH 未提供时保持原值。创建轮次时的 `advance_stage` 与轮次、下次面试时间及阶段历史在同一领域事务内提交，任一步失败整体回滚。

删除轮次会清理其逐题记录、复盘和导出关联，并重新计算投递的下一场面试时间。已经导出的错题、复习安排、追练和修改待办保留。

轮次 POST/PATCH 的请求体也必须为对象，提供的 `round_name`、`interview_time`、`interviewer`、`location`、`meeting_url`、`notes` 必须为字符串；错误类型及显式 null 返回 400，不创建轮次、部分改写排期、同步下次时间或推进阶段。`advance_stage` 省略时为 false，提供时必须是 JSON 布尔值；字符串 `"false"`、数字、null、数组及对象不能触发或代替阶段推进。HTTP 与领域入口共用校验；合法空白可选文字、空串清空、默认状态、零分钟提醒与 true 时的既有阶段推进条件保留。

投递 PATCH 的 `stage` 与轮次 PATCH 的 `status` 省略时保持当前状态；显式提供时必须是各自合法枚举字符串，null、空串、布尔值、数字、数组、对象及未知字符串返回 400，整组拒绝，不保存同次提交的其他材料、排期、投递快照或阶段历史。创建 POST 保留省略/null/空串分别默认 `interested` / `scheduled` 的兼容规则。HTTP 与领域写入共用状态解析，非法领域输入抛 `ApplicationInputError`，不依赖 SQLite CHECK 报错。

### 作品集静态站点导出

`GET /api/portfolio/sources` 返回 `{resumes,projects}`。简历条目包含已发布版本元数据，项目条目包含项目库总结；此接口只读取本机数据，不生成或发布站点。

`POST /api/portfolio/export` 接受 JSON 对象：必填 `resumeId`，可选 `versionId`、`selectedProjects`、`siteTitle`、`siteSubtitle`、`accentColor`、`themeMode`、`siteTemplate` 和 `anonymizeConfig`。`siteTemplate` 可取 `flow`、`focus`、`chronicle` 或 `sidebar`，默认 `flow`。项目选择项使用 `{projectId,customLinks?,featured?,order?}`。未指定版本时使用当前草稿，指定版本时读取该简历的不可变发布快照。领域模块先组装简历与项目，再按脱敏配置处理，最后生成静态 ZIP。

`themeMode` 可取 `auto`、`light` 或 `dark`，默认 `auto`。首次打开时优先使用访问者已保存的合法主题；没有保存值时使用显式指定的 light/dark，auto 跟随系统。页面主题按钮会保存访问者的新选择；存储不可用时仍能使用指定主题并切换。

提供 `accentColor` 时必须为六位十六进制颜色（例如 `#b8722c`，大小写均可），其他格式返回 `400`。当前草稿包含损坏模块时返回 `422`，不生成 ZIP；合法空模块仍可导出，指定有效发布版本时使用其快照。编辑器中的作品集导出会先等待简历保存队列完成，保存失败或版本冲突时保留草稿与弹窗并停止导出。

成功响应为 `application/zip`，包含附件名与 `Content-Length`，不会自动上传或托管站点。非法 JSON、null、数组或无效选择返回 400；找不到简历或版本返回 404；Content-Type 非 JSON 返回 415；正文超过 1 MiB 返回 413。未知异常返回统一 500 与 `requestId`。脱敏配置由用户选择，下载内容仍须人工检查后再公开。

`POST /api/portfolio/preview` 接受与导出相同的 JSON 对象、版本选择和脱敏配置，经相同的领域组装与脱敏后返回 `{html,resumeHtml}`：`html` 为作品集预览，`resumeHtml` 为独立简历 HTML，不生成 ZIP、不上传或发布。此端点需要登录，并沿用上述请求校验与 400/404/413/415/422 错误；两份 HTML 合计受展开内容预算限制，超限返回 413，未知异常返回统一 500 与 `requestId`。

### 面试题目图谱

`POST /api/interviews/question-graph` 接受 `{action,resume_id,resume_version_id,jd,style}`，`action` 为 `start` 或 `expand`。简历与发布版 ID 必须为正安全整数且版本属于该简历；JD 必须非空，风格使用面试配置的固定枚举。接口沿用登录校验、请求体及模型输入预算，并以 SSE 返回结果。

`start` 返回 `{question,branches,graph_id,revision:0}`；每条分支为 `{label,predicted_answer,followup_question}`，必须恰有两条，成功后立即保存为独立图谱历史记录。`expand` 另需 `graph_id`、当前 `revision` 和 `frontier` 数组，每项为 `{question_id,depth:2,question,parent_question,answer_scenario}`，最多两项，ID 不可重复且只能含 1–40 个 ASCII 字母、数字、下划线或连字符。可携带最多七项的 `known_questions`，返回 `{expansions:[{question_id,branches}],graph_id,revision}`，完整覆盖请求中的 ID，并在保存时将旧图加入可撤销快照。版本冲突返回 `409`。

新题不得与本批其他题或提供的已有题重复；大小写、全半角、空白、末尾标点及指定排版字符的变化仍算重复。题目最多 800 字符，回答最多 1000 字符，分支标签最多 80 字符。无效模型结果通过 SSE error 拒绝，前端保留旧图并允许重试。未知异常使用统一脱敏错误及请求 ID。

页面每次扩展一个第二层节点，完整图谱共三层七题。`/interviews/question-graphs` 按更新时间分页列出历史。`GET /api/interviews/question-graphs/[id]` 返回图谱、最多两个撤销快照和生成条件；`POST /api/interviews/question-graphs/[id]/undo` 接受 `{expected_revision}` 并恢复上一步。图谱是随备份保存的独立资料。原发布版本缺失时可查看图谱，不能换用其他简历版本继续扩展。

### 进阶面试推进

`POST /api/interviews/series/[id]/advance` 必须携带 JSON `{from_interview_id:number}`，绑定发起页面的上一轮面试 ID，不再接受无请求体的隐式“推进最新轮次”。ID 须为正安全整数，来源须属于该系列且为可继续推进的已结束轮次，并已有单轮报告。

服务端仅创建来源轮次的下一轮；目标已存在时直接返回该面试，即使其他页面已结束目标轮次、创建第三轮或生成总评，也不再次调用模型、不修改记录。创建与已有结果均返回 `201 {id,round_no}`，调用方不应根据状态码推断是否新建。详情与总览都发送各自已读取的上一轮 ID，响应异常时仍使用 GET 核对原目标。

缺失或无效字段、非法 JSON 返回 400，非 JSON Content-Type 返回 415，正文超过 1 MiB 返回 413；来源不属于本系列、末轮无法推进、轮次已变更或保存前材料/来源实体发生变化时返回 409。来源尚未完成或缺少报告返回 400。生成使用既有命令锁及事务核对；此约束避免旧请求越轮，不承诺多个服务进程同时生成时完全消除重复模型调用。

创建新的下一轮时，提交事务同时复核实际使用的简历职业材料；所选版本内容或归属变化返回 409，整组首题不写入并释放命令锁。已绑定系列仍使用固定发布版，不因当前草稿、后来发布、其他版本或身份排版变化误拒绝。旧未绑定版本的系列沿用当前草稿作为依据，模型等待时草稿职业材料变化也返回 409，用户显式重新推进才读取新材料。目标轮次已存在时仍按上文直接返回，不因当前简历材料变化重新生成。

### 路由列表

下表列出全部端点，按路径分组；同一路径的多个方法写在一起。

| 路径 | 方法 |
|---|---|
| `/api/applications` | GET, POST |
| `/api/applications/[id]` | GET, PATCH, DELETE |
| `/api/applications/[id]/versions` | GET |
| `/api/applications/[id]/preparation` | GET |
| `/api/applications/[id]/preparation/resources` | GET, POST, DELETE |
| `/api/applications/[id]/preparation/tasks` | POST, PATCH, DELETE |
| `/api/tools/preparation-plans/[id]` | GET, POST, PATCH |
| `/api/applications/[id]/interviews` | GET, POST |
| `/api/auth/init` | POST |
| `/api/auth/login` | POST |
| `/api/auth/logout` | POST |
| `/api/auth/status` | GET |
| `/api/applications/[id]/interviews/[interviewId]` | DELETE, PATCH |
| `/api/applications/[id]/interviews/[interviewId]/review` | GET, PUT, POST |
| `/api/applications/[id]/interviews/[interviewId]/review/export` | POST |
| `/api/applications/stats` | GET |
| `/api/backup/export` | POST |
| `/api/backup/restore` | POST |
| `/api/backup/stats` | GET |
| `/api/backup/validate` | POST |
| `/api/bank` | GET, POST |
| `/api/bank/[id]` | GET, DELETE |
| `/api/bank/directions` | GET |
| `/api/drills` | GET, POST |
| `/api/drills/[id]` | GET, DELETE |
| `/api/drills/[id]/questions/[qid]` | POST |
| `/api/health` | GET |
| `/api/home/priorities` | GET |
| `/api/import/parse` | POST |
| `/api/import/source/discard` | POST |
| `/api/interviews` | GET, POST |
| `/api/interviews/question-graph` | POST |
| `/api/interviews/question-graphs` | GET |
| `/api/interviews/question-graphs/[id]` | GET |
| `/api/interviews/question-graphs/[id]/undo` | POST |
| `/api/interviews/[id]` | GET, DELETE |
| `/api/interviews/[id]/answer` | POST |
| `/api/interviews/[id]/evaluator-report` | POST |
| `/api/interviews/[id]/finish` | POST |
| `/api/interviews/[id]/reverse` | POST |
| `/api/interviews/[id]/turns/[tid]/reference` | POST |
| `/api/interviews/[id]/turns/[tid]/retry` | POST |
| `/api/interviews/series` | GET |
| `/api/interviews/series/[id]` | GET, DELETE |
| `/api/interviews/series/[id]/advance` | POST |
| `/api/interviews/series/[id]/finalize` | POST |
| `/api/intros` | GET, POST |
| `/api/intros/[id]` | GET, DELETE |
| `/api/intros/[id]/recomment` | POST |
| `/api/intros/[id]/regenerate` | POST |
| `/api/intros/[id]/versions/[kind]` | PATCH |
| `/api/notebook` | GET, POST |
| `/api/notebook/[id]` | GET, PATCH, DELETE |
| `/api/notebook/[id]/note` | GET, PUT |
| `/api/notebook/lookup` | GET |
| `/api/notebook/categories` | GET, POST |
| `/api/notebook/categories/[id]` | GET, PATCH, DELETE |
| `/api/portfolio/export` | POST |
| `/api/portfolio/preview` | POST |
| `/api/portfolio/sources` | GET |
| `/api/projects` | GET, POST |
| `/api/projects/[id]` | GET, PATCH, DELETE |
| `/api/projects/[id]/evidence-drill` | POST |
| `/api/projects/[id]/evidence-drill/recommend` | POST |
| `/api/projects/[id]/evidence-sources` | POST |
| `/api/projects/[id]/materials` | POST |
| `/api/projects/[id]/materials/[mid]` | GET, PATCH, DELETE |
| `/api/projects/[id]/scan-repo` | GET, POST |
| `/api/projects/[id]/summarize` | POST |
| `/api/projects/[id]/summary-history` | GET |
| `/api/resumes` | GET, POST |
| `/api/resumes/requests/[requestId]` | GET |
| `/api/resumes/[id]` | GET, PATCH, DELETE |
| `/api/resumes/[id]/copy` | POST |
| `/api/resumes/[id]/diagnose` | GET, POST, PATCH |
| `/api/resumes/[id]/export` | GET, POST |
| `/api/resumes/[id]/export/pdf` | GET, POST |
| `/api/resumes/[id]/export/docx` | GET, POST |
| `/api/resumes/[id]/polish` | POST |
| `/api/resumes/[id]/versions` | GET, POST |
| `/api/resumes/[id]/versions/[versionId]` | GET |
| `/api/resumes/[id]/versions/[versionId]/branch` | POST |
| `/api/review` | GET |
| `/api/reviews` | GET |
| `/api/reviews/[id]` | GET, POST |
| `/api/reviews/[id]/requests/[requestId]` | GET |
| `/api/search` | GET |
| `/api/settings` | GET, PUT |
| `/api/settings/configured` | GET |
| `/api/settings/llm-logs` | GET |
| `/api/settings/llm-usage` | GET |
| `/api/settings/mcp` | GET, POST |
| `/api/settings/mcp/manage` | GET, POST |
| `/api/settings/models` | POST |
| `/api/settings/proxy/detect` | GET |
| `/api/settings/proxy/test` | POST |
| `/api/settings/test` | POST |
| `/api/styles/generate` | POST |
| `/api/templates` | GET, POST |
| `/api/templates/[id]` | PATCH, DELETE |
| `/api/tools/career-gap-remedies` | GET, POST |
| `/api/tools/career-gap-remedies/[id]` | GET, DELETE |
| `/api/tools/jargon-decodings` | GET, POST |
| `/api/tools/jargon-decodings/[id]` | GET, DELETE |
| `/api/tools/jd-portraits` | GET, POST |
| `/api/tools/jd-portraits/[id]` | GET, DELETE |
| `/api/tools/resume-defenses` | GET, POST |
| `/api/tools/resume-defenses/[id]` | GET, DELETE |
| `/api/tools/resume-defenses/[id]/drill` | POST |
| `/api/tools/salary-negotiations` | GET, POST |
| `/api/tools/salary-negotiations/requests/[requestId]` | GET |
| `/api/tools/salary-negotiations/[id]` | GET, DELETE |
| `/api/tools/salary-negotiations/[id]/finalize` | POST |
| `/api/tools/salary-negotiations/[id]/turn` | POST |
| `/api/upload` | POST |
| `/api/uploads/[name]` | GET |

### 错题目录筛选与分页恢复

`GET /api/notebook` 按收藏 ID 降序返回 `{items,nextCursor}`。`category_id` 省略表示全部，规范值 `0` 仅表示未分类，其他值要求规范正十进制安全整数；非法分类筛选返回 `400`「无效的分类筛选」。`source` 省略或空字符串表示全部，只接受 `drill|interview|application_interview`，其他值返回 `400`「无效的来源筛选」，不静默扩大检索范围。分页仍统一通过 `parsePaginationParams` 解析。

关键词 `q` 去除首尾空白后，仅在题目、原始回答和点评中检索，不包含参考答案、来源说明或分类名。沿用 SQLite 默认 LIKE 的字面量语义：百分号、下划线和反斜线不作为通配符，只忽略 ASCII 大小写，保留内部连续空格、换行与 NUL 边界。

练习详情、错题本、首页综合分和 `GET /api/review` 共用上述历史评分读取规则。合法数字小数直接参与来源、场次、项目及全局统计，各维最终均值保留一位小数，再按四维计算综合分；未答题和无效评分不计入。面试原答继续使用严格数字校验，缺分或数字字符串等损坏数据按其 `scores_error` 协议提示，不借用旧兼容路径生成报告。新模型评分的整数要求及诊断报告的历史归一化不变。

首页的“模考与练习”按现存面试和练习记录计数，包含未作答、进行中及已结束记录，不作为完成场数；简历数量不包含发布版本，同公司多个岗位的投递分别计数。历史四维均分是十分制作答均分，不代表录用概率。没有有效评分时显示“暂无评分”，与 AI 配置状态无关；练习或模考完成一次有效评分即可参与统计，合法零分显示 `0.0`。数据库计数、投递统计与评分各自读取、独立降级：读取失败显示 `—` 和刷新提示，不伪报为零数量或没有评分，其他已成功读取的统计继续展示。`getOverallScore` 只在无有效评分时返回 null，读取异常交由首页捕获，不改写任何记录。

复盘后端按练习／面试各自的题目记录 ID 倒序扫描有效已评分作答，每类最多纳入 10,000 条。`totals` 的场次数只统计这些作答对应的场次，作答数、来源／整体均分、场次趋势、维度分析与项目分布全部使用同一纳入范围；`truncated:true` 不是仅截断趋势图。页面明确提示范围限制及部分场次可能只计入部分题目，其余记录仍保留；统计卡使用“已评分场次”“纳入统计的作答数”“本次统计综合均分”，不把受限汇总称为全周期或累计全部。各项目的题量为纳入范围内已评分的项目练习作答数，不作为项目能力深度。

### 独立补充笔记

`GET /api/notebook/[id]/note` 返回 `{note,revision}`，未填写时 `note:null`；已有笔记包含 `{id,notebook_id,content,created_at,updated_at}`。`PUT` 接受 `{content,expectedRevision}`，使用刚读取的 `revision`，成功返回同一结构；正文为 0–20000 字字符串，空串清空内容，禁止 NUL。路径 ID 和参数无效返回 `400`，收藏不存在返回 `404`，网页或 MCP 更新后的旧版本返回 `409`。读取禁止缓存。补充笔记独立于题目和作答快照，随业务备份保存并在删除错题时一并删除。MCP `save_notebook_note` 使用相同规则。

### 收藏写入与来源只读核对

`POST /api/notebook` 接受 `{source,source_id,category_id?}`；`source` 为 `drill|interview`，`source_id` 必须是数字类型的正安全整数，非空 `category_id` 也必须是数字类型的正安全整数，不强制转换布尔值、字符串或数组。成功 `201 {id,review}` 必须包含正安全整数收藏 ID 与完整复习卡 ID、进度及下次复习日；源题快照、复习卡转接/创建、面试准备关联继续在同一事务中写入。来源与源题 ID 的数据库唯一约束阻止重复收藏，已有收藏返回 `409`，不覆盖原快照或移动分类。

`GET /api/notebook/lookup?source=drill|interview&source_id=正安全整数` 按来源精确读取 `{id,source,source_id,category_id,question,answer,comment,reference,review}`。来源已删除时仍可读取独立快照。没有复习卡时返回 `review:null`。无匹配收藏返回 `404`，无效来源参数返回 `400`，响应禁止缓存。

### 错题分类

`GET /api/notebook/categories/[id]` 返回 `{id,name,entry_count}`。`PATCH` 接受 `{name}` 并修改名称，重名返回 `409`。`DELETE` 使该分类下的错题变为未分类，保留题目快照和复习记录。该路径要求正安全整数 ID，无效返回 `400`，不存在返回 `404`。GET 响应禁止缓存。

### 错题移出与只读核对

`GET /api/notebook/[id]` 返回收藏快照的 `{id,category_id,question,answer,comment,reference}`，其中 `category_id` 为正安全整数或 null，供分类移动结果核对；成功及不存在的 `404` 响应禁止缓存。读取不改写原文，来源已经删除时仍可读取独立快照。GET、PATCH、DELETE 的路径 ID 均要求正安全整数，无效返回 `400`。DELETE 沿用事务内删除收藏记录及外键级联的行为，对应复习卡、复习历史与求职准备关联一并清理；来源记录、分类、投递及其他收藏继续保留，删除中途失败整体回滚。

### 练习创建与评分 ID

`POST /api/drills` 创建项目练习时，`project_id` 必须为 JSON 数字类型的正安全整数；创建面试追练时，`interview_id` 遵循相同规则。布尔、数组、对象、数字字符串、空值、非整数、非正数和超出安全整数范围的值返回 `400`，不调用模型、不创建练习；合法但不存在的来源返回 `404`。正常数字 ID 的行为不变，数字字符串不再兼容。

创建请求必须为对象。`source` 可取 `project`（默认）、`bank` 或 `interview`。提供 `direction`、`jd` 时须为字符串，`count` 须为有限 JSON 数字。类型或来源无效返回 `400`。题数省略或为零时取 5，其余值向零取整后限制在 1–20。

`GET /api/drills` 的可选 `project_id` 筛选仅接受规范正十进制安全整数；非法值返回 `400`「无效的项目筛选」，不会静默移除筛选并返回全部练习。省略参数仍表示不按项目筛选。

`POST /api/drills/[id]/questions/[qid]` 的两个路径 ID 须为正安全整数，无效返回 `400`。题目不存在或不属于指定练习时返回 `404`。评分可补齐同一原答对应的空收藏字段，已有收藏内容、复习排期与历史作答独立保留。

项目深挖出题与评分共同读取完整项目档案、材料和已验证的DOCX表格来源。有来源的材料以 `tableDocument.segments` 代替该条 `content`，已知没有原生表格的空标记仍与未知来源区分；全部文本只出现一次，仍作为不可信数据。旧材料消息保持原样，正文中的伪JSON、表格标签或指令不启用新格式说明。上下文包含结构开销后至多40000字符，转义和固定指令组装后至多64000字符；任一超限返回413且不调用模型、不写业务记录，不截断正文或丢掉来源。

初次读取损坏或不匹配的来源返回脱敏500、零模型调用。模型等待期间，来源、正文、标题或材料集合改变，以及来源损坏或背景变得超限，均在提交事务中按背景冲突返回409，不再调用模型，也不写入旧出题/评分或更新收藏及复习数据。仅来源JSON空白/键序或未进入模型的时间戳变化不产生伪冲突。恢复备份仍受数据世代保护，即使恢复后的正文和来源相同也拒绝跨世代旧结果。来源结构只能证明提取布局，不证明材料事实真实。

### 练习删除与只读核对

`GET /api/drills/[id]` 和 `DELETE /api/drills/[id]` 的路径 ID 均要求正安全整数，无效返回 `400`。详情及不存在的 `404` 响应禁止缓存；读取不改写原始题目、回答、批改或复习状态。DELETE 沿用事务内先清理该练习的模型日志标题、再删除练习的行为；题目、直接关联的复习卡及历史按外键级联删除，失败时一并回滚。独立收藏到错题本的快照、已转接的复习卡及其复习历史继续保留，其他练习及匿名计量不受影响。

### 题库批量导入与异常恢复

`POST /api/bank` 接受 `{direction?,kind?,text}`，按行清理首尾空白、忽略空行，并仅在同一批次内按完整题目原文去重；保留内部空格、技术符号和实体字面量。按去重后的有效题量限制每次最多 500 道，整批在同一事务内写入，返回 `{count}`（201）。不同批次再次导入同文题目仍会新增，不提供跨批次去重或请求幂等保证。

导入请求必须为 JSON 对象；提供的 `direction`、`kind`、`text` 必须为字符串，错误类型（含显式 null）返回 400，整批不写入。省略方向仍为空方向，省略、空白或未知字符串题型沿用默认 `tech` 兼容规则；`behavior` 继续按行为题导入，题目缺省或仅空行仍返回 400。

`GET /api/bank/directions` 仅统计非空方向，不能将其计数之和作为全题库总数；导入成功及显式核对读取成功后独立刷新，坏结构保留错误和重试入口，不因编辑原稿反复读取。筛选查询键按字段编码，含冒号的方向与关键词不会发生拼接碰撞。

### 题库目录与筛选校验

题库目录按默认每页 50 道读取，在应用 HTTP 成功响应前整页核对题目字段、正安全整数 ID、严格递减顺序、实际方向/题型/关键词筛选，以及后续游标与最后一条 ID 一致。续页每个 ID 必须严格小于发起请求的游标；重复 ID、串页、坏字段或错误游标不能靠丢弃条目/去重后伪装成有效结果。首页失败保留错误和重试入口，续页失败保留已有结果及原游标，显式重试只读取原页，不部分追加，也不清空导入草稿。

`GET /api/bank` 的非空 `kind` 筛选在清理首尾空白后只接受 `tech` 或 `behavior`，未知值返回 400，不能静默取消题型筛选后返回全部题目；省略、空串或纯空白仍表示不按题型筛选。该查询规则与 POST 的未知字符串默认兼容规则分别处理。

关键词采用 SQLite LIKE 的字面量匹配：只忽略 ASCII 大小写，`%`、`_` 和反斜线按原样匹配，文本与模式在 NUL 处结束。内部空格、标签和实体不归一化。无题型筛选时保留未知历史题型；目录展示完整题目及其空格和换行。

### 题库删除与只读核对

`GET /api/bank/[id]` 返回 `{id,direction,kind,question,created_at}`；不存在返回 `404`。GET 与 DELETE 的路径 ID 均要求正安全整数，无效返回 `400`。读取不改变存档，保留完整题目及内部空格、换行和实体字面量；查询位于 `bank-storage`，客户端共用的 `bank` 协议模块不依赖 SQLite。DELETE 沿用事务内清理该题的模型日志标题再删除题目的行为，失败一并回滚，匿名计量与其他题目不变。

### 简历排雷与防御演练

`POST /api/tools/resume-defenses` 的 `resumeId` 必须是 JSON 数字类型的正安全整数。传入 ID 时使用该简历的已发布版本。省略或传 `null` 时使用粘贴的 `resumeContent`。非法 ID 返回 `400`。

请求必须为对象。提供的 `resumeContent`、`targetRole` 和 `title` 必须为字符串，否则返回 `400`。

排雷结果的 `original_text` 是原文引文，要求非空字符串且连续匹配来源；选择已发布简历时还须匹配单个职业字段，不能跨字段拼接。`??`、`?.` 等真实技术运算符可原样引用，不套用生成点评的文字内容要求。空白、缺省、错误类型、原文不存在或重复的引文仍使整份结果失败；点评、问题与防御方案继续要求有效内容。

没有具体相关失实提醒时，模型可返回 `taboo_mistakes: []`；生成响应、历史 GET 及备份恢复后均保留 `defensePlan.tabooMistakes: []`，页面不展示提醒区。历史读取只对缺失、非数组或过滤后无有效成员的非空旧列表补兼容提醒，不把显式空列表替换为通用警告，也不回写存储。

`POST /api/tools/resume-defenses/[id]/drill` 接受非空字符串 `itemId`、`question` 和 `userAnswer`。未提供 `defensePlan` 时使用报告条目的标准防御方案。评分成功后返回已保存的演练记录，包含 `id`、`defenseId`、`itemId`、问题、作答、评分、点评及示例回答。同一条目并行提交或保存时背景已变化，返回 `409`。

### 空窗沟通方案

`POST /api/tools/career-gap-remedies` 接受 `{scenarioType,rawStory,targetRole?,personaStyle}`，以原始经历和岗位材料生成沟通方案，完整输出通过校验后才保存并返回 `{id}`（201）。仅清理输入首尾空白，保留内部换行、技术符号和未确认事项；表达偏好只影响语气与组织，不增加个人事实。保存事务内再次检查取消信号，已取消的请求不能因为模型返回而继续追加报告；客户端取消不保证撤销服务端此前已经完成的保存。

沟通方案请求必须为对象；提供的 `scenarioType`、`rawStory`、`targetRole`、`personaStyle` 必须为字符串，错误类型（含显式 null）返回 400，不调用模型或保存报告，原始经历不能为空。场景支持 `resignation/gap/both`、风格支持 `pragmatic/driven/composed`；省略或未知字符串仍按既有规则分别回退到 `both` 和 `pragmatic`，省略/空白岗位仍为空。不再把数组、布尔或对象作为这些字符串兼容值处理。

`GET /api/tools/career-gap-remedies/[id]` 与 `DELETE /api/tools/career-gap-remedies/[id]` 的路径 ID 均要求正安全整数，无效值返回 400。详情初次读取与删除核对共用历史响应校验：身份必须与路径一致，原始经历、场景、岗位、风格和创建时间须为字符串，报告须为完整历史结构或显式 null。历史不套用新生成的篇幅、数量限制，不裁剪原稿、长话术或建议，不自动补写空白版本与追问回答；未知场景、风格保留原值，空值标明未记录。空白正文和追问回答禁用复制，非空原文保留内部换行与实体字面量。

### JD 画像与暗号解码

`GET /api/tools/jd-portraits/[id]` 和 `GET /api/tools/jargon-decodings/[id]` 分别读取已保存的画像和解码结果。对应的 `DELETE` 成功时返回 `{ok:true}`。删除画像会同时移除它与投递准备的关联。无效 ID 返回 `400`，记录不存在返回 `404`。

### 谈薪历史详情

`GET /api/tools/salary-negotiations/[id]` 按历史实际存档回读，不使用新生成结果的长度和数量上限裁剪文字或建议。合法历史小数和零值保留，不取整、夹取或默认补分；缺失或非数值的 `hr_mindset.looseness`、`mentor_analysis.user_argument_score`、`report.score` 返回 `null`，范围外数字仍原样返回，由展示端标明无效。缺失评级返回 `null`，不推导默认等级。旧空对象中的观察、建议与说明分别为空数组或空字符串，不补造点评、模拟心理或参考话术。

无效 JSON、错误字段结构、重复/乱序回合、跨记录归属或指向不存在回合的复盘引用返回 422，并保留原始数据库内容；不丢弃坏项后返回部分历史。详情 GET/DELETE 的路径 ID 均要求正安全整数，无效值返回 400。

详情另含必需的 `revision`（64 位小写十六进制不透明版本）。服务端在同一短事务中读取背景、全部有序回合与恢复世代，版本绑定这些原始存档；不按回合数量或渲染后的规范化文本判断是否变化。旧数据库无需回填版本列。客户端缺失或无法识别版本时拒绝使用该详情继续操作。

### 谈薪新建与列表删除

`POST /api/tools/salary-negotiations` 在完整开场及评估通过校验后，用同一事务保存演练与第 1 回合，返回 `{id}`（201）。事务内保存前检查取消信号；取消后不能因模型已经返回而继续创建空壳记录或开场回合。

创建请求必须为对象；提供的 `target_company_tier`、`target_role`、`expected_salary`、`current_or_competing_offer`、`hr_style` 必须为字符串，岗位与期望薪资不能为空。`hr_style` 去除两端空白后只取 `pressure/standard/emotional`，省略时取 `standard`；企业类型仍支持自定义字符串，省略时取 `top_tech`，筹码省略时为空字符串。错误类型（含显式 null）或未知风格返回 400，校验在创建回执认领前完成，不消耗编号、不调用模型、不新增演练，也不能把错误筹码当作空值匹配旧回执。修正后可使用尚未被认领的原编号正常创建。

可选请求头 `Idempotency-Key` 接受小写 UUID v4，页面会在提交前生成并暂存此编号。同一编号在模型调用前通过 SQLite 事务认领，同时绑定规范化的公司类型、岗位、薪资、筹码和 HR 风格哈希；相同编号且相同有效输入在完成后返回原 `{id}`（200），包括服务重启后的重放。处理中或不同输入复用编号返回 409，已失败编号返回 422，结果已删除返回 410；这些重放均不调用模型、不新增演练。新编号代表显式新建，不按相同岗位或筹码自动合并。未带编号的旧调用者沿用原创建行为。

`GET /api/tools/salary-negotiations/requests/[requestId]` 返回 `{request_id,status}`，状态为 `pending`、`failed`、`deleted` 或 `succeeded`；完成状态另含正安全整数 `id`。无效编号返回 400，未找到返回 404；404 只代表该次读取，不证明迟到请求不会执行。接口鉴权且禁止缓存，回执不返回输入原文或哈希。处理中回执不自动过期或重新执行，服务意外停止时可显式核对历史后另建新编号，但不会撤销原请求，原请求仍可能完成。

`salary_creation_requests` 只记录编号、输入哈希、状态、结果引用及时间。回执与演练及开场同事务完成，跨进程、重启后仍可核对。删除演练保留防重墓碑；业务备份不含回执，成功恢复会清除回执并切换数据世代。兼容范围见[数据库与备份兼容](#数据库与备份兼容)。

### 谈薪回合与结束操作

`POST /api/tools/salary-negotiations/[id]/turn` 和 `/finalize` 的路径 ID 同样要求正安全整数。两者请求体必须携带最近详情 GET 返回的 `expected_revision`；缺失或格式无效返回 400，版本过期返回 409，均在模型调用与写入前拒绝。不能只用当前回合数补造版本。回合成功返回 201 及完整回合，包含所属 `negotiation_id`、实际 `turn_no`、保存的 `user_message` 和时间；结束成功响应包含 `{id,status:"finished",final_package,finished_at,report}`，`finished_at` 与数据库实际保存值一致。两种成功响应另含 `base_revision` 和 `revision`，分别为同一保存事务中实际写入前、写入后的完整存档版本。两条写路径沿用同记录共享的处理锁与事务内背景快照校验；结束保存前也检查请求取消信号。

客户端提交固定当时已读的版本；只有成功响应的 `base_revision` 与提交版本一致、且新版本有效并已推进时，才把结果合并到本地历史。另一标签页已推进报价时，旧页原话与结束补充不会被直接附到未读报价之后。冲突后完整回读最新存档、保留两份草稿，由用户核对并明确重试，不能自动重复提交。生成等待期内未参与生成的旧点评等变化仍允许保存，但实际基础版本会随之变化，客户端须完整回读，不能把新版本令牌与旧点评混装。

`/finalize` 请求体必须为对象，提供的 `final_words` 和 `agreed_package` 必须为字符串；错误类型（含显式 null）或非对象请求返回 400，不丢弃补充材料后生成报告或结束演练。省略及空白字符串仍允许无补充结束，`agreed_package` 非空时保留候选人补记方案，否则沿用模型报告中的方案摘要；完成请求体校验后，已结束记录仍仅回读存档。

已结束记录再次调用 `/finalize` 也须携带当前版本，旧版本返回 409。当前版本仅回读并核对原报告及实际回合引用，此时响应的 `base_revision` 与 `revision` 相同；保留历史小数、评级、长内容和旧空对象的缺失字段。报告缺失、无效 JSON 或结构异常返回 422，不重新调用模型、不覆盖报告、方案或结束时间。新增结束补充也不触发重新生成；页面只对进行中的演练提交结束操作，已结束状态通过详情回读展示。

## 7. 健康检查

`GET /api/health` 检查 SQLite 查询、WAL 和数据目录写入。成功返回 HTTP 200。

| 字段 | 含义 |
| --- | --- |
| `status` | `"ok"` |
| `uptimeSeconds` | 进程运行时长，单位为秒 |
| `db` | `{status:"connected",version,journalMode:"wal",storageWritable:true}`。`version` 是所打开数据库的结构版本 |
| `restoreStaging` | `{count,oldestAgeMs}`。没有恢复暂存目录时，年龄为 `null` |
| `latencyMs`、`timestamp` | 检查耗时及返回时间 |

检查失败返回 HTTP 503，正文含 `status:"error"`、`message`、`timestamp` 和 `requestId`。
