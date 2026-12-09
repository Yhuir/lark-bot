# 顶层架构设计文档

> **文档版本**：v1.0  
> **架构范式**：模块化单体（Modular Monolith） + 六边形分层（Ports & Adapters） + 三层插件化底座  
> **核心目标**：高内聚、低耦合、零过度设计、极低资源占用、支持长期扩展任意飞书 Bot Agent

---

## 1. 架构设计原则

1. **模块化单体，拒绝过度拆分**：单 Node.js 进程运行所有 Bot 与调度任务，无进程间网络序列化开销、无多余中间件（无 Redis/MQ/独立 DB 容器），常驻内存控制在 **~60–120 MB**，兼顾极简运维与微秒级本地数据访问。
2. **依赖倒置与单向边界**：核心业务引擎（`capabilities/`）与具体学科策略（`bots/`）**零飞书 SDK 依赖、零具体数据库驱动依赖、零具体模型厂商 SDK 依赖**；所有外部 I/O 收敛在 `platform/` 适配器层。
3. **Schema-First AI 编排**：所有 LLM 文本与音频批改输出全部使用 `Zod` 定义强类型契约，在系统边界完成严格校验，内部代码直接使用强类型对象，**严禁层层防御性判空与静默兜底**。
4. **Embedded-First 高性能存储**：采用 `better-sqlite3`（C++ 原生同步驱动）开启 WAL 模式，单机读写微秒级、零网络 RTT；上层使用 `drizzle-orm` 保持类型安全，并保留未来平滑迁往 PostgreSQL 的能力。
5. **克制的开源复用 & 零审计冗余**：仅引入高 Star 官方 SDK 与社区事实标准库（核心依赖仅 8 个）；**不做审计系统**，不建审计表，仅保留轻量结构化运行日志（`pino`）。

---

## 2. 三层插件化整体架构

为确保 `lark-bot` 既能完美支撑首批两个学习 Bot，又能无缝扩展未来完全不同形态的飞书 Bot（如记账、灵感速记、科技早报、知识库问答等），整个系统严格划分为 **3 层**：

```mermaid
flowchart TB
    subgraph L3["Layer 3: src/bots/ (独立 Bot 插件 · 即插即拔、互不耦合)"]
        Hist["bots/history/\n历史随身听策略\n(大纲/因果故事/三问/评分)"]
        Eng["bots/english/\n英语陪练策略\n(L1~L4档位/盲听词块/原生纠音)"]
        FutureLearn["未来扩展: bots/japanese/\n(复用 learning 能力包)"]
        FutureOther["未来扩展: bots/expense/ 等\n(直连 platform, 零学习依赖)"]
    end

    subgraph L2["Layer 2: src/capabilities/ (可选领域能力包 · 按需引入)"]
        Learn["capabilities/learning/\n学习闭环引擎\n(Episode 状态机 / 防漏听游标 / 多条语音聚合 / FSRS / 卡片模板 / learning_* 表)"]
    end

    subgraph L1["Layer 1: src/platform/ (通用飞书多 Bot 底座 · 100% 与业务无关)"]
        Runtime["runtime.ts\n插件注册表 + 优雅启停"]
        Feishu["feishu/\n多Bot WSClient + 幂等表 + 音频收发 + Card JSON 2.0"]
        AI["ai/\nDeepSeek 文本 + Qwen-Omni 听音 + 火山豆包分段 TTS + FFmpeg 双向转码"]
        Cron["scheduler.ts\ncroner 定时调度 + 15min 幂等补跑 (Asia/Shanghai)"]
        DB["db.ts\nbetter-sqlite3 (WAL) + Drizzle + processed_events"]
        Log["logger.ts\npino 轻量运行日志"]
    end

    subgraph External["外部系统"]
        LarkCloud["飞书开放平台\n(Bot 1 & Bot 2 长连接 + OpenAPI)"]
        DomesticAI["国内 AI 服务\n(DeepSeek / 阿里云百炼 / 火山引擎)"]
        SQLiteFile[("data/lark-bot.db\nSQLite WAL")]
    end

    Hist -->|"实现 LearningStrategy"| Learn
    Eng -->|"实现 LearningStrategy"| Learn
    FutureLearn -.->|"实现 LearningStrategy"| Learn
    Learn -->|"输出 FeishuBotPlugin"| L1
    FutureOther -.->|"直接实现 FeishuBotPlugin"| L1

    Feishu <-->|"WebSocket + HTTPS"| LarkCloud
    AI <-->|"HTTPS"| DomesticAI
    DB <--> SQLiteFile
```

