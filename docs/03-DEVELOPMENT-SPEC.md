# 开发细节与接口契约文档

> **文档版本**：v1.0  
> **定位**：工程实现权威蓝图。所有模块路径、TypeScript 接口、数据库表结构、LLM Schema、飞书 Card 2.0 报文、音频转码命令与边界规则均以本文档为准。

---

## 1. 仓库目录结构与文件职责

```text
lark-bot/
├── docs/                                # 项目设计文档（PRD / 架构 / 开发规范 / 运维）
├── drizzle/                             # Drizzle Kit 生成的 SQL 迁移文件
├── data/                                # 运行时 SQLite 数据目录（.gitignore 忽略）
│   └── lark-bot.db                      # SQLite WAL 单文件数据库
├── src/
│   ├── main.ts                          # 装配 Platform、注册启用的 Bot 插件、挂载 SIGINT/SIGTERM 优雅启停
│   ├── config.ts                        # 入口 Zod 环境变量强校验（唯一校验入口）
│   ├── platform/                        # 【Layer 1】通用飞书多 Bot 底座（严禁含学习业务逻辑）
│   │   ├── plugin.ts                    # FeishuBotPlugin / PlatformContext / InboundMessage / CardAction 契约
│   │   ├── runtime.ts                   # 多插件生命周期管理、in-flight 异步任务追踪、优雅关闭
│   │   ├── db.ts                        # better-sqlite3 WAL 初始化、Drizzle 实例、processed_events 表
│   │   ├── logger.ts                    # pino 轻量运行日志（非审计）
│   │   ├── scheduler.ts                 # croner 轻量调度封装（Asia/Shanghai + 任务防重入锁）
│   │   ├── feishu/
│   │   │   ├── client.ts                # 单 Bot 的 Lark Client + WSClient 封装与事件分发
│   │   │   ├── media.ts                 # 下载用户语音(OPUS) + 上传音频换取 file_key
│   │   │   └── cards.ts                 # Card JSON 2.0 发送、patch 更新、3s 快返辅助函数
│   │   └── ai/
│   │       ├── types.ts                 # AiClient / TtsProvider / VoiceConfig 接口定义
│   │       ├── llm.ts                   # OpenAI SDK：DeepSeek 结构化文本 + 百炼 Qwen-Omni 原生听音
│   │       ├── tts.ts                   # 商业 TTS（火山豆包 TTS 默认 / 阿里云百炼 CosyVoice 备选）
│   │       └── audio.ts                 # FFmpeg 双向转码（toFeishuOpus / toModelWav）与临时文件回收
│   ├── capabilities/                    # 【Layer 2】可复用领域能力包
│   │   └── learning/
│   │       ├── schema.ts                # 4 张 learning_* Drizzle 表定义
│   │       ├── repository.ts            # 原子仓储（所有读写强绑定 botId 隔离）
│   │       ├── fsrs.ts                  # ts-fsrs 纯函数封装
│   │       ├── strategy.ts              # LearningStrategy 领域策略契约
│   │       ├── cards.ts                 # 学习场景 Card JSON 2.0 模板（音频/盲听折叠/提醒/反馈/升级/统计）
│   │       ├── commands.ts              # 斜杠命令解析（/start /topic /now /skip /submit /ask /stats /level）
│   │       └── engine.ts                # 学习闭环编排引擎（4 个核心用例 + 状态机 + 统一防漏听）
│   └── bots/                            # 【Layer 3】独立即插即拔 Bot 插件
│       ├── history/
│       │   ├── prompts.ts               # 历史大纲、口语因果故事、三问、批改与自由追问 Prompt
│       │   ├── schemas.ts               # 历史输出 Zod Schema
│       │   ├── strategy.ts              # HistoryStrategy 实现
│       │   └── index.ts                 # 导出 historyBotPlugin
│       └── english/
│           ├── levels.ts                # L1~L4 能力配置表 + 近 7 次滑动窗口升降级纯函数
│           ├── prompts.ts               # 英语大纲、分级短文/词块、原生音频纠音与追问 Prompt
│           ├── schemas.ts               # 英语输出 Zod Schema（3 维打分 + 发音/语法对比）
│           ├── strategy.ts              # EnglishStrategy 实现
│           └── index.ts                 # 导出 englishBotPlugin
├── tests/
│   ├── learning/
│   │   ├── fsrs.test.ts                 # FSRS 调度纯函数单测
│   │   ├── english-levels.test.ts       # L1~L4 升降级与自动降压规则单测
│   │   └── engine-fsm.test.ts           # 防漏听游标、多条语音聚合、跳过状态机测试（内存 SQLite）
│   └── fixtures/                        # Prompt 真实样本回归测试夹具
├── drizzle.config.ts
├── tsconfig.json
├── package.json
└── .env.example
```

