# MCP 检索基准：Windows / Linux 实跑记录

## 2026-12-01：当前提交复验（DB v18）

在最终验收提交 `e511aad71fdd9db4ab8dd1c0c99505e17909f5ac` 上复跑，Windows 与 WSL2 Ubuntu 的报告均为 `ok:true`。Linux 使用原生文件系统中的干净独立 checkout 和 Linux 依赖；Windows 的未提交改动仅有文档和另一项 CI 触发配置编辑，受测源码未变，报告如实记录 `gitDirty:true`。两平台串行测量，测量时未并行启动本轮其他测试或依赖安装。

沿用 11 月 26 日的七领域合成数据：每域 10,000 条、每条正文 4,096 个 UTF-16 单元、标记在正文末尾、每页 50 条。下表仍是 SDK stdio **冷计数首屏**：每个查询 5 个样本，每轮通过不改变查询结果的写入使计数缓存失效，并轮换查询顺序；不含进程启动，也不代表操作系统冷盘。

| 查询（精确总数） | Windows P50 / P95 | 较 11 月 26 日优化后 P50 | WSL2 P50 / P95 | 较 11 月 26 日优化后 P50 |
| --- | ---: | ---: | ---: | ---: |
| 全中（70,000） | 806 / 820 ms | +0.5% | 207 / 207 ms | -2.1% |
| 半数（35,000） | 957 / 969 ms | -0.1% | 353 / 363 ms | +1.1% |
| 稀疏（721） | 669 / 670 ms | +0.6% | 294 / 301 ms | +0.6% |
| 零命中（0） | 653 / 655 ms | +0.5% | 286 / 286 ms | +0.7% |

当前结果接近历史优化后的水平，未观察到明显退步；表中的小幅变化如实保留。历史记录来自 v15，本次来自 v18，且不是同一时刻的交替测量，因此不把这些差值归因于某一项代码修改，也不将五个样本的 P95 当作长期尾延迟承诺。

**正确性与并发**：直接调用和独立 stdio 进程均遍历四种查询的全部 ID，数量、顺序哈希与历史记录一致，遗漏、重复、乱序均为零。独立 writer 在 Windows 的 direct / stdio 轮次均提交 150 次，在 Linux 分别提交 151 / 150 次；四轮 `SQLITE_BUSY` 均为零，并有写入发生在实际读取期间的时间证据。Windows direct 轮次有 3 次、Linux 两轮各有 6 次预期的旧游标 `CONFLICT`；写入停止后重新全量遍历仍通过。两平台显式重用写前游标均返回 `CONFLICT`。

环境：Ryzen 7 5800H、Node 24.21.0、SQLite 3.53.4、DB v18；合成数据库均为 661,544,960 字节。两份报告均校验运行前后源码哈希相同，`mcp-search.ts` 的 SHA-256 为 `8d5f3496ce84814ec6dea54d0c7ef6f8228743d8eaa9f440240909e981a0e5c6`。其他文件在平台间可能因 checkout 换行符不同而具有不同的字节哈希，应结合相同提交与各自完整哈希清单核对。临时合成数据库已清理，未读取用户资料或调用模型。

```sh
npm run benchmark:mcp:search:extended -- --sizes=10000 --body-chars=4096 --output=.test-artifacts/mcp-20261201/windows-search-final.json
# 在 WSL2 原生 checkout 中使用相同参数，将输出名改为 linux-search-final.json。
```

原始报告归档于本机 `.test-artifacts/mcp-20261201/`，该目录不入 Git。下面保留文件校验值；报告包含全部分页 ID 哈希、冷/热耗时、并发读写结果及执行前后的源码哈希。后续复测应使用新输出文件保留本次结果。

| 报告 | 文件 SHA-256 |
| --- | --- |
| `windows-search-final.json` | `b17372063d83a040aaa211409ea461aeecf50469c911d8c04ffa0d9de234585b` |
| `linux-search-final.json` | `522c8d5f5be918b9e356c302d208baafb60d0570af7acde980a754a60b46948b` |

同日修复前的 `windows-search.json` / `linux-search.json` 仍保留于该目录，分别为 `a3b484a` 的初轮复验；上表使用最终提交的独立复跑结果。

以下章节保留历史测量及当时的优化对照，不代表当前版本的新一轮验收。

## 1.7 后续：长正文首次响应

2026-11-26 在本机 Windows 和 WSL2 Ubuntu 分别对比优化前后：同一套七领域合成数据，每域 10,000 条，每条正文 4,096 个 UTF-16 单元，ASCII 搜索标记位于末尾，分页上限 50。下表是独立 MCP 子进程通过 **SDK stdio** 返回首屏和精确总数的耗时。每组做 5 轮，每轮以不改变结果的写入使计数缓存失效，并轮换查询顺序。P50 不含进程启动，也不是操作系统冷盘耗时。