### 2.1 层间依赖硬规则（严禁反向或跨层污染）

| 层级 | 允许依赖 | 严格禁止 |
|---|---|---|
| `src/platform/` | 外部官方 SDK（飞书 / OpenAI / Drizzle / croner / pino / zod） | 严禁 import `capabilities/` 或 `bots/` 中任何代码 |
| `src/capabilities/learning/` | `src/platform/` 对外接口契约、`ts-fsrs`、`zod` | 严禁 import 具体某个 Bot（如 `bots/history`）或直接耦合飞书原始 WS 帧 |
| `src/bots/<name>/` | `src/platform/` 契约；学习类 Bot 可选引入 `src/capabilities/learning/` | 严禁 `bots/A` 引用 `bots/B`；策略纯函数禁止直接执行网络或数据库 I/O |

---

## 3. 核心模块职责与精确 I/O 边界

| 模块路径 | 唯一职责（高内聚） | 输入（Input） | 输出（Output） |
|---|---|---|---|
| `platform/feishu/` | 维护多 Bot `WSClient`、事件幂等拦截、下载用户语音、上传 OPUS 文件、发送/更新 Card 2.0（强制 `enable_forward: false` 与 3s 快返） | 飞书原生事件 / 内部发卡与文件指令 | 标准化 `InboundMessage`、`CardAction` / 飞书 `message_id`、`file_key` |
| `platform/ai/` | 无状态 AI 与音频原子能力：结构化文本生成、原生音频多模态评分、商业 TTS 合成、FFmpeg 双向转码（`toFeishuOpus` & `toModelWav`） | `PromptSpec + ZodSchema` / `AudioPaths + Prompt` / `Text + VoiceConfig` | 强类型校验对象 `T` / `{ opusPath, durationMs }` / `wavPath` |
| `platform/db.ts` | 初始化 SQLite WAL 连接、导出 Drizzle 实例、维护公共 `processed_events` 幂等表与 WAL Checkpoint | Drizzle 查询 / 事务回调 | 强类型行记录 |
| `platform/scheduler.ts` | 按插件声明的 `CronTaskSpec[]` 注册 `Asia/Shanghai` 定时任务并管理启停与防重入锁 | `CronTaskSpec[]` | 定时回调执行 |
| `capabilities/learning/fsrs.ts` | 封装 `ts-fsrs`，执行纯遗忘曲线间隔重复计算 | `(cardState, rating: 1\|2\|3\|4, now)` | `nextCardState`（纯函数、零 I/O） |
| `capabilities/learning/engine.ts` | 学习领域编排指挥官：状态机推进、防漏听游标、多条语音聚合、斜杠命令、调用策略与 AI/FSRS 并驱动发卡 | 4 个核心用例入口 + 斜杠命令 | 持久化状态变更 + 调用 `PlatformContext` 发卡 |
| `bots/history/` | 历史学科纯策略：大纲 Prompt、因果故事与三问 Prompt、历史评分 Schema 与补讲判定、音色配置 | 轨道上下文 / 前序摘要 / 到期卡片 / 用户作答 | 纯数据 `PromptSpec`、强类型 Schema、`FeishuBotPlugin` 装配 |
| `bots/english/` | 英语学科纯策略：L1–L4 难度表、场景大纲/短文 Prompt、原生音频纠音 Schema、近 7 次滑动窗口升降级纯函数 | 轨道上下文 / 近期复盘记录 / 到期词块 / 音频作答 | 纯数据 `PromptSpec`、`LevelDecision`、`FeishuBotPlugin` 装配 |