---

## 2. 核心 TypeScript 接口契约

### 2.1 Layer 1：`src/platform/plugin.ts`（底座核心解耦边界）

```ts
import type { Logger } from 'pino';
import type { AppDb } from './db.js';
import type { AiClient } from './ai/types.js';

export type InboundMessage =
  | {
      readonly kind: 'text';
      readonly eventId: string;
      readonly messageId: string;
      readonly chatId: string;
      readonly openId: string;
      readonly text: string;
      readonly receivedAt: Date;
    }
  | {
      readonly kind: 'audio';
      readonly eventId: string;
      readonly messageId: string;
      readonly chatId: string;
      readonly openId: string;
      readonly fileKey: string;
      readonly durationMs: number;
      readonly receivedAt: Date;
    };

export interface CardAction {
  readonly eventId: string;
  readonly messageId: string;
  readonly chatId: string;
  readonly openId: string;
  readonly actionType: string;
  readonly payload: Record<string, string>;
}

export interface CardActionResponse {
  readonly toast?: {
    readonly type: 'info' | 'success' | 'warning' | 'error';
    readonly content: string;
  };
  /** 如需同步即时更新卡片可返回完整 Card JSON 2.0 对象 */
  readonly card?: Record<string, unknown>;
}

export interface CronTaskSpec {
  readonly name: string;
  readonly cron: string; // 例如 "55 7 * * *"
  readonly timezone?: string; // 默认 "Asia/Shanghai"
  readonly run: (ctx: PlatformContext) => Promise<void>;
}

export interface FeishuMessenger {
  sendText(chatId: string, text: string): Promise<string>; // 返回 message_id
  sendCard(chatId: string, card: Record<string, unknown>): Promise<string>;
  patchCard(messageId: string, card: Record<string, unknown>): Promise<void>;
  uploadOpus(opusPath: string, fileName: string, durationMs: number): Promise<string>; // 返回 file_key
  downloadMessageAudio(messageId: string, fileKey: string): Promise<string>; // 返回临时 OPUS 路径
}

export interface PlatformContext {
  readonly botId: string;
  readonly db: AppDb;
  readonly ai: AiClient;
  readonly feishu: FeishuMessenger;
  readonly logger: Logger;
  /** 注册受优雅关闭追踪的后台异步任务（用于 3s 卡片快返后的耗时批改） */
  runInBackground(taskName: string, fn: () => Promise<void>): void;
}

export interface FeishuBotPlugin {
  readonly id: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly schedules?: readonly CronTaskSpec[];
  onMessage(ctx: PlatformContext, msg: InboundMessage): Promise<void>;
  onCardAction?(ctx: PlatformContext, action: CardAction): Promise<CardActionResponse>;
}
```

### 2.2 Layer 1：`src/platform/ai/types.ts`

```ts
import type { z } from 'zod';

export interface PromptSpec {
  readonly system: string;
  readonly user: string;
  readonly temperature?: number;
}

export interface VoiceConfig {
  readonly voiceType: string; // 火山豆包 voice_type 或百炼 CosyVoice 音色名
  readonly speedRatio: number; // 0.80 ~ 1.20，例如英语 L1=0.85, L2=0.95, L3/L4=1.0
}

export interface TtsProvider {
  synthesize(text: string, voice: VoiceConfig, outputDir: string): Promise<string>; // 返回原始音频文件路径 (mp3/wav)
}

export interface AiClient {
  /** 纯文本结构化输出（默认路由至 DeepSeek） */
  generateStructured<T extends z.ZodTypeAny>(
    prompt: PromptSpec,
    schema: T,
  ): Promise<z.infer<T>>;

  /** 纯文本自由问答（用于 /ask 临时追问） */
  generateText(prompt: PromptSpec): Promise<string>;

  /** 原生多模态音频理解 + 结构化输出（路由至阿里云百炼 Qwen-Omni，强制 stream=true） */
  evaluateAudio<T extends z.ZodTypeAny>(
    prompt: PromptSpec,
    wavPaths: readonly string[],
    schema: T,
  ): Promise<z.infer<T>>;

  /** 文本合成语音并直接转码为飞书可用 OPUS + 毫秒时长（内部清理中间 mp3） */
  synthesizeFeishuOpus(
    text: string,
    voice: VoiceConfig,
  ): Promise<{ opusPath: string; durationMs: number }>;

  /** 将飞书下载的 OPUS 转为 Qwen-Omni 所需的 16kHz 单声道 WAV */
  convertOpusToWav(opusPath: string): Promise<string>;
}
```