| 查询（总命中） | Windows 优化前 → 后 P50 | 降幅 | WSL2 优化前 → 后 P50 | 降幅 |
| --- | ---: | ---: | ---: | ---: |
| 全中（70,000） | 1,542 → 802 ms | 48% | 883 → 211 ms | 76% |
| 半数（35,000） | 1,355 → 958 ms | 29% | 733 → 349 ms | 52% |
| 稀疏（721） | 1,199 → 665 ms | 45% | 632 → 292 ms | 54% |
| 零命中（0） | 2,305 → 650 ms | 72% | 1,157 → 284 ms | 75% |

**为什么变快**：旧版零命中也在七个领域各扫两次，先计数，再取空页。现在计数不再生成片段，只在取页时截取正文（含判断是否还有下一页的前瞻记录）；父记录的计数只判断是否存在匹配子记录，已知为空的领域不再取页。简历、项目、投递、练习题四个领域的已有三元组索引覆盖全部检索字段，可在无额外筛选、搜索词至少三个 Unicode 字符时缩小候选范围；每域最多探测 257 条，超过 256 条就扫描，不会截断结果。候选仍按原字段做字面核对。两字中文、含 NUL 的词、未完整索引的领域不会因索引漏匹配。

**两字中文另测**：Windows 在同一份 10,000 条题库、每条 4,096 个 UTF-16 单元的合成库上交替直接调用两版，每轮使计数缓存失效，共 5 轮。`数据`（全中）134 → 112 ms，`稀疏`（103 条）185 → 150 ms，`缺词`（零命中）245 → 98 ms。每轮逐项比对首屏、总数和游标。该组不使用三元组索引，也不含 stdio 传输；原始样本为同目录的 `windows-short-literals.json`。

**验证**：七领域查询在直接调用和 stdio 下均遍历全部 ID；优化前后总数和顺序哈希相同，无遗漏、重复或乱序。两个平台的独立 writer 均未记录 `SQLITE_BUSY`，写前游标仍返回 `CONFLICT`。Windows 并发轮次另见一次诊断操作日志写入失败的提示，不影响检索结果；本基准不验证诊断日志完整性。没有新增索引、触发器或数据库迁移；两版合成数据库均为 661,516,288 字节。以上耗时仅代表各自的数据和搜索词，不是对所有设备的延迟承诺。

```sh
npm run benchmark:mcp:search:extended -- --sizes=10000 --body-chars=4096 --output=.test-artifacts/mcp-search-first/recheck.json
```

对比请在两份代码上使用同一版基准脚本。JSON 中 `scenarios[0].stdio.coldFirstPage` 是表中的重复冷计数样本；`domainProfiles` 单独测每个领域的候选探测、COUNT、取页语句数及剩余开销，不叠加为 stdio 延迟。Node 24.21.0 / SQLite 3.53.4 / DB v15；两平台均校验运行前后源码哈希。优化前后 `mcp-search.ts` 的 SHA-256 前缀分别为 `c4367b75f97b`、`af8cb8f933a7`。本机原始报告位于 `.test-artifacts/mcp-search-first/` 下的 `windows-before.json`、`windows-final.json`、`linux-before.json`、`linux-final.json`。

## 1.7：七个领域、长正文、真实 stdio

2026-11-26 在 Windows 10 x64 与 WSL2 Ubuntu 原生目录实跑同一套基准。每个领域分别生成 1,000 和 10,000 条，共 7,000 和 70,000 条可检索记录，正文长 4,096 个 UTF-16 单元。领域：简历、项目、项目材料、投递、面试、题库、错题；包含 JSON 字段和关联表正文，标记位于正文末尾。每条查询先直接调用生产函数，再经独立 Node 子进程走 SDK stdio。该测试不调用模型或读取用户数据。

```sh
npm run benchmark:mcp:search:extended -- --sizes=1000,10000 --body-chars=4096 --output=.test-artifacts/mcp-1.7/search.json
```

下表的首屏是各查询首次计算匹配总数，不包含客户端启动，不等同于物理磁盘冷启动。P95 是宽查询完整翻页的单页耗时，不代表首次搜索延迟；同机还在运行其他验收，不用于比较两个操作系统的优劣。