---

## 4. 核心状态机与业务时序

### 4.1 Episode 生命周期状态机

合并了课程大纲节点与每日剧集为单一实体 `learning_episodes`，通过显式状态流转贯穿全生命周期：

```mermaid
stateDiagram-v2
    [*] --> planned: /topic 预生成 10~20 集大纲占位
    planned --> ready: 07:55 预生成剧本 + TTS + FFmpeg OPUS + 飞书上传
    ready --> pushed: 08:00 推送 Card 2.0 音频卡片与三问
    pushed --> collecting: 收到第 1 条用户语音或文字作答
    collecting --> collecting: 继续补充作答 (支持多条 60s 语音分段)
    collecting --> completed: 点击【提交批改】-> 评分 + 更新 FSRS + 标记补讲
    pushed --> skipped: 次日未复盘 -> 用户点击【跳过本集】或发 /skip
    collecting --> skipped: 用户放弃当前未提交复盘 -> 发 /skip
    completed --> [*]
    skipped --> [*]
```

### 4.2 每日定时预生成与推送时序（含统一防漏听）

```mermaid
sequenceDiagram
    autonumber
    participant Cron as Scheduler (croner)
    participant Engine as LearningEngine
    participant DB as SQLite (WAL)
    participant Strategy as History / English Strategy
    participant AI as Platform AI (DeepSeek + TTS + FFmpeg)
    participant Feishu as Platform Feishu

    Note over Cron,Feishu: 07:55 后台预生成阶段（毫秒级推送的关键）
    Cron->>Engine: prepareDailyEpisode(botId)
    Engine->>DB: 查询活跃轨道 & 是否存在 pushed/collecting 阻塞集
    alt 存在未复盘的阻塞集
        Engine-->>Cron: 返回 PAUSED_PENDING_REVIEW（零 LLM / TTS 消耗）
    else 无阻塞集（上一集已 completed / skipped 或首集）
        Engine->>DB: 读取下一条 planned 剧集 + 前两集摘要 + 到期 FSRS 卡片 + 昨日补讲标记
        Engine->>Strategy: buildEpisodePrompt(context)
        Strategy-->>Engine: PromptSpec + ZodSchema
        Engine->>AI: generateStructured(DeepSeek) -> 剧本 + 三问 + 摘要 + 新知识点
        Engine->>AI: synthesizeSpeech(TTS) -> toFeishuOpus(FFmpeg)
        Engine->>Feishu: uploadOpus(opusPath, durationMs) -> file_key
        AI-->>AI: 立即删除本地临时音频文件
        Engine->>DB: 更新剧集为 ready（写入内容、三问、file_key、duration_ms）
    end

    Note over Cron,Feishu: 08:00 准点推送阶段
    Cron->>Engine: pushDailyMessage(botId)
    Engine->>DB: 检查今日是否存在 ready 剧集或阻塞集
    alt 存在 ready 剧集
        Engine->>Feishu: 发送 Card 2.0 音频卡 + 三问（英语默认折叠原文）
        Engine->>DB: 状态更新 ready -> pushed，记录 card_message_id
    else 处于防漏听暂停态
        Engine->>Feishu: 发送轻量「复习提醒卡」（附【跳过上一集】按钮）
    end
```

### 4.3 多条语音聚合与 3 秒快返异步批改时序