### 2.3 Layer 2：`src/capabilities/learning/strategy.ts`

```ts
import type { z } from 'zod';
import type { PromptSpec, VoiceConfig } from '../../platform/ai/types.js';
import type { LearningEpisode, LearningFsrsCard, LearningTrack } from './schema.js';

export interface GeneratedOutlineItem {
  readonly orderIndex: number;
  readonly title: string;
  readonly focusSummary: string;
}

export interface GeneratedEpisodePayload {
  readonly title: string;
  readonly scriptText: string;            // 用于 TTS 朗读的口语化稿件
  readonly displayTranscript: string;     // 用于展示/展开的精读原文（含翻译或核心词块）
  readonly summary: string;               // 100~150 字摘要，供后续剧集承接上下文
  readonly questions: readonly [string, string, string]; // 固定三问
  readonly newKnowledgeItems: readonly {  // 本集新增入库 FSRS 的知识点/词块
    readonly key: string;                 // 唯一键（如事件名或词块）
    readonly prompt: string;              // 卡片正面（知识点/词块）
    readonly reference: string;           // 卡片背面（因果要点或例句释义）
  }[];
}

export interface ReviewGradeResult {
  readonly rating: 1 | 2 | 3 | 4;         // 映射 ts-fsrs Rating: Again/Hard/Good/Easy
  readonly overallScore: number;          // 1.0 ~ 4.0（用于统计与英语滑动窗口）
  readonly dimensions?: {                 // 英语专属 3 维度分
    readonly comprehension: 1 | 2 | 3 | 4;
    readonly grammar: 1 | 2 | 3 | 4;
    readonly pronunciation: 1 | 2 | 3 | 4;
  };
  readonly highlights: readonly string[];
  readonly gapsAndCorrections: readonly string[];
  readonly needsRemediation: boolean;
  readonly remediationNote: string | null;
  readonly reviewedCardRatings: readonly {
    readonly cardId: number;
    readonly rating: 1 | 2 | 3 | 4;
  }[];
  readonly extraCardsToCreate?: readonly { // 英语高频病句自动写入 FSRS
    readonly key: string;
    readonly prompt: string;
    readonly reference: string;
  }[];
}

export interface LevelProgressDecision {
  readonly suggestLevelUp: boolean;
  readonly targetLevel?: string;
  readonly enableEaseMode: boolean;
}

export interface LearningStrategy {
  readonly botId: 'history' | 'english' | string;
  readonly displayName: string;
  readonly defaultTopic: string;
  readonly defaultLevel: string | null;   // 历史为 null，英语为 "L1"
  readonly hideTranscriptByDefault: boolean; // 历史 false，英语 true（先盲听后展开）

  getVoiceConfig(track: LearningTrack): VoiceConfig;

  buildOutlinePrompt(topic: string, level: string | null): PromptSpec;
  outlineSchema: z.ZodType<readonly GeneratedOutlineItem[]>;

  buildEpisodePrompt(input: {
    track: LearningTrack;
    episode: LearningEpisode;
    recentSummaries: readonly string[];   // 前 2 集摘要
    dueCards: readonly LearningFsrsCard[];
    previousRemediationNote: string | null;
  }): PromptSpec;
  episodeSchema: z.ZodType<GeneratedEpisodePayload>;

  buildReviewPrompt(input: {
    track: LearningTrack;
    episode: LearningEpisode;
    dueCardsUsed: readonly LearningFsrsCard[];
    textAnswers: readonly string[];
    audioCount: number;
  }): PromptSpec;
  reviewSchema: z.ZodType<ReviewGradeResult>;

  buildAskPrompt(input: {
    track: LearningTrack;
    currentEpisode: LearningEpisode | null;
    question: string;
  }): PromptSpec;

  /** 可选：仅需要自适应难度进阶的策略实现（如英语 L1~L4） */
  evaluateLevelProgress?(input: {
    currentLevel: string;
    recentScores: readonly number[];      // 最近 7 次有效复盘 overallScore
    lapseRate14d: number;                 // 近 14 天 FSRS 遗忘率 (0~1)
  }): LevelProgressDecision;
}
```

---

## 3. 数据库设计（SQLite WAL + Drizzle ORM，共 5 张表）

### 3.1 SQLite 连接初始化 PRAGMA（`src/platform/db.ts`）

