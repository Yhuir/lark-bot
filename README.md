# lark-bot

个人飞书多 Bot 通用底座（模块化单体 + 三层插件化架构），首批内置两个每日主动学习 Agent：

- **历史随身听（History Bot）**：按预设因果大纲每日推送 800–1200 字口语化音频故事 + 固定三问主动复盘 + FSRS 遗忘曲线排期 + 次日开篇补讲。
- **英语陪练（English Bot）**：面向基础恢复至进阶的 L1–L4 离散分级听力（先盲听、后展开原文与词块）+ 原生音频多模态纠音（`Qwen-Omni` 直听发音与语法）+ 近 7 次滑动窗口升档建议与迟滞自动降压。

## 核心特点

- **极简可靠、免公网 IP**：基于飞书官方 `@larksuiteoapi/node-sdk` 单进程多 `WSClient` 长连接 + Card JSON 2.0 内嵌音频播放器与原生客户端折叠面板。
- **三层插件化扩展**：`platform/`（通用飞书多 Bot 底座）→ `capabilities/learning/`（可复用学习闭环引擎）→ `bots/`（即插即拔 Bot 插件），未来可零侵入扩展任意学习类或非学习类飞书 Bot。
- **纯国内商业 API 最优混搭**：DeepSeek（大纲/剧本/文本批改）+ 阿里云百炼 `Qwen-Omni`（原生流式听音纠错）+ 火山引擎豆包 TTS（自动按句分段 + FFmpeg 无缝拼接 OPUS）。
- **克制、零防御冗余**：单文件 SQLite WAL（`better-sqlite3` + `drizzle-orm`），**无独立后台管理页面**（飞书斜杠命令 + `drizzle-kit studio`），**无审计系统**，**无未启用备用适配器**，**无本地音频堆积**。

## 技术栈

- **运行时**：Node.js 22+ LTS · TypeScript 5 · pnpm
- **飞书接入**：`@larksuiteoapi/node-sdk`
- **AI 与音频**：`openai` · 火山引擎豆包 TTS · `ffmpeg` / `ffprobe`
- **数据与校验**：`better-sqlite3` (WAL) · `drizzle-orm` · `zod` (v4)
- **学习与调度**：`ts-fsrs` · `croner` · `pino`

## 项目文档与工程门禁

| 文档 | 内容说明 |
|---|---|
| [AGENTS.md](./AGENTS.md) | **AI 工程宪章与硬红线**：三层单向依赖禁令、5 条反防御性编程与反冗余死规矩、验证门禁纪律 |
| [PLAN.md](./PLAN.md) | **自治开发里程碑账本**：M1–M6 任务拆分、文件白名单、M4/M5 双 Worktree 并行策略与确定性验收命令 |
| [01-PRD.md](./docs/01-PRD.md) | **产品需求文档**：历史与英语双 Agent 完整功能规格、L1–L4 自适应进阶规则、统一防漏听与完结/补跑边界、斜杠命令集与验收标准 |
| [02-ARCHITECTURE.md](./docs/02-ARCHITECTURE.md) | **顶层架构设计文档**：三层插件化架构、模块职责与 I/O 边界、Episode 状态机与核心时序图、技术选型决策记录（ADR）、多 Bot 扩展设计 |
| [03-DEVELOPMENT-SPEC.md](./docs/03-DEVELOPMENT-SPEC.md) | **开发细节与接口契约文档**：目录结构、核心 TypeScript 接口、SQLite 5 表 Schema、飞书 SDK 与 Card 2.0 精确协议、火山 TTS 分段拼接与 Qwen-Omni 流式硬约束、算法纯函数与测试规范 |
| [04-SETUP-AND-OPERATIONS.md](./docs/04-SETUP-AND-OPERATIONS.md) | **环境配置与运维指南**：飞书开放平台双 Bot 配置清单、国内 API 密钥准备、`.env.example` 模板、`drizzle-kit studio` 用法、`systemd` 部署、SQLite 热备与错误码排查 |

## 当前状态

- [x] 需求对齐、架构评审、工程宪章（`AGENTS.md`）与里程碑计划（`PLAN.md`）定案
- [ ] Phase 1：MVP 核心闭环代码实现（M1 → M6）
- [ ] Phase 2：体验增强与新 Bot 插件扩展