| 平台 / 可检索记录数 | stdio 首屏：全中 / 半数 / 稀疏 / 零命中（ms） | 全中遍历：直接 / stdio（秒） | stdio 全中单页 P95（ms） |
| --- | --- | --- | ---: |
| Windows / 7,000 | 198 / 138 / 198 / 233 | 1.13 / 2.60 | 24.38 |
| Windows / 70,000 | 1,698 / 1,210 / 1,081 / 2,018 | 10.60 / 22.69 | 17.81 |
| WSL2 / 7,000 | 223 / 153 / 231 / 215 | 2.37 / 2.16 | 20.16 |
| WSL2 / 70,000 | 1,134 / 896 / 757 / 1,794 | 10.27 / 13.26 | 12.19 |

两规模均在两种传输下校验每个领域的全部 ID 和顺序哈希。70,000 条时各查得 70,000 / 35,000 / 721 / 0 项，缺失、额外、重复和乱序均为零。独立 writer 在实际查询运行中提交，70,000 条时 Windows 直接 / stdio 分别 142 / 150 次，WSL2 为 151 / 151 次；四组均无 `SQLITE_BUSY`，写前游标均返回 `CONFLICT`。并发轮次约三秒，不能据此推断更长期或多 writer 情况。

**当时的判断**：主要等待发生在首次字面匹配和计数，特别是没有结果时；热续页和写锁不是优先项。后续分领域计时、首屏优化和同口径对照见本文首节。

环境：相同 CPU（Ryzen 7 5800H）、Node 24.21.0、SQLite 3.53.4、DB v15；Git 基线 `8e263b30d4ed52bcdc208965e7d9b32286678cfe`，含本轮工作树修改。完整 JSON 包含执行前后源码 SHA-256、每查询及每领域的 ID 校验、冷/热耗时、并发读写时间交集、进程 ID 和旧游标结果。本机报告：`.test-artifacts/mcp-1.7/windows-search.json`、`.test-artifacts/mcp-1.7/linux-search.json`。

本次报告文件 SHA-256：Windows `32c2abea4c3dba9f7b7a14527376b1a0f3fccfdc27d32495ffbb5409d36eb861`；WSL2 `1dc9d56c6c210d947efe7200f2de0a7ce99ea4902248c905935a839ce7d0a2c7`。

## 1.6 历史基线：单领域、短正文

2026-11-26 11:37:46（Asia/Hong_Kong；JSON 时间 `2026-11-26T03:37:46.808Z`）在 Windows 上实跑 10,000、100,000 条合成记录。两种规模均遍历全部页面，并逐条验证 ID，不以抽样替代完整性检查。

同日 12:01:51（JSON 时间 `2026-11-26T04:01:51.892Z`）在 WSL Ubuntu 原生目录复跑相同规模与参数，全部通过。两次使用相同检索源码和数据库版本；报告包含源码哈希。

## 复现

在仓库根目录运行：

```powershell
node scripts/benchmark-mcp-search.mjs --sizes=10000,100000 --limit=50 --body-chars=512 --samples=30 --writes=64 --output=.test-artifacts/mcp-search-benchmark-windows.json
```

不传参数时同样执行 10,000 和 100,000 条，默认报告路径为 `.test-artifacts/mcp-search-benchmark.json`。`--help` 显示全部参数；只接受有界整数和规模列表。脚本使用当前 Node 和仓库内 tsx，不修改 package.json，不下载依赖。

基准入口为 `scripts/benchmark-mcp-search.mjs`，实现及并发 writer 为 `scripts/benchmark-mcp-search-worker.mjs`。每个规模使用独立进程和 `os.tmpdir()` 下的新库，覆盖并忽略调用环境的 `RESUME_LIFE_DATA_DIR`。临时目录带所有权标记，结束后核对路径和标记再清理；报告保留在输出路径。没有读取或写入用户真实数据库。

## 测量口径

- 调用生产 `searchRecordsPage`，使用实际 SQLite、领域版本触发器和分页实现；不包含 MCP stdio、工具日志、Web 请求或模型调用的耗时。
- 数据为 `bank_entry` 单领域，ID 为 1…N。每条题干 512 个 UTF-16 单元，包含中英文、唯一序号、普通命中词；全量查询命中全部记录。另测每 97 条一条命中的稀疏词。
- 首屏为该进程第一次查询，包含冷 COUNT 缓存的扫描；数据库刚完成插入和 ANALYZE，不能视为操作系统冷磁盘缓存。导入、建库和启动时间单列/排除。
- 热首屏和相同续页各采 30 次；随后重新从第一页完整遍历，记录所有页面的延迟分布、条数、顺序、重复/缺失计数和 ID 序列 SHA-256。请求 limit=50，但响应体预算可能令实际每页少于 50 条。
- 仅观察 SQL，不改写查询：统计实际 COUNT 执行次数，以及读连接上的 BEGIN、BEGIN IMMEDIATE 和 `query_only`。trace 自身有少量固定开销。
- 并发验证单独执行，不计入正常首/续页延迟。在查询已读取领域 revision、快照已固定时，通过同步屏障暂时保持事务打开。另一 worker 的独立 SQLite 连接先做 64 次基线 UPDATE，再在该快照打开期间提交 1 次 INSERT 和 64 次 UPDATE，逐次记录自动提交耗时。
- writer 插入一条新的匹配记录后，尚未结束的读快照仍应看到旧总数和旧最大 ID；随后旧游标必须返回 CONFLICT，新首屏必须看到 N+1 条。这比只看写入成功时间更能证明快照隔离与无写锁竞争。
- 同步屏障期间 reader 等待 writer，未持续消耗查询 CPU；这组写入延迟用于验证读事务的锁行为，不代表持续查询计算负载下的写入吞吐。