打开 `data/lark-bot.db` 时**必须**立即执行以下 PRAGMA，兼顾高性能与数据一致性：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
```

### 3.2 表结构全览（严格零审计表、无 1:1 拆表冗余）

#### 表 1：`processed_events`（Layer 1 公共幂等表）
防止飞书 WebSocket 断线重连导致重复接收同一消息或卡片点击事件。

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `event_id` | `TEXT` | `PRIMARY KEY` | 飞书事件 `event_id`（或 `botId:message_id`） |
| `bot_id` | `TEXT` | `NOT NULL` | 所属 Bot ID |
| `processed_at` | `INTEGER` | `NOT NULL` | Unix 毫秒时间戳 |

*索引*：`idx_processed_events_at (processed_at)`（可在启动时顺带清理超过 7 天的旧幂等键，保持轻量）。

#### 表 2：`learning_tracks`（学习专题与用户绑定轨道）

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | 轨道 ID |
| `bot_id` | `TEXT` | `NOT NULL` | `history` / `english` 等（强制域隔离） |
| `chat_id` | `TEXT` | `NOT NULL` | 飞书单聊 `chat_id`（首次消息自动绑定） |
| `open_id` | `TEXT` | `NOT NULL` | 飞书用户 `open_id` |
| `topic` | `TEXT` | `NOT NULL` | 当前主题，如 `安史之乱` / `日常生活恢复` |
| `level` | `TEXT` | `NULL` | 英语档位 `L1` / `L2` / `L3` / `L4`，历史为 `NULL` |
| `ease_mode` | `INTEGER` | `NOT NULL DEFAULT 0` | 英语自动降压标志（`0` 正常 / `1` 降压） |
| `status` | `TEXT` | `NOT NULL DEFAULT 'active'` | `active` / `archived` |
| `created_at` | `INTEGER` | `NOT NULL` | 创建时间戳（ms） |
| `updated_at` | `INTEGER` | `NOT NULL` | 更新时间戳（ms） |

*约束与索引*：同一 `bot_id` 下最多仅允许 1 条 `status = 'active'` 轨道（部分唯一索引 `UNIQUE(bot_id) WHERE status = 'active'`）。

#### 表 3：`learning_episodes`（合并大纲节点与每日剧集，贯通全状态机）

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | 剧集 ID |
| `track_id` | `INTEGER` | `NOT NULL REFERENCES learning_tracks(id)` | 所属轨道 |
| `bot_id` | `TEXT` | `NOT NULL` | 冗余 `bot_id` 便于隔离索引 |
| `order_index` | `INTEGER` | `NOT NULL` | 大纲序号（1, 2, 3...） |
| `title` | `TEXT` | `NOT NULL` | 剧集标题 |
| `focus_summary` | `TEXT` | `NOT NULL` | 大纲阶段的本集核心焦点说明 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'planned'` | `planned` \| `ready` \| `pushed` \| `collecting` \| `completed` \| `skipped` |
| `script_text` | `TEXT` | `NULL` | TTS 朗读稿件（`ready` 时写入） |
| `display_transcript` | `TEXT` | `NULL` | 展示/折叠区精读原文与词块 |
| `summary` | `TEXT` | `NULL` | 供后续剧集承接的摘要 |
| `questions_json` | `TEXT` | `NULL` | JSON 字符串：`[q1, q2, q3]` |
| `due_card_ids_json` | `TEXT` | `NULL` | JSON 字符串：本集 Q3/Step3 抽查的 `fsrs_card.id[]` |
| `audio_file_key` | `TEXT` | `NULL` | 飞书上传后返回的 `file_key` |
| `audio_duration_ms` | `INTEGER` | `NULL` | 精确毫秒时长 |
| `card_message_id` | `TEXT` | `NULL` | 飞书推送的剧集卡片 `message_id`（用于展开原文 `patchCard`） |
| `transcript_revealed` | `INTEGER` | `NOT NULL DEFAULT 0` | 英语卡片原文是否已展开（`0` / `1`） |
| `review_rating` | `INTEGER` | `NULL` | 本次综合 FSRS 评级 `1..4` |
| `review_score` | `REAL` | `NULL` | 本次综合分 `1.0..4.0`（用于英语近 7 次滑窗） |
| `feedback_json` | `TEXT` | `NULL` | 完整批改结果 JSON（`ReviewGradeResult`） |
| `needs_remediation` | `INTEGER` | `NOT NULL DEFAULT 0` | 是否触发次日开篇补讲 |
| `remediation_note` | `TEXT` | `NULL` | 次日需补讲的具体遗漏点 |
| `pushed_at` | `INTEGER` | `NULL` | 推送时间戳（ms） |
| `completed_at` | `INTEGER` | `NULL` | 复盘完成时间戳（ms） |