```mermaid
sequenceDiagram
    autonumber
    participant User as 用户 (飞书客户端)
    participant GW as Platform Feishu (WSClient)
    participant Engine as LearningEngine
    participant DB as SQLite (WAL)
    participant AI as Platform AI (FFmpeg + Qwen-Omni / DeepSeek)
    participant FSRS as ts-fsrs

    User->>GW: 发送语音 #1 (OPUS ≤60s)
    GW->>DB: 幂等检查并写入 processed_events(event_id)
    GW->>Engine: onMessage(InboundMessage: messageId + fileKey，不下载音频)
    Engine->>DB: 写入 learning_submissions，状态 pushed -> collecting
    Engine->>GW: 轻提示「已收到第 1 条回答，答完请点【提交批改】」

    User->>GW: 发送语音 #2 或文字补充
    GW->>Engine: onMessage(InboundMessage)
    Engine->>DB: 追加写入 learning_submissions

    User->>GW: 点击卡片按钮【提交批改】
    GW->>Engine: onCardAction(submit_review)
    Engine->>Engine: 检查 episodeId 进程内批改并发锁（防双击重复扣费）
    Engine-->>GW: ≤100ms 立即返回 Toast「正在批改中...」（满足飞书 3s 超时约束）
    Note over Engine,AI: 后台异步执行批改任务（受 Graceful Shutdown 追踪）
    Engine->>DB: 拉取本集全部 submissions
    alt 含语音作答（英语必走 / 历史语音复盘复用）
        Engine->>GW: 按 source_message_id + file_key 批量下载临时 OPUS
        Engine->>AI: toModelWav(FFmpeg) -> evaluateAudio(Qwen-Omni, stream=true)
        AI-->>AI: finally 块立即删除全部临时 OPUS / WAV 文件
    else 纯文字作答
        Engine->>AI: generateStructured(DeepSeek, json_object)
    end
    Engine->>FSRS: 按评分计算新旧卡片下次复习时间 (due_at)
    Engine->>DB: 单事务落库：feedback + FSRS 卡片更新 + 状态置 completed
    opt 英语 Bot 专属
        Engine->>Engine: evaluateLevelProgress(含 ease_mode 迟滞判定 + 近 7 次滑窗)
    end
    Engine->>GW: 发送结构化复盘反馈卡（若达升档条件附【升级至 L{n}】按钮）
```

---

## 5. 技术栈与关键架构决策记录（ADR）

### 5.1 核心依赖清单（仅 8 个生产核心库，全高 Star / 官方标准）

| 职责 | 选定开源包 | 性质 / 生态 | 选型理由 |
|---|---|---|---|
| **运行时** | **Node.js 22+ LTS** + TypeScript 5 + `pnpm` | 行业标准 | 飞书官方 `@larksuiteoapi/node-sdk` 一等公民支持，7×24 长连接最稳 |
| **飞书接入** | `@larksuiteoapi/node-sdk` | 飞书官方 SDK | 原生支持单进程多 `WSClient` 实例与 Card JSON 2.0，无 Python SDK 全局 loop 暗坑 |
| **大模型接入** | `openai` | OpenAI 官方 SDK (~9.5k★) | 标准协议一套直连 DeepSeek 与阿里云百炼 `Qwen-Omni`，无需 `litellm` 重型代理 |
| **强类型校验** | `zod` | 社区标杆 (~37k★) | 入口 `.env` 校验 + LLM 结构化 JSON 输出强校验二合一 |
| **ORM** | `drizzle-orm` + `drizzle-kit` | 高性能轻 ORM (~36k★) | 零运行时负担、原生 SQL 级性能；自带 `drizzle-kit studio` 免费充当数据查看后台 |
| **数据库引擎** | `better-sqlite3`（SQLite 3 WAL） | 社区标杆 (~20k★) | C++ 原生同步 SQLite，微秒级读写，单文件易备份，0 运维成本 |
| **间隔重复** | `ts-fsrs` | Anki FSRS 官方库 (~911★) | 现代 FSRS 算法，预测留存率远超 SM-2，零手写公式 |
| **定时调度** | `croner` | 轻量零依赖 (~1.5k★) | 原生 `Asia/Shanghai` 时区支持，替代重型调度框架与额外调度表 |
| **运行日志** | `pino` | 高性能日志标杆 (~16k★) | 极低开销 JSON/美化运行日志（非审计系统） |