## 环境与源码

| 项目 | 实测值 |
| --- | --- |
| 系统 | Windows 10，10.0.19045，x64 |
| CPU | AMD Ryzen 7 5800H，16 个逻辑处理器 |
| 内存 | 68,564,348,928 bytes |
| Node / SQLite / tsx | v24.21.0 / 3.53.4 / 4.23.15 |
| DB 版本 | 14 |
| writer journal / synchronous | WAL / 2 |
| Git 基线 | `8d0324ce6de167c6453b1a52577a52ba4fb99af2`，含未提交的 MCP 1.6 主线改动 |
| `mcp-search.ts` SHA-256 | `c4367b75f97b66eb5d80b9a70a6bc4ab2f5969f2cdc4aeaa655d57e0748d516b` |
| `mcp-search-epochs.ts` SHA-256 | `21854be94a9d02bf4caa58c4e9b11ed17cad44dd79bf95f4d71faf327cca0cbf` |

JSON 同时记录 db.ts、db-schema.ts 和两个基准脚本的运行前后哈希；本次完全一致。脚本在检测到这些文件运行中变化时报告失败，不混用版本形成性能结论。

## Windows 实测结果

所有延迟单位为 ms。完整遍历时长包含验证与序列化检查。

| 指标 | 10,000 条 | 100,000 条 |
| --- | ---: | ---: |
| 数据准备 | 409.561 | 2,303.425 |
| 首屏（冷 COUNT 缓存） | 53.253 | 192.337 |
| 热首屏 P50 / P95 | 6.601 / 7.823 | 3.560 / 4.142 |
| 续页 P50 / P95 | 6.609 / 8.094 | 3.601 / 3.832 |
| 完整遍历全部页面 P50 / P95 | 3.864 / 6.086 | 3.537 / 4.023 |
| 完整遍历页数 | 205 | 2,041 |
| 完整遍历总耗时 | 867.579 | 7,499.441 |
| 收到的记录数 | 10,000 | 100,000 |
| 缺失 / 重复 / 乱序 | 0 / 0 / 0 | 0 / 0 / 0 |
| 完整遍历期间额外 COUNT 执行 | 0 | 0 |
| 最大 JSON 响应 UTF-16 长度 | 23,188 | 23,286 |
| 稀疏查询首屏 / 总命中 | 29.425 / 103 | 180.087 / 1,030 |

10 万条的实际和期望 ID 序列哈希均为 `557ad6779a66edeed49f79dfdfca6011190416652587192f4e46f85ae543f6ba`；1 万条均为 `d3e5210109be162ff636f7222d4003eefe30a4f64458a0e1c9cf93d2978fcb7b`。序列编码为 ID 倒序的 `bank_entry:<id>\n`。

## 并发与快照证据

| 指标 | 10,000 条 | 100,000 条 |
| --- | ---: | ---: |
| 无持有读快照时 UPDATE P50 / P95 | 0.534 / 0.636 | 0.534 / 0.630 |
| 快照打开时 UPDATE P50 / P95 | 0.537 / 0.683 | 0.541 / 0.661 |
| 快照打开时 INSERT | 0.708 | 0.879 |
| 读快照结束前已提交的写操作 | 65 / 65 | 65 / 65 |
| 用于验证的快照保持时间 | 37.201 | 37.244 |
| 旧快照总数 / 写后新总数 | 10,000 / 10,001 | 100,000 / 100,001 |
| 旧游标失效耗时 / 错误码 | 3.560 / CONFLICT | 3.480 / CONFLICT |
| 实际检索 BEGIN 次数 | 270 | 2,106 |
| 其中 query_only=1 | 270 | 2,106 |
| 检索 BEGIN IMMEDIATE 次数 | 0 | 0 |