*约束与索引*：
- `UNIQUE(track_id, order_index)`
- `idx_episodes_bot_status (bot_id, status)`
- `idx_episodes_track_completed (track_id, completed_at)`

#### 表 4：`learning_submissions`（多条 60s 语音/文字分段作答记录）

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | 作答条 ID |
| `episode_id` | `INTEGER` | `NOT NULL REFERENCES learning_episodes(id)` | 所属剧集 |
| `bot_id` | `TEXT` | `NOT NULL` | 所属 Bot ID |
| `kind` | `TEXT` | `NOT NULL` | `text` \| `audio` |
| `content_text` | `TEXT` | `NULL` | 文字作答内容 |
| `audio_file_key` | `TEXT` | `NULL` | 飞书语音消息的 `file_key` |
| `source_message_id` | `TEXT` | `NOT NULL` | 飞书原始 `message_id`（提交批改时按需实时下载转 WAV，不在磁盘长留音频） |
| `duration_ms` | `INTEGER` | `NULL` | 语音时长 |
| `created_at` | `INTEGER` | `NOT NULL` | 接收时间戳（ms） |

> **关键设计**：收到用户语音时仅记录 `source_message_id` 与 `audio_file_key` 入库，**不长期囤积本地音频**；点击【提交批改】时才批量从飞书下载 OPUS → FFmpeg 转 WAV → 送 `Qwen-Omni` → `finally` 块立即删除全部临时文件，彻底消除磁盘残留和进程重启丢失临时文件的问题。

#### 表 5：`learning_fsrs_cards`（间隔重复记忆账本）

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | 卡片 ID |
| `bot_id` | `TEXT` | `NOT NULL` | `history` / `english` 严格隔离 |
| `track_id` | `INTEGER` | `NOT NULL REFERENCES learning_tracks(id)` | 来源轨道 |
| `episode_id` | `INTEGER` | `NULL REFERENCES learning_episodes(id)` | 来源剧集 |
| `card_key` | `TEXT` | `NOT NULL` | 唯一知识键（历史事件名 / 英语词块或病句键） |
| `prompt` | `TEXT` | `NOT NULL` | 复习提问面 |
| `reference` | `TEXT` | `NOT NULL` | 因果要点 / 地道例句与释义 |
| `due_at` | `INTEGER` | `NOT NULL` | 下次到期复习时间戳（ms） |
| `stability` | `REAL` | `NOT NULL DEFAULT 0` | FSRS `stability` |
| `difficulty` | `REAL` | `NOT NULL DEFAULT 0` | FSRS `difficulty` |
| `elapsed_days` | `INTEGER` | `NOT NULL DEFAULT 0` | FSRS `elapsed_days` |
| `scheduled_days` | `INTEGER` | `NOT NULL DEFAULT 0` | FSRS `scheduled_days` |
| `reps` | `INTEGER` | `NOT NULL DEFAULT 0` | 复习次数 |
| `lapses` | `INTEGER` | `NOT NULL DEFAULT 0` | 遗忘次数（`Again` 次数） |
| `state` | `INTEGER` | `NOT NULL DEFAULT 0` | FSRS `State` 枚举（`0=New, 1=Learning, 2=Review, 3=Relearning`） |
| `last_review_at` | `INTEGER` | `NULL` | 上次复习时间戳（ms），用于计算英语近 14 天遗忘率 |
| `last_rating` | `INTEGER` | `NULL` | 上次评分 `1..4` |

*约束与索引*：
- `UNIQUE(bot_id, card_key)`（同一 Bot 下知识点不重复建卡）
- `idx_fsrs_bot_due (bot_id, due_at)`（07:55 拉取到期复习卡的核心索引）

---

## 4. 外部协议与硬约束实操手册（核心防踩坑细节）

### 4.1 飞书 Card JSON 2.0 音频卡片与折叠面板规范

1. **硬性前置条件**：
   - 客户端版本 **≥ V7.49**。
   - 卡片内含 `audio` 组件时，根节点 `config` **必须**设置 `"enable_forward": false`，否则飞书 API 直接报 **`300220` (`audio elem don't support forward`)**。
   - 音频上传接口 `/im/v1/files` 必须由**同一个 Bot（相同 AppID）**上传，指定 `file_type: 'opus'` 且携带精确毫秒级 `duration`，否则报 **`300240` (`file_key is invalid`)** 或进度条异常。

