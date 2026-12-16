# lark-bot

个人飞书多 Bot 通用底座（模块化单体 + 三层插件化架构），内置以下每日主动学习 Agent。

- **历史随身听（History Bot）**：按本地定稿分集库顺序播报原稿，每集目标 1300～1800 字、5～8 分钟，原稿最多 2000 字，收听目标少于 10 分钟。卡片展示约 200～350 字脉络要点，配三问、FSRS 排期与下一集开篇补讲。
- **英语陪练（English Bot）**：面向基础恢复至进阶的 L1–L4 离散分级听力（先盲听、后展开原文与词块）+ 语音由 `Qwen-Omni` 直接听音纠音，纯文字按理解与语法评分+ 近 7 次滑动窗口升档建议与迟滞自动降压。
- **历史 3 分钟（`history-brief`，可选）**。默认从安史之乱开始，也可用 `/topic <主题>` 生成 10–20 集历史大纲。每天推送一段目标 800～1200 字、约 3～5 分钟的 AI 故事，配三问、独立 FSRS 和下一集开篇补讲。

## 核心特点

- 启用的飞书应用在同一进程内各用一个 `WSClient`，通过单聊绑定用户，共用 SQLite，学习记录按 `(bot_id, open_id)` 隔离。Card JSON 2.0 承载音频、复盘和原文折叠。
- 启动时及运行期每分钟巡检。默认在北京时间 08:00 到点后发送音频卡，已有待复盘剧集时发提醒，发卡补跑复用已上传的音频。用户可自设时间或暂停。
- `bots/` 可复用 `capabilities/learning/`，两层通过 `platform/` 公开契约访问飞书、模型、调度与 SQLite WAL。
- DeepSeek 负责英语与历史短课生成、各 Bot 的文字批改与问答，以及历史离线导入的学习资料提取。阿里云百炼处理含语音的复盘，火山豆包分段合成音频，FFmpeg 完成转码。

## 启用历史 3 分钟

为第三个 Bot 创建独立飞书自建应用，按运维指南开启机器人能力、授权、订阅长连接事件和卡片回调并发布。将 `HISTORY_BRIEF_FEISHU_APP_ID` 与 `HISTORY_BRIEF_FEISHU_APP_SECRET` 一并填入 `.env`，可用 `HISTORY_BRIEF_TTS_VOICE` 覆盖默认继承的历史音色。启动后在对应机器人单聊发送 `/start` 和 `/now`。 [飞书应用配置清单](./docs/04-SETUP-AND-OPERATIONS.md#2-飞书开放平台配置清单)

## 导入历史分集库

在历史随身听单聊发送 `/catalog` 或无参 `/topic`，也可点「课程目录」或「切换专题」。目录卡可原地翻页，查看每集的预计时长和当前卷的学习进度，或点击「学习本卷」换卷。

从 `pnpm history:import --help` 查看导入参数。可先用 `--dry-run` 预览分集，再正式导入到默认目录 `data/history-library/`。Windows 用 `pnpm deploy:win --sync-history-library` 通过 SCP 同步私有 JSON。空库时各 Bot 可照常启动，历史随身听的课程入口会提示导入。操作见 [历史分集库离线导入与 Windows 同步](./docs/04-SETUP-AND-OPERATIONS.md#53-历史分集库离线导入与-windows-同步)。

## 技术栈

- **运行时**：Node.js 22+ LTS · TypeScript 5 · pnpm 10
- **飞书接入**：`@larksuiteoapi/node-sdk`
- **AI 与音频**：`openai` · 火山引擎豆包 TTS · `ffmpeg` / `ffprobe`
- **数据与校验**：`better-sqlite3` (WAL) · `drizzle-orm` · `zod` (v4)
- **学习与调度**：`ts-fsrs` · `croner` · `pino`

## 项目文档与工程门禁

| 文档 | 内容说明 |
|---|---|
| [AGENTS.md](./AGENTS.md) | 工程约束与验收门禁 |
| [PLAN.md](./PLAN.md) | 里程碑、文件白名单与验收记录 |
| [01-PRD.md](./docs/01-PRD.md) | 各 Bot 课程模式、学习流程与命令 |
| [02-ARCHITECTURE.md](./docs/02-ARCHITECTURE.md) | 三层边界、内容策略与剧集状态机 |
| [03-DEVELOPMENT-SPEC.md](./docs/03-DEVELOPMENT-SPEC.md) | 接口、分集库格式、数据库与外部协议 |
| [04-SETUP-AND-OPERATIONS.md](./docs/04-SETUP-AND-OPERATIONS.md) | 飞书配置、离线导入、Windows 部署与故障恢复 |

## 当前状态

本地分集库历史随身听和分级英语陪练默认启动，历史 3 分钟按凭证启用。各阶段验收状态见 [执行账本](./PLAN.md)。