每种规模的完整场景共执行 4 次 COUNT：第一次宽查询、第一次稀疏查询、writer 基线修改后的查询，以及并发修改后的新查询。未改变数据的完整分页没有重复 COUNT。当前缓存 TTL 为 60 秒，因此长时间分页跨过 TTL 时允许重新计数；这与每页重扫不同。

该结果证明此次测试中的检索使用独立只读快照，未占用 BEGIN IMMEDIATE 写锁。本次仅覆盖单领域、上述数据长度与选择率，不能外推所有 16 个领域的联表/子查询、生产磁盘冷启动、多个 writer 或 MCP 传输的性能。短样本也受到 JIT、CPU 调度及同机其他任务影响，不用两个规模的热页差异推断单调加速。

## Linux 实测结果

WSL Ubuntu、内核 `6.18.58.1-microsoft-standard-WSL2`，Linux x64 Node `24.21.0` / SQLite `3.53.4` / tsx `4.23.15`；与 Windows 同一 CPU，WSL 可见内存 33,579,450,368 bytes。项目和依赖均位于 Linux 文件系统，未复用 Windows 的原生依赖。使用上面的同一命令，输出路径改为 `.test-artifacts/mcp-search-benchmark-linux.json`。

| 指标（延迟单位 ms） | 10,000 条 | 100,000 条 |
| --- | ---: | ---: |
| 首屏（冷 COUNT 缓存） | 31.789 | 137.781 |
| 热首屏 P50 / P95 | 3.081 / 5.818 | 2.313 / 3.392 |
| 续页 P50 / P95 | 2.993 / 5.174 | 2.359 / 4.395 |
| 完整遍历页数 / 总耗时 | 205 / 610.392 | 2,041 / 5,510.493 |
| 收到的记录数 | 10,000 | 100,000 |
| 缺失 / 重复 / 乱序 | 0 / 0 / 0 | 0 / 0 / 0 |
| 完整遍历期间额外 COUNT 执行 | 0 | 0 |
| 快照打开时 UPDATE P50 / P95 | 0.024 / 0.048 | 0.024 / 0.042 |
| 读快照结束前已提交的写操作 | 65 / 65 | 65 / 65 |
| 旧快照总数 / 写后新总数 | 10,000 / 10,001 | 100,000 / 100,001 |
| 旧游标失效错误码 | CONFLICT | CONFLICT |
| query_only BEGIN / BEGIN IMMEDIATE 次数 | 270 / 0 | 2,106 / 0 |

两种规模的完整 ID 序列哈希与 Windows 相同；运行前后的六个源码哈希一致。结果适用范围和上述测量口径相同，不能据此承诺所有用户机器或领域的延迟。

## 回归与证据路径

```powershell
npx vitest run src/mcp/search-runtime.integration.test.ts src/mcp/search-benchmark.integration.test.ts src/mcp/search.integration.test.ts
npx eslint scripts/benchmark-mcp-search.mjs scripts/benchmark-mcp-search-worker.mjs src/mcp/search-runtime.integration.test.ts src/mcp/search-benchmark.integration.test.ts
```

新增运行集成测试覆盖 COUNT 跨页/重连复用、TTL、未授权域不查询且不影响游标、授权域不命中记录的增删改及无值变化 UPDATE、筛选范围之外的变动、子表变动、未选域和回滚事务、真实只读快照与另一连接提交、真实备份恢复、工作区/权限变化。脚本集成测试验证 JSON、隔离目录、调用者数据路径不受影响和参数界限。

本轮结果：3 个文件、21 项测试通过（13 项新运行测试、2 项新脚本测试、6 项原有检索测试）；所新增脚本和测试的 eslint、两个脚本的 `node --check` 通过。整合后 Windows 与 Linux 的全局 lint、TypeScript 检查均通过，详见本轮发布验收记录。

- 主报告：`.test-artifacts/mcp-search-benchmark-windows.json`
- Linux 报告：`.test-artifacts/mcp-search-benchmark-linux.json`
- 同次 stdout JSON：`.test-artifacts/mcp-search-benchmark-windows.stdout.json`
- 进度与运行日志：`.test-artifacts/mcp-search-benchmark-windows.stderr.log`
- 回归测试日志：`.test-artifacts/mcp-search-runtime-tests.log`
- lint / 类型检查日志：`.test-artifacts/mcp-search-benchmark-lint.log`、`.test-artifacts/mcp-search-benchmark-types.log`

`.test-artifacts` 为本地验收产物，未作为源码提交；本文件保存实际结果及复现方式。`npm run benchmark:mcp:search` 提供相同入口。