2. **每日学习 Card JSON 2.0 标准结构示例（以英语盲听折叠为例）**：

```json
{
  "schema": "2.0",
  "config": {
    "update_multi": true,
    "enable_forward": false
  },
  "header": {
    "template": "blue",
    "title": {
      "tag": "plain_text",
      "content": "🎧 英语陪练 · 第 3 集 [L1 基础恢复]"
    }
  },
  "body": {
    "elements": [
      {
        "tag": "audio",
        "file_key": "file_v3_xxx",
        "show_time": true
      },
      {
        "tag": "markdown",
        "content": "**📝 今日 3 分钟复盘（支持发送多条语音或文字）**\n1. **听音复述**：用英文简单复述刚刚听到的场景。\n2. **词块造句**：选 2 个今日词块结合生活造句。\n3. **旧词抽查**：用之前学过的 `pick up` 造一句。"
      },
      {
        "tag": "collapsible_panel",
        "expanded": false,
        "header": {
          "title": {
            "tag": "plain_text",
            "content": "📖 听完后点击展开原文、翻译与核心词块"
          }
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "<display_transcript_markdown>"
          }
        ]
      },
      {
        "tag": "button",
        "text": {
          "tag": "plain_text",
          "content": "✅ 提交批改"
        },
        "type": "primary",
        "value": {
          "action": "submit_review",
          "episodeId": "42"
        }
      }
    ]
  }
}
```

> **提示**：使用 Card JSON 2.0 原生 `collapsible_panel`（`expanded: false`）即可在客户端本地完成盲听折叠与展开，**甚至省去一次按钮回调请求**；同时对于防漏听卡片的【跳过上一集】、复盘的【提交批改】、英语的【确认升级至 L2】，统一走 `card.action.trigger` 并在 **≤ 3 秒内**返回 `{ toast: { type: 'info', content: '...' } }`，真实耗时任务通过 `ctx.runInBackground(...)` 异步执行。

### 4.2 FFmpeg 双向音频转码精确参数（`src/platform/ai/audio.ts`）

使用 Node 内置 `node:child_process` 的 `execFile`（**禁止 `exec` 拼接 shell 字符串，避免注入与转义坑**）：

1. **TTS 音频 → 飞书 OPUS（16kHz 单声道）+ 时长提取**：
   ```bash
   # 转码为 Ogg/OPUS，16kHz，单声道，VoIP 语音频带优化
   ffmpeg -y -i <input.mp3> -c:a libopus -ar 16000 -ac 1 -b:a 24k -application voip <output.opus>

   # 使用 ffprobe 提取精确时长（秒 -> Math.round(sec * 1000) 得毫秒）
   ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 <output.opus>
   ```
2. **飞书用户语音 OPUS → 阿里云百炼 Qwen-Omni WAV（16kHz 单声道 PCM）**：
   ```bash
   ffmpeg -y -i <input.opus> -acodec pcm_s16le -ar 16000 -ac 1 <output.wav>
   ```
3. **临时文件零堆积铁律**：
   - 所有临时音频统一写入 `os.tmpdir()/lark-bot/` 下以随机 UUID 命名的文件。
   - 所有使用临时音频的流程必须包裹在 `try { ... } finally { await unlinkIfExists(...) }` 中，无论成功还是异常一律清理。

### 4.3 阿里云百炼 `Qwen-Omni` 原生听音调用硬约束（`src/platform/ai/llm.ts`）

基于阿里云百炼 OpenAI 兼容协议（`compatible-mode/v1`）的**两条平台硬限制**，必须在实现中严格遵守：
1. **强制流式（`stream: true`）**：`Qwen-Omni` 系列模型不支持非流式 HTTP 请求（传 `stream: false` 会直接报错）。客户端必须设置 `stream: true` 与 `modalities: ['text']`，然后循环累加 `chunk.choices[0]?.delta?.content`，拼成完整 JSON 字符串后交由 `Zod` 校验解析。
2. **音频 Base64 必须带 Data URI 前缀**：`input_audio.data` 必须写成 `data:audio/wav;base64,${wavBase64}`，`input_audio.format` 固定为 `'wav'`。

