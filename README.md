# lark-bot

个人飞书多 Bot 通用底座（模块化单体 + 三层插件化架构），首批内置两个每日主动学习 Agent：

- **历史随身听（History Bot）**：按预设因果大纲每日推送 800–1200 字口语化音频故事 + 固定三问主动复盘 + FSRS 遗忘曲线排期 + 次日开篇补讲。
- **英语陪练（English Bot）**：面向基础恢复至进阶的 L1–L4 离散分级听力（先盲听、后展开原文与词块）+ 语音由 `Qwen-Omni` 直接听音纠音，纯文字按理解与语法评分+ 近 7 次滑动窗口升档建议与迟滞自动降压。

## 核心特点

- 两个飞书应用在同一进程内使用独立的 `WSClient`，通过单聊绑定用户。Card JSON 2.0 承载音频、复盘和原文折叠。
- 每天北京时间 08:00 启动生成并发送音频卡。已有待复盘剧集时发提醒。启动巡检和每 15 分钟补跑可以复用已上传的音频。
- `bots/` 可复用 `capabilities/learning/`，两层通过 `platform/` 公开契约访问飞书、模型、调度与 SQLite WAL。
- DeepSeek 处理文本，阿里云百炼处理语音复盘，火山豆包分段合成音频，FFmpeg 完成双向转码。音频任务完成后清理临时目录。

## 技术栈

- **运行时**：Node.js 22+ LTS · TypeScript 5 · pnpm 10
- **飞书接入**：`@larksuiteoapi/node-sdk`
- **AI 与音频**：`openai` · 火山引擎豆包 TTS · `ffmpeg` / `ffprobe`
- **数据与校验**：`better-sqlite3` (WAL) · `drizzle-orm` · `zod` (v4)
- **学习与调度**：`ts-fsrs` · `croner` · `pino`

## 项目文档与工程门禁

| 文档 | 内容说明 |
|---|---|
| [AGENTS.md](./AGENTS.md) | **AI 工程宪章与硬红线**：三层单向依赖禁令、5 条反防御性编程与反冗余死规矩、验证门禁纪律 |
| [PLAN.md](./PLAN.md) | **自治开发里程碑账本**：M1–M6 串行执行、仅 M2 内双 Worktree、文件白名单与验收门禁 |
| [01-PRD.md](./docs/01-PRD.md) | **产品需求文档**：历史与英语双 Agent 完整功能规格、L1–L4 自适应进阶规则、统一防漏听与完结/补跑边界、斜杠命令集与验收标准 |
| [02-ARCHITECTURE.md](./docs/02-ARCHITECTURE.md) | **顶层架构设计文档**：三层插件化架构、模块职责与 I/O 边界、Episode 状态机与核心时序图、技术选型决策记录（ADR）、多 Bot 扩展设计 |
| [03-DEVELOPMENT-SPEC.md](./docs/03-DEVELOPMENT-SPEC.md) | **开发细节与接口契约文档**：目录结构、核心 TypeScript 接口、SQLite 5 表 Schema、飞书 SDK 与 Card 2.0 精确协议、火山 TTS 分段拼接与 Qwen-Omni 流式硬约束、算法纯函数与测试规范 |
| [04-SETUP-AND-OPERATIONS.md](./docs/04-SETUP-AND-OPERATIONS.md) | **环境配置与运维指南**：飞书开放平台双 Bot 配置清单、国内 API 密钥准备、`.env.example` 模板、`drizzle-kit studio` 用法、`systemd` 部署、SQLite 热备与错误码排查 |

## 当前状态

M0 规范已收口。M1 → M2 → M3 → M4 → M5 → M6 依次实施，每阶段独立 Review 后本地提交并交接。仅 M2 内部并行实现两组平台适配器。详见 [执行账本](./PLAN.md)。
