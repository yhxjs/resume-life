# 简历奕生设计规范

应用界面使用共享语义色和组件样式。新界面复用这些令牌。简历纸面样式由模板管理。

## 视觉主题

墨绿导航承载品牌，内容区用纸张色和卡面分层，页脚使用页面底色与细分隔线。标题用宋体，分数与题号用等宽数字。主题跟随系统 `prefers-color-scheme`。实际色值统一定义在 [全局样式](src/app/globals.css)。

## 语义色

| 用途 | 令牌 |
| --- | --- |
| 页面、卡片、内容分区 | `--bg`、`--card`、`--surface`、`--surface-2` |
| 正文、辅助文本、细线 | `--ink`、`--muted`、`--faint`、`--line`、`--line-strong` |
| 主要动作和选中状态 | `--primary`、`--primary-hover`、`--primary-soft`、`--on-primary` |
| 提示和危险操作 | `--accent`、`--accent-wash`、`--danger`、`--danger-wash`、`--on-danger` |
| 导航和品牌 | `--chrome`、`--chrome-ink`、`--chrome-muted`、`--chrome-line`、`--chrome-active`、`--on-chrome-active`、`--chrome-dot` |

## 字体

- 宋体用于页标题、章节标题和品牌字标。正文与表单使用 Geist 和系统中文无衬线字体。题号和计分使用 Geist Mono。
- 页标题与章节标题使用共享组件的字号。纸面预览与打印使用独立的 `.paper` 字号和 A4 布局。

## 签名元素（品牌记忆点）

- 品牌字标「简历奕生」：宋体 + 橄榄圆点（导航）；拉丁名 resume-life 仅作辅助，用于页脚与 metadata
- 墨绿 chrome 导航 + 底部 2px 橄榄线
- 章节标题 = 橄榄方块 + 宋体（`SectionTitle`）；首页 hero 下短橄榄规则线
- 首页列表上下 3px 双线（印刷规则线）
- mono 计分数字（评分卡/报告/题号）

## 共享组件

共享样式见 [UI 样式](src/lib/ui.ts)，公共标题和状态组件见 [基础组件](src/components/common/ui-bits.tsx)。

- **按钮**：`btnPrimary`（橄榄绿实心）/ `btnGhost`（描边）/ `btnDanger`（红描边）/ `btnDangerSolid`（确认弹窗用实心红）。一律 `rounded-lg`、`focus-visible` 焦点环、`disabled:opacity-50`。
- **输入**。单行使用 `inputCls`，多行按内容长度选用 `textareaShortCls`、`textareaCls` 或 `textareaTallCls`，表单标签使用 `labelCls`。
- **面板**：`cardCls` 使用 `bg-card`、描边与轻阴影。弹窗采用 `dialogCardCls`，使用同一语义卡面和浮层阴影。
- **页面头**：`PageHeader`（标题 + 说明 + 右侧动作插槽）。
- **列表行**：`divide-y divide-line`，行内悬停 `hover:bg-surface rounded-lg`。
- **状态**：复用 `textOk`、`textWarn`、`textErr`、`textInfo` 和胶囊徽章 `badgeCls`。
- **评分配色**：`scoreTextCls(v)`：≥7 主色绿、≥4 琥珀、<4 红（练习/面试通用）。
- **加载/空态**：`Loading`（骨架脉冲）、`Empty`（提示 + 引导动作）。

## 布局

- 全局内容壳宽度上限为 1600 px，使用响应式内边距。工作台和列表利用宽布局，独立表单与报告使用更窄的阅读区域。
- 顶栏保持在视口顶部，覆盖层显示在顶栏上方。按钮、卡片、弹窗和标签复用各自的共享圆角样式。

## 数据与交互

- 应用开发和生产命令只监听 `127.0.0.1`；跨设备访问必须由外部 VPN 或带认证与 TLS 的反向代理承担身份边界。
- 备份采用带密码的 `.rlbackup` 容器。凭证和浏览器草稿的保留规则见 [数据生命周期](docs/DATA-LIFECYCLE.md)。
- 请求读取、文件上传、项目材料正文、模型输入和备份记录分别使用共享预算模块，超限请求在解析或持久化前拒绝。
- 列表页使用稳定游标分页；搜索由共享可取消防抖 Hook 管理，过期响应不能覆盖当前筛选状态。
- 遮罩工作流复用统一 `Modal`/`Drawer` 语义原语，详情页和工具页使用数据 Hook 与领域显示组件分离网络命令和展示职责。

## 动效

- 动效用于状态变化。弹窗遮罩 120 ms 淡入，内容 140 ms 淡入并轻微缩放。系统开启 `prefers-reduced-motion` 时，缩短过渡和动画。