```ts
// 当用户发送了多条 60s 语音时，按时间顺序全部附带在同一个 user message content 数组中
const contentParts: Array<Record<string, unknown>> = [
  { type: 'text', text: prompt.user },
  ...wavDataUris.map((uri) => ({
    type: 'input_audio',
    input_audio: { data: uri, format: 'wav' },
  })),
];

const stream = await dashscopeClient.chat.completions.create({
  model: config.DASHSCOPE_OMNI_MODEL, // 如 qwen3.5-omni-flash / qwen3.8-omni-flash
  messages: [
    { role: 'system', content: prompt.system },
    { role: 'user', content: contentParts as never },
  ],
  modalities: ['text'],
  stream: true,
});

let rawText = '';
for await (const chunk of stream) {
  rawText += chunk.choices[0]?.delta?.content ?? '';
}
```

> **JSON 提取边界**：由于部分多模态模型可能在 `stream: true` 模式下用 Markdown 代码块包裹 JSON，在 `platform/ai/llm.ts` 这一**唯一外部模型边界**做一次统一剥离 ` ```json ... ``` ` 后执行 `schema.parse(JSON.parse(cleaned))`；若校验失败允许最多重试 1 次（附带 Zod 校验错误摘要），仍失败则直接抛出错误并记录错误日志，**禁止静默返回假数据兜底**。

### 4.4 商业 TTS 接入规范（`src/platform/ai/tts.ts`）

系统支持通过 `.env` 的 `TTS_PROVIDER=volcengine | dashscope` 二选一激活（**推荐默认 `volcengine` 火山引擎豆包 TTS**，中文说书与英文自然度优异）：

1. **火山引擎豆包 TTS（默认推荐）**：
   - Endpoint：`POST https://openspeech.bytedance.com/api/v1/tts`（若账号开通的是 V3 大模型语音接口，可在同一适配器内按配置项切换 Endpoint）。
   - Header 特别注意：**`Authorization: Bearer; ${VOLC_TTS_ACCESS_TOKEN}`**（注意 `Bearer` 后是**分号加空格**，不是普通空格！）。
   - 核心 Body 参数：`app.appid`、`app.token`、`app.cluster`（默认 `volcano_tts`）、`audio.voice_type`、`audio.encoding: 'mp3'`、`audio.speed_ratio`（英语 L1=`0.85` / L2=`0.95` / L3–L4=`1.0`）、`request.reqid`（UUID）、`request.text`、`request.operation: 'query'`。
   - 成功判断：`res.code === 3000`，将 `res.data` Base64 解码写入临时 `.mp3` 后交给 `toFeishuOpus`。
2. **阿里云百炼 CosyVoice（免多账号备选）**：
   - 当用户希望全套仅维护 DeepSeek + 阿里云百炼两个账号时，配置 `TTS_PROVIDER=dashscope`，复用 `DASHSCOPE_API_KEY` 调用百炼语音合成接口返回音频流并交给 `toFeishuOpus`。

---

## 5. 核心领域算法实现规范（纯函数、零 I/O）

### 5.1 FSRS 记忆调度封装（`src/capabilities/learning/fsrs.ts`）

直接复用 `ts-fsrs` 官方库，不做手工公式改造：

```ts
import { createEmptyCard, fsrs, generatorParameters, Rating, type Card, type Grade } from 'ts-fsrs';

const scheduler = fsrs(generatorParameters({ enable_fuzz: true }));

const RATING_MAP: Record<1 | 2 | 3 | 4, Grade> = {
  1: Rating.Again,
  2: Rating.Hard,
  3: Rating.Good,
  4: Rating.Easy,
};

export function createInitialCard(now: Date): Card {
  return createEmptyCard(now);
}

export function reviewFsrsCard(card: Card, rating: 1 | 2 | 3 | 4, now: Date): Card {
  const result = scheduler.repeat(card, now);
  return result[RATING_MAP[rating]].card;
}
```

### 5.2 英语 L1–L4 配置与升降级判定（`src/bots/english/levels.ts`）