> 外部系统工具：仅依赖系统级 `ffmpeg`（附带 `ffprobe`）执行音频格式双向转码与精确毫秒时长提取。

### 5.2 关键取舍说明（为什么不选其他方案）

- **为什么选 Node.js 22+ LTS 而不是 Bun？**  
  飞书官方 `@larksuiteoapi/node-sdk` 的长连接底层依赖 Node 生态的 `ws` / `axios` / `protobufjs`，在 Bun 兼容层长期挂机存在偶发断连风险。Node.js 22+ LTS + `better-sqlite3`（C++ 原生绑定）在本地存储性能上不逊于 `bun:sqlite`，且 7×24 挂机稳定性与开源项目通用度显著更高。
- **为什么选 TypeScript 而不是 Python 或 Go？**  
  本系统 99.5% 的端到端耗时在外部 AI/TTS HTTP 请求，Go/Rust 的微秒级 CPU 优势体感为 0，且 Rust 无飞书官方 SDK、Go 缺乏 Zod 级别的类型与 JSON Schema 一体化体验；Python 版飞书 SDK 存在模块级全局 Event Loop 限制，双 Bot 需线程/子进程隔离。TypeScript 兼顾原生单进程多 Bot、`ts-fsrs` 官方活跃生态、Zod 强类型 AI 编排与未来 PWA/小程序类型共享。
- **为什么不接入 `edge-tts`，且 V1 只实现火山豆包 TTS 一家？**  
  微软频繁升级 Edge Read Aloud 反滥用校验（`Sec-MS-GEC`），第三方逆向库频繁 403 不可靠；同时在 V1 同时维护两家商业 TTS 属于典型的 YAGNI 冗余。直接唯一对接**火山引擎豆包 TTS**（有声书说书表现力国内第一梯队），代码仅需 ~55 行原生 `fetch` + 按句分段 + FFmpeg 无缝拼接，零多余依赖、零闲置分支。
- **为什么不单独接 Whisper / ASR？**  
  英语纠音刚需原生音频多模态模型（避免 Whisper 把错误发音和病句自动转写“洗白”）。既然已接入阿里云百炼 `Qwen-Omni`，历史 Agent 的语音复盘直接复用同一 `evaluateAudio` 接口，直接砍掉一整条独立 ASR 链路。
- **为什么 V1 不引入 Web 框架（Hono / Fastify）？**  
  飞书长连接为服务端主动向外建连，V1 不对外暴露 HTTP 服务。核心业务已封装在 `capabilities/learning/engine.ts` 的 4 个用例中，未来若需做移动端/PWA，只需在 `src/platform/http/` 挂载 Hono 路由层即可，核心代码零修改。

---

## 6. 多 Bot 长期扩展设计

仓库通过单一极简插件接口 `FeishuBotPlugin` 实现无限扩展：

1. **新增第 3 个学习类 Bot（如日语随身听 `bots/japanese`）**：
   - 在 `src/bots/japanese/` 新增目录，仅实现 `LearningStrategy`（日语大纲、假名/词块 Prompt、语速与评分 Schema）并调用 `createLearningBotPlugin(strategy, botConfig)`。
   - 在 `src/main.ts` 注册表增加 1 行，`.env` 增加对应飞书 AppID/Secret。
   - **完全无需改动 `platform/` 与 `capabilities/learning/` 任何一行代码**，数据通过 `bot_id = 'japanese'` 天然隔离。
2. **新增非学习类 Bot（如记账 Bot `bots/expense` / 每日科技早报 `bots/news`）**：
   - 在 `src/bots/expense/` 新增目录，直接实现 `FeishuBotPlugin` 接口（`onMessage` / `onCardAction` / 可选 `schedules`）。
   - 如需持久化，在 `src/bots/expense/schema.ts` 定义带业务前缀的独立表（如 `expense_records`），共用 `platform/db.ts` 的 SQLite 实例。
   - **完全不引入 `capabilities/learning/`**，彼此零耦合、零表结构污染。
