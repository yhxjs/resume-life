# MCP 检索基准

基准使用临时数据库与合成资料，检查完整结果、分页顺序、并发写入和过期游标，同时记录延迟。不读取用户资料，不调用模型；运行报告写入 Git 忽略目录 `.test-artifacts/`。

## 复现

在项目 Node 环境执行。Windows 与 WSL 使用各自原生目录和依赖；比较两版代码时保持数据、参数与基准脚本一致，并避免同时运行其他重任务。

```sh
# 七领域、长正文、直接调用与独立 SDK stdio
npm run benchmark:mcp:search:extended -- --sizes=10000 --body-chars=4096 --limit=50 --samples=10 --output=.test-artifacts/mcp-search-extended.json

# 单领域、短正文的大规模分页
npm run benchmark:mcp:search -- --help
```

七个领域为简历、项目、项目材料、投递、面试、题库和错题。每域生成指定数量的记录，搜索标记位于正文末尾，覆盖全中、半数、稀疏和零命中查询。

## 测量口径

- **冷计数首屏**：每轮通过不改变查询结果的写入使计数缓存失效，再取得首屏和精确总数。最多采集 5 轮，轮换查询顺序；不含进程启动，不等于操作系统冷盘。
- **完整分页**：直接调用和独立 stdio 进程分别遍历全部 ID，核对数量、重复、顺序及哈希。续页 P95 与首次搜索延迟分别报告。
- **并发**：独立 writer 在查询期间提交写入，记录时间交集、锁冲突和游标失效；停止写入后再次核对全量结果。有限时长、单 writer 的结果不推断为长期多 writer 保证。
- **可追溯性**：JSON 包含参数、平台、Node/SQLite、Git 状态及执行前后源码哈希。`domainProfiles` 是单独的分领域诊断，不叠加为 stdio 延迟。

## 保留的测量：2026-12-01

报告对应提交 `e511aad71fdd9db4ab8dd1c0c99505e17909f5ac`，两平台均为 `ok:true`。环境为 Ryzen 7 5800H、Node 24.21.0、SQLite 3.53.4、DB v18；每域 10,000 条，共 70,000 条，每条正文 4,096 个 UTF-16 单元，每页 50 条。

下表为 SDK stdio 冷计数首屏的五轮样本。它是历史开发机测量，不代表当前 HEAD 或所有设备的性能，也不作为 CI 耗时门槛。

| 查询（精确总数） | Windows P50 / P95 | WSL2 Ubuntu P50 / P95 |
| --- | ---: | ---: |
| 全中（70,000） | 806 / 820 ms | 207 / 207 ms |
| 半数（35,000） | 957 / 969 ms | 353 / 363 ms |
| 稀疏（721） | 669 / 670 ms | 294 / 301 ms |
| 零命中（0） | 653 / 655 ms | 286 / 286 ms |

两种调用方式均完成全量 ID 核对，无遗漏、重复或乱序。Windows 的 direct / stdio writer 各提交 150 次，Linux 分别为 151 / 150 次，四轮均无 `SQLITE_BUSY`。并发修改触发预期的旧游标 `CONFLICT`；停止写入后的全量遍历仍通过。

Linux 使用干净原生 checkout；Windows 报告记录 `gitDirty:true`，当时改动仅涉及文档和 CI 配置。两平台分别核对运行前后源码未改变；合成数据库已清理。五个样本的 P95 不代表长期尾延迟。

原始报告位于本机 `.test-artifacts/mcp-20261201/`，不随 Git 分发：

| 报告 | SHA-256 |
| --- | --- |
| `windows-search-final.json` | `b17372063d83a040aaa211409ea461aeecf50469c911d8c04ffa0d9de234585b` |
| `linux-search-final.json` | `522c8d5f5be918b9e356c302d208baafb60d0570af7acde980a754a60b46948b` |