```ts
export type EnglishLevel = 'L1' | 'L2' | 'L3' | 'L4';

export interface EnglishLevelSpec {
  readonly level: EnglishLevel;
  readonly label: string;
  readonly cefr: string;
  readonly minWords: number;
  readonly maxWords: number;
  readonly speedRatio: number;
  readonly chunkCount: number;
  readonly nextLevel: EnglishLevel | null;
}

export const ENGLISH_LEVELS: Record<EnglishLevel, EnglishLevelSpec> = {
  L1: { level: 'L1', label: '基础恢复', cefr: 'A1-A2', minWords: 120, maxWords: 160, speedRatio: 0.85, chunkCount: 3, nextLevel: 'L2' },
  L2: { level: 'L2', label: '日常表达', cefr: 'A2-B1', minWords: 180, maxWords: 240, speedRatio: 0.95, chunkCount: 4, nextLevel: 'L3' },
  L3: { level: 'L3', label: '流畅交流', cefr: 'B1-B2', minWords: 250, maxWords: 320, speedRatio: 1.0,  chunkCount: 4, nextLevel: 'L4' },
  L4: { level: 'L4', label: '地道进阶', cefr: 'B2-C1', minWords: 350, maxWords: 420, speedRatio: 1.0,  chunkCount: 5, nextLevel: null },
};

export function evaluateEnglishLevelProgress(input: {
  currentLevel: EnglishLevel;
  recentScores: readonly number[]; // 按时间倒序排列（最新在前），最多 7 条
  lapseRate14d: number;            // 0 ~ 1
}) {
  const spec = ENGLISH_LEVELS[input.currentLevel];

  // 自动降压：连续 3 次 <= 2.0 触发；最新一次 >= 3.0 即解除
  const lastThree = input.recentScores.slice(0, 3);
  const enableEaseMode = lastThree.length === 3 && lastThree.every((s) => s <= 2.0);

  // 升档触发：至少 7 次有效复盘、均分 >= 3.3、近 14 天遗忘率 < 15%
  const lastSeven = input.recentScores.slice(0, 7);
  const avg7 = lastSeven.length === 7
    ? lastSeven.reduce((acc, v) => acc + v, 0) / 7
    : 0;
  const suggestLevelUp = Boolean(
    spec.nextLevel && lastSeven.length === 7 && avg7 >= 3.3 && input.lapseRate14d < 0.15,
  );

  return {
    suggestLevelUp,
    targetLevel: suggestLevelUp ? (spec.nextLevel ?? undefined) : undefined,
    enableEaseMode,
  };
}
```

---

## 6. 工程红线、生命周期与日志规范

### 6.1 优雅启停（Graceful Shutdown，`src/platform/runtime.ts`）
进程监听 `SIGINT` 与 `SIGTERM`，严格按以下顺序释放资源（总超时上限 15 秒）：
1. 立即停止所有 `croner` 定时任务，不再触发新的预生成或推送。
2. 等待 `inFlightTasks` Set 中正在执行的批改/生成异步任务落库完成。
3. 关闭所有飞书 `WSClient` 长连接。
4. 执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并关闭 `better-sqlite3` 连接。
5. 正常退出进程（exit code `0`）。

### 6.2 编码红线（严格执行）
- **校验仅放入口边界**：仅在 3 处做运行时校验——`config.ts` 启动读 `.env`、`platform/feishu/` 接收飞书事件、`platform/ai/llm.ts` 解析 LLM JSON。内部方法直接使用强类型签名，禁止层层重复 `if (!x) return` 判空。
- **严禁静默吞错与兜底造假**：LLM/TTS/飞书失败时直接向上抛出、记录清晰 `ERROR` 日志并向用户返回明确失败提示，严禁吞错返回假内容。
- **零审计代码**：不写 `audit_logs`、不写操作人轨迹表、不引入 OpenTelemetry。`pino` 日志仅记录简洁运行态信息（如 `botId`、`episodeId`、`stage`、`durationMs`、`err`）。

---

## 7. 测试与验收策略

不做为凑覆盖率的穷举防御单测，聚焦 3 类高价值测试：
1. **领域纯函数单元测试**（使用 Node 内置 `node:test` 或 `vitest`，毫秒级离线执行）：
   - `fsrs.test.ts`：验证 1/2/3/4 评分推进 `due_at`、`lapses` 与 `state` 正确。
   - `english-levels.test.ts`：验证 L1→L2 升档边界（7 次均值 3.3、遗忘率 < 15%）、连续 3 次 ≤ 2.0 开启降压、恢复 ≥ 3.0 解除降压。
   - `engine-fsm.test.ts`：基于内存 SQLite（`:memory:`）+ Stub AI/Feishu，验证防漏听跳过生成、`/skip` 推进状态、多条语音聚合提交与幂等去重。
2. **Prompt 真实样本回归夹具**：
   - 手动触发命令跑真实 DeepSeek 与 Qwen-Omni，校验真实返回 100% 通过 `Zod` Schema，防止修改 Prompt 后破坏结构化输出。
3. **飞书真机端到端验收**：
   - 使用飞书客户端 ≥ V7.49 完整走通 `/start` → `/topic` → `/now`（播放 OPUS + 盲听展开）→ 连续发 2 条语音 + 点【提交批改】→ 查收评分卡与 SQLite FSRS 落库 → 模拟次日未复盘收到提醒卡。
