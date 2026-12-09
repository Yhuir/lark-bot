# 开发细节与接口契约文档

> **文档版本**：v1.1  
> **定位**：工程实现权威蓝图。所有模块路径、TypeScript 接口、数据库表结构、飞书 SDK 调用与 Card 2.0 报文、火山豆包分段 TTS、DeepSeek / Qwen-Omni 协议边界与核心算法均以本文档为准。

---

## 1. 仓库目录结构、文件职责与包配置

```text
lark-bot/
├── AGENTS.md                            # AI 工程宪章与 5 条反防御/反冗余硬红线
├── PLAN.md                              # M1~M6 自治开发里程碑、文件白名单与门禁账本
├── docs/                                # 项目规范文档（01-PRD ~ 04-SETUP）
├── drizzle/                             # Drizzle Kit 生成的 SQL 迁移文件
├── data/                                # 运行时 SQLite 数据目录（.gitignore 忽略）
│   └── lark-bot.db                      # SQLite WAL 单文件数据库
├── scripts/
│   └── smoke.ts                         # 真机外部 API 连通性冒烟脚本（DeepSeek + 豆包分段TTS + Qwen-Omni）
├── src/
│   ├── main.ts                          # 装配 Platform、注册启用的 Bot 插件、挂载 SIGINT/SIGTERM 优雅启停
│   ├── config.ts                        # 入口 Zod v4 环境变量强校验（唯一配置校验入口）
│   ├── platform/                        # 【Layer 1】通用飞书多 Bot 底座（严禁含学习业务逻辑）
│   │   ├── plugin.ts                    # FeishuBotPlugin / PlatformContext / InboundMessage / CardAction 契约
│   │   ├── runtime.ts                   # 多插件生命周期管理、顶层异常隔离、in-flight 任务追踪、优雅关闭
│   │   ├── db.ts                        # better-sqlite3 WAL 初始化、Drizzle 实例、processed_events 表
│   │   ├── logger.ts                    # pino 轻量运行日志（非审计）
│   │   ├── scheduler.ts                 # croner 定时封装（Asia/Shanghai + 任务防重入锁）
│   │   ├── feishu/
│   │   │   ├── client.ts                # 单 Bot 的 Lark Client + WSClient + EventDispatcher 封装
│   │   │   ├── media.ts                 # client.im.messageResource.get 下载语音 + client.im.file.create 上传 OPUS
│   │   │   └── cards.ts                 # Card JSON 2.0 发送、patch 更新、3s 快返辅助函数
│   │   └── ai/
│   │       ├── types.ts                 # AiClient / PromptSpec / VoiceConfig 接口定义
│   │       ├── llm.ts                   # DeepSeek (json_object) + 阿里云百炼 Qwen-Omni (stream=true)
│   │       ├── tts.ts                   # 火山引擎豆包 TTS（V1 唯一实现：≤240 字按句切分合成）
│   │       └── audio.ts                 # FFmpeg 分段 concat 转 16kHz OPUS / OPUS 转 16kHz WAV / finally 清理
│   ├── capabilities/                    # 【Layer 2】可复用领域能力包
│   │   └── learning/
│   │       ├── schema.ts                # 4 张 learning_* Drizzle 表定义
│   │       ├── repository.ts            # 原子仓储（所有读写强绑定 botId 隔离）
│   │       ├── fsrs.ts                  # ts-fsrs 纯函数封装
│   │       ├── strategy.ts              # LearningStrategy 领域策略契约
│   │       ├── cards.ts                 # 学习场景 Card JSON 2.0 模板（音频/盲听折叠/提醒/反馈/升级/完结/统计）
│   │       ├── commands.ts              # 斜杠命令解析（/start /topic /now /skip /submit /ask /stats /level）
│   │       └── engine.ts                # 学习闭环编排引擎（核心用例 + 状态机 + 防漏听 + 完结与休眠补跑）
│   └── bots/                            # 【Layer 3】独立即插即拔 Bot 插件（物理隔离、互不引用）
│       ├── history/
│       │   ├── prompts.ts               # 历史大纲、口语因果故事、三问、批改与自由追问 Prompt
│       │   ├── schemas.ts               # 历史输出 Zod v4 Schema
│       │   ├── strategy.ts              # HistoryStrategy 实现
│       │   └── index.ts                 # 导出 historyBotPlugin
│       └── english/
│           ├── levels.ts                # L1~L4 能力配置表 + 近 7 次滑窗升档与 ease_mode 迟滞降压纯函数
│           ├── prompts.ts               # 英语大纲、分级短文/词块、原生音频纠音与追问 Prompt
│           ├── schemas.ts               # 英语输出 Zod v4 Schema（3 维打分 + 原句/地道改写对比）
│           ├── strategy.ts              # EnglishStrategy 实现
│           └── index.ts                 # 导出 englishBotPlugin
├── tests/
│   ├── platform/
│   │   ├── db-and-config.test.ts        # 配置边界校验、SQLite WAL、部分唯一索引与幂等表测试
│   │   ├── audio-and-ai.test.ts         # 真实 FFmpeg 分段拼接 OPUS/WAV 往返、TTS 按句分段、JSON 解析重试单测
│   │   └── runtime-and-feishu.test.ts   # 按钮回调边界校验、顶层异常隔离、优雅停机等待 inFlight 单测
│   ├── learning/
│   │   ├── fsrs.test.ts                 # FSRS 调度纯函数单测
│   │   └── engine-fsm.test.ts           # 防漏听游标、多条语音聚合、防双击锁、完结与补跑状态机测试（内存 SQLite）
│   └── bots/
│       ├── history.test.ts              # 历史策略 Prompt/Schema 与引擎集成测试
│       └── english.test.ts              # 英语 L1~L4 迟滞降压/升档规则与引擎集成测试
├── drizzle.config.ts
├── tsconfig.json
├── package.json
└── .env.example
```

### 1.1 `package.json` 关键配置硬约束
- 启用原生 ESM：`"type": "module"`。
- 明确使用 **Zod v4**（`"zod": "^4.0.0"`），直接使用内置 `z.toJSONSchema()`，**禁止额外安装 `zod-to-json-schema`**。
- 针对 `pnpm` v10 默认拦截原生 C++ 扩展编译，**必须**声明允许 `better-sqlite3` 构建：
  ```json
  "pnpm": {
    "onlyBuiltDependencies": ["better-sqlite3"]
  }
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
  /** 飞书卡片 button.value 透传的原始对象（由各插件在边界用 Zod 校验） */
  readonly value: unknown;
}

export interface CardActionResponse {
  readonly toast?: {
    readonly type: 'info' | 'success' | 'warning' | 'error';
    readonly content: string;
  };
  readonly card?: Record<string, unknown>;
}

export interface CronTaskSpec {
  readonly name: string;
  readonly cron: string;      // 例如 "55 7 * * *" 或 "*/15 * * * *"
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
  /**
   * 注册受优雅关闭追踪的后台异步任务（用于 3s 卡片快返后的耗时批改）。
   * 内部顶层统一捕获未处理异常：记录 ERROR 日志并可选向 failureChatId 发送明确失败提示。
   */
  runInBackground(taskName: string, fn: () => Promise<void>, failureChatId?: string): void;
}

export interface FeishuBotPlugin {
  readonly id: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly schedules?: readonly CronTaskSpec[];
  onReady?(ctx: PlatformContext): Promise<void>; // 启动后可用于触发一次幂等补跑检查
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
  readonly voiceType: string;  // 火山豆包 voice_type
  readonly speedRatio: number; // 0.80 ~ 1.20（如英语 L1=0.85, L2=0.95, L3/L4=1.0）
}

export interface TtsProvider {
  /** 将任意长度文本按句分段合成，直接拼接输出为飞书 16kHz 单声道 OPUS 临时文件与毫秒时长 */
  synthesizeToOpus(
    text: string,
    voice: VoiceConfig,
  ): Promise<{ opusPath: string; durationMs: number }>;
}

export interface AiClient {
  /** 纯文本结构化输出（路由至 DeepSeek，response_format: json_object + z.toJSONSchema 注入） */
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

  /** 火山豆包分段合成 + FFmpeg 无缝拼接为飞书 OPUS */
  synthesizeFeishuOpus(
    text: string,
    voice: VoiceConfig,
  ): Promise<{ opusPath: string; durationMs: number }>;

  /** 将飞书下载的 OPUS 转为 Qwen-Omni 所需的 16kHz 单声道 PCM WAV */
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
  readonly displayTranscript: string;     // 用于展示/折叠区的精读原文（含翻译或核心词块）
  readonly summary: string;               // 100~150 字摘要，供后续剧集承接上下文
  readonly questions: readonly [string, string, string]; // 固定三问
  readonly newKnowledgeItems: readonly {  // 本集新增入库 FSRS 的知识点/词块
    readonly key: string;
    readonly prompt: string;
    readonly reference: string;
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
  readonly gapsAndCorrections: readonly string[]; // 英语格式："原句 -> 更地道说法（原因）"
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
  readonly defaultLevel: string | null;       // 历史为 null，英语为 "L1"
  readonly hideTranscriptByDefault: boolean;  // 历史 false，英语 true（Card 2.0 collapsible_panel）

  getVoiceConfig(track: LearningTrack): VoiceConfig;

  buildOutlinePrompt(topic: string, level: string | null): PromptSpec;
  outlineSchema: z.ZodType<readonly GeneratedOutlineItem[]>;

  buildEpisodePrompt(input: {
    track: LearningTrack;
    episode: LearningEpisode;
    isLastEpisodeInTrack: boolean;
    recentSummaries: readonly string[];       // 前 2 集摘要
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
    currentEaseMode: boolean;                 // 必须传入当前降压态以实现迟滞退出
    recentScores: readonly number[];          // 最近最多 7 次有效复盘 overallScore（最新在前）
    lapseRate14d: number;                     // 近 14 天 FSRS 遗忘率 (0~1)
  }): LevelProgressDecision;
}
```

---

## 3. 数据库设计（SQLite WAL + Drizzle ORM，共 5 张表）

### 3.1 SQLite 连接初始化 PRAGMA（`src/platform/db.ts`）

打开 `DATABASE_PATH` 时**必须**立即执行以下 PRAGMA：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
```

### 3.2 表结构全览（零审计表、零死字段）

#### 表 1：`processed_events`（Layer 1 公共幂等表）
防止飞书 WebSocket 断线重连导致重复接收同一消息或卡片点击事件。

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `event_id` | `TEXT` | `PRIMARY KEY` | 飞书事件 `event_id`（或 `botId:message_id`） |
| `bot_id` | `TEXT` | `NOT NULL` | 所属 Bot ID |
| `processed_at` | `INTEGER` | `NOT NULL` | Unix 毫秒时间戳 |

*索引*：`idx_processed_events_at (processed_at)`（进程启动时顺带执行 `DELETE FROM processed_events WHERE processed_at < now - 7d`）。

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
| `last_daily_push_date` | `TEXT` | `NULL` | 最近一次完成每日自动推送的自然日（`YYYY-MM-DD`, `Asia/Shanghai`），用于休眠补跑与单日最多推一次幂等 |
| `created_at` | `INTEGER` | `NOT NULL` | 创建时间戳（ms） |
| `updated_at` | `INTEGER` | `NOT NULL` | 更新时间戳（ms） |

*约束与索引*：同一 `bot_id` 下最多仅允许 1 条 `status = 'active'` 轨道（部分唯一索引 `CREATE UNIQUE INDEX uq_tracks_active_bot ON learning_tracks(bot_id) WHERE status = 'active'`）。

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
| `display_transcript` | `TEXT` | `NULL` | 展示/客户端折叠区精读原文与词块 |
| `summary` | `TEXT` | `NULL` | 供后续剧集承接的摘要 |
| `questions_json` | `TEXT` | `NULL` | JSON 字符串：`[q1, q2, q3]` |
| `due_card_ids_json` | `TEXT` | `NULL` | JSON 字符串：本集 Q3/Step3 抽查的 `fsrs_card.id[]` |
| `audio_file_key` | `TEXT` | `NULL` | 飞书上传后返回的 `file_key` |
| `audio_duration_ms` | `INTEGER` | `NULL` | 精确毫秒时长 |
| `card_message_id` | `TEXT` | `NULL` | 飞书推送的剧集卡片 `message_id` |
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
| `source_message_id` | `TEXT` | `NOT NULL` | 飞书原始 `message_id`（提交批改时按需实时下载转 WAV，收到消息时不下载落盘） |
| `duration_ms` | `INTEGER` | `NULL` | 语音时长 |
| `created_at` | `INTEGER` | `NOT NULL` | 接收时间戳（ms） |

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
- `UNIQUE(bot_id, card_key)`
- `idx_fsrs_bot_due (bot_id, due_at)`

---

## 4. 外部协议与硬约束实操手册（防踩坑权威规范）

### 4.1 飞书官方 SDK 精确调用签名与卡片回调协议

1. **多 Bot 长连接与事件/卡片回调注册（`src/platform/feishu/client.ts`）**：
   每个 `FeishuBotPlugin` 独立实例化一对 `Lark.Client` 与 `Lark.WSClient`（单进程原生共存）：
   ```ts
   const client = new Lark.Client({ appId, appSecret, appType: Lark.AppType.SelfBuild, domain: Lark.Domain.Feishu });
   const wsClient = new Lark.WSClient({ appId, appSecret, loggerLevel: Lark.LoggerLevel.warn });

   const eventDispatcher = new Lark.EventDispatcher({}).register({
     'im.message.receive_v1': async (data) => { /* 幂等写入 processed_events 后解析 text/audio 分发至 plugin.onMessage */ },
     'card.action.trigger': async (data) => {
       // 必须在 ≤ 3 秒内返回 CardActionResponse！
       return plugin.onCardAction ? await plugin.onCardAction(ctx, normalizeCardAction(data)) : {};
     },
   });

   await wsClient.start({ eventDispatcher });
   ```

2. **音频上传与下载精确 SDK 签名（`src/platform/feishu/media.ts`）**：
   - **下载用户语音**：调用 `client.im.messageResource.get({ path: { message_id: messageId, file_key: fileKey }, params: { type: 'file' } })`，直接执行 `await resp.writeFile(tmpOpusPath)`（切勿重复读取 `getReadableStream()`，该流仅能消费一次）。
   - **上传 TTS 音频**：由**同一个 Bot 的 `client`** 调用 `client.im.file.create({ data: { file_type: 'opus', file_name: fileName, duration: durationMs, file: await fs.readFile(opusPath) } })`，从 `res.data.file_key` 取值。

3. **Card JSON 2.0 音频卡片与按钮回调全集（`src/capabilities/learning/cards.ts`）**：
   - **硬性前置条件**：包含 `{"tag": "audio", "file_key": "...", "show_time": true}` 的卡片，根 `config` **必须**显式设置 `"enable_forward": false`（否则报 `300220`）。英语盲听折叠统一使用客户端原生 `collapsible_panel`（`"expanded": false`），无需服务端点击展开回调。
   - **学习引擎全部卡片按钮 `button.value` 强类型契约**（在 `engine.ts` 入口使用 Zod Discriminated Union 一次性校验）：
     ```ts
     export const LearningCardActionSchema = z.discriminatedUnion('action', [
       z.object({
         action: z.literal('submit_review'),
         episodeId: z.coerce.number().int().positive(),
       }),
       z.object({
         action: z.literal('skip_episode'),
         episodeId: z.coerce.number().int().positive(),
       }),
       z.object({
         action: z.literal('confirm_level_up'),
         trackId: z.coerce.number().int().positive(),
         targetLevel: z.enum(['L2', 'L3', 'L4']),
       }),
     ]);
     ```
   - **防连点并发锁（`gradingEpisodeIds: Set<number>`）**：用户点击 `submit_review`（或发 `/submit`）时，先同步检查：① 该集状态是否为 `pushed | collecting` 且已有至少 1 条作答；② `!gradingEpisodeIds.has(episodeId)`。若已在批改中，立即返回 Toast `正在批改中，请勿重复提交`；否则加入 `gradingEpisodeIds`，立即返回 Toast `已提交，正在听音批改中...`，并在 `ctx.runInBackground` 的 `finally` 中移除锁。

### 4.2 火山引擎豆包 TTS `1024 字节` 硬限制、按句分段与 FFmpeg 双向转码

1. **为什么必须分段**：火山引擎同步接口 `POST https://openspeech.bytedance.com/api/v1/tts` 单次请求的 `request.text` 最大仅支持 **1024 UTF-8 字节（约 300 个汉字）**。800–1200 字的历史故事单次直传必挂。
2. **纯函数按句切分规则（`splitTextIntoTtsChunks(text, maxChars = 240)`）**：
   - 先按句末标点与换行符（`(?<=[。！？；.!?\n])`）切为自然句，再贪心合并相邻短句，确保每块长度 **`≤ 240` 字符**（UTF-8 约 ≤ 720 字节，留足安全余量）；若单句超 240 字则再按逗号/空格二次切分。
3. **火山 HTTP 请求细节（`src/platform/ai/tts.ts`）**：
   - Header：`Authorization: Bearer; ${config.VOLC_TTS_ACCESS_TOKEN}`（注意 `Bearer` 后是**分号加空格**）与 `Content-Type: application/json`。
   - Body：`app: { appid: config.VOLC_TTS_APP_ID, token: config.VOLC_TTS_ACCESS_TOKEN, cluster: config.VOLC_TTS_CLUSTER }`，`audio: { voice_type: voice.voiceType, encoding: 'mp3', speed_ratio: voice.speedRatio }`，`request: { reqid: randomUUID(), text: chunk, text_type: 'plain', operation: 'query' }`。
   - 校验：HTTP 200 且 `json.code === 3000` 且非空 `json.data`，否则直接抛错（Fail-Fast）；将每段 Base64 解码写入临时 `seg-0.mp3, seg-1.mp3...`。
4. **FFmpeg 一步无缝拼接转飞书 OPUS + 反向转 WAV（`src/platform/ai/audio.ts`）**：
   全部使用 `node:child_process` 的 `execFile`（严禁 shell 字符串拼接）：
   ```bash
   # 1) 生成 concat 清单 list.txt（每行: file '/tmp/lark-bot/<uuid>/seg-0.mp3'），一步合并并编码为 16kHz 单声道 VoIP OPUS
   ffmpeg -y -f concat -safe 0 -i <list.txt> -c:a libopus -ar 16000 -ac 1 -b:a 24k -application voip <output.opus>

   # 2) 提取精确毫秒时长：Math.round(parseFloat(stdout) * 1000)
   ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 <output.opus>

   # 3) 反向链路：飞书用户语音 OPUS -> 阿里云百炼 Qwen-Omni 16kHz 单声道 WAV
   ffmpeg -y -i <input.opus> -acodec pcm_s16le -ar 16000 -ac 1 <output.wav>
   ```
   - **临时目录确定性回收**：每次合成或每次批改在 `os.tmpdir()/lark-bot/<uuid>/` 创建独立子目录，外层用 `try { ... } finally { await fs.rm(workDir, { recursive: true, force: true }); }` 一次性清空全部分段文件与转码产物。

### 4.3 DeepSeek `json_object` 与阿里云百炼 `Qwen-Omni` 流式结构化边界（`src/platform/ai/llm.ts`）

环境变量严格对齐 `src/config.ts`：`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` 与 `OMNI_BASE_URL` / `OMNI_API_KEY` / `OMNI_MODEL`。

1. **DeepSeek 结构化文本输出（`generateStructured`）硬约束**：
   - **严禁传 `response_format: { type: 'json_schema' }`**（DeepSeek 原生 API 不支持，会报 HTTP 400）。
   - 必须传 `response_format: { type: 'json_object' }` 与 `max_tokens: 4096`。
   - System Prompt 尾部统一自动追加 JSON Schema 契约（同时满足 DeepSeek 强制要求 Prompt 含 `"json"` 关键字的规则）：
     ```ts
     const jsonSchemaText = JSON.stringify(z.toJSONSchema(schema));
     const systemContent = `${prompt.system}\n\nYou MUST output a single valid json object strictly matching this JSON Schema (no extra commentary):\n${jsonSchemaText}`;
     ```
2. **阿里云百炼 `Qwen-Omni` 原生听音（`evaluateAudio`）硬约束**：
   - **强制 `stream: true` 与 `modalities: ['text']`**（百炼 `Qwen-Omni` 不支持非流式调用，传 `stream: false` 直接报错）。
   - **音频必须为 Data URI 格式 WAV**：`data:audio/wav;base64,${wavBuffer.toString('base64')}`，`format: 'wav'`。
   - 多条用户分段语音按作答时间顺序依次放入同一条 `user` 消息的 `content` 数组中，模型同样通过 System Prompt 注入 `z.toJSONSchema(schema)`，循环拼接 `chunk.choices[0]?.delta?.content ?? ''` 得到完整字符串。
3. **单一边界解析与最多 1 次带错重试**：
   - 在 `llm.ts` 内部统一剥离可能包裹的首尾 ```` ```json ... ``` ```` 围栏后执行 `schema.parse(JSON.parse(cleaned))`。
   - 若首次解析或 Zod 校验抛错，将原始输出与 `ZodError.message` 附入对话做**最多 1 次**修正重试；若仍失败，直接向上抛出错误，**绝不伪造默认数据兜底**。

---

## 5. 核心领域逻辑、学科 Schema 与调度边界

### 5.1 FSRS 记忆调度封装（`src/capabilities/learning/fsrs.ts`）

直接复用 `ts-fsrs` 官方库，纯函数无 I/O：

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
  return scheduler.repeat(card, now)[RATING_MAP[rating]].card;
}
```

### 5.2 英语 L1–L4 配置与带迟滞的升降级纯函数（`src/bots/english/levels.ts`）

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

/** 开启 ease_mode 时：目标词数缩减 20%，语速下调 0.10（最低 0.80） */
export function resolveEffectiveLevelSpec(level: EnglishLevel, easeMode: boolean) {
  const base = ENGLISH_LEVELS[level];
  if (!easeMode) return base;
  return {
    ...base,
    minWords: Math.round(base.minWords * 0.8),
    maxWords: Math.round(base.maxWords * 0.8),
    speedRatio: Math.max(0.8, Number((base.speedRatio - 0.1).toFixed(2))),
  };
}

export function evaluateEnglishLevelProgress(input: {
  currentLevel: EnglishLevel;
  currentEaseMode: boolean;
  recentScores: readonly number[]; // 按时间倒序排列（最新一次在 index 0），最多 7 条
  lapseRate14d: number;            // 近 14 天复习总记录中 rating===1 的占比 (0 ~ 1)；若无记录传 0
}) {
  const spec = ENGLISH_LEVELS[input.currentLevel];
  const latestScore = input.recentScores[0];
  const lastThree = input.recentScores.slice(0, 3);

  // 迟滞自动降压：未降压时连续 3 次 <= 2.0 开启；已降压时需最新一次 >= 3.0 才解除
  const enableEaseMode = input.currentEaseMode
    ? (latestScore !== undefined ? latestScore < 3.0 : true)
    : (lastThree.length === 3 && lastThree.every((s) => s <= 2.0));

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

### 5.3 双 Bot 学科策略与 Zod Schema 具体契约（`bots/history` & `bots/english`）

1. **`bots/history`（历史随身听）具体规则**：
   - `outlineSchema`：长度 `10..20` 的数组，每项含 `orderIndex`（1 起连续递增）、`title`、`focusSummary`（明确单集核心冲突与因果锚点）。
   - `episodeSchema`：
     - `scriptText`：长度 `700..1400` 字符（目标 800–1200 字口语说书），若 `previousRemediationNote` 非空必须在开篇 2–3 句自然补讲纠偏；非本专题最后一集时以 `"明天我们讲"` 收尾预告下一集，最后一集则做专题收束总结。
     - `questions`：严格 3 问元组 `[复述因果主线题, 关键决策动机追问题, 关联旧事件因果题]`（若有 `dueCards` 必须优先针对 `dueCards[0]` 提问连接）。
     - `newKnowledgeItems`：`1..2` 个本集核心历史事件因果卡。
   - `reviewSchema`：评估用户复述是否切中核心因果、细节是否准确；若关键因果漏掉或颠倒则 `needsRemediation: true` 并填写精炼 `remediationNote`（≤100 字）。

2. **`bots/english`（英语陪练）具体规则**：
   - `outlineSchema`：长度 `10..15` 的场景递进大纲。
   - `episodeSchema`：
     - `scriptText`：纯英文朗读稿，词数与复杂度严格遵循 `resolveEffectiveLevelSpec(level, easeMode)`；若有 `previousRemediationNote` 或薄弱旧词块，自然编入今日对话/短文。
     - `displayTranscript`：Markdown 精读稿（包含英文原文、按档位匹配的中文翻译/要点、以及 `chunkCount` 个今日核心词块的音标/释义/例句，供盲听后点击 `collapsible_panel` 展开）。
     - `questions`：严格 3 步元组 `[Step 1 英文复述指引, Step 2 今日核心词块造句任务, Step 3 到期旧词块/旧病句抽查题]`。
     - `newKnowledgeItems`：`3..5` 个今日核心词块。
   - `reviewSchema`：强制要求输出 `dimensions: { comprehension, grammar, pronunciation }`（各 `1..4` 整数），`overallScore` 为三项均值（保留 2 位小数），`gapsAndCorrections` 输出具体发音纠偏与 `"你说的原句 -> 更地道表达（原因）"` 对比；若发现典型高频中式病句，填入 `extraCardsToCreate`（`0..2` 条）自动纳入 FSRS 回访。

### 5.4 每日状态推进、专题完结与休眠幂等补跑（`src/capabilities/learning/engine.ts`）

除 `CRON_PREPARE`（默认 `55 7 * * *`）与 `CRON_PUSH`（默认 `0 8 * * *`）外，学习插件额外注册一条轻量补跑巡检 `*/15 * * * *` 并在 `onReady` 启动后执行 1 次 `catchUpDailyPushIfMissed(ctx)`：
1. 若当前无 `active` 轨道（用户尚未发首条消息绑定 `chat_id`），直接跳过。
2. 计算当前 `Asia/Shanghai` 自然日 `todayStr`（`YYYY-MM-DD`）与当日 `CRON_PUSH` 对应的目标时刻：
   - **幂等短路**：若 `track.lastDailyPushDate === todayStr`，说明今天已经自动推过（无论是新集卡、防漏听提醒卡还是完结卡），立即返回。
3. **每日推送三分支判定**（08:00 准点触发或晚于 08:00 补跑触发时共用同一套逻辑，并在发送成功后立即将 `track.lastDailyPushDate` 更新为 `todayStr`）：
   - **分支 A（防漏听暂停）**：存在 `status IN ('pushed', 'collecting')` 的未复盘剧集 → 发送轻量「复习提醒卡」（带 `skip_episode` 按钮），**绝不调用 LLM/TTS**。
   - **分支 B（正常推送）**：若已有 `ready` 剧集则直接发卡并置 `pushed`；若尚无 `ready` 剧集（例如 07:55 时电脑正处于休眠，08:30 刚唤醒补跑）但存在下一条 `planned` 剧集 → 先同步执行 `prepareDailyEpisode` 生成 `ready` 剧集，再发卡并置 `pushed`。
   - **分支 C（专题大纲完结）**：既无阻塞集、也无 `ready` 或 `planned` 剧集 → 发送「🎉 专题完结祝贺卡」（统计本轨道已完成集数与累计 FSRS 卡片数，提示发送 `/topic <新主题>` 开启下一程）。

---

## 6. 生命周期与工程红线

1. **优雅启停（`src/platform/runtime.ts`）**：监听 `SIGINT` / `SIGTERM`，总超时上限 15 秒，按序执行：① 停止全部 `croner` 调度 → ② 等待 `inFlightTasks` Set 中正在运行的后台任务落库完成 → ③ 关闭全部飞书 `WSClient` → ④ 执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并关闭 `better-sqlite3` 连接 → ⑤ `process.exit(0)`。
2. **反防御与反冗余红线**：严格执行根目录 [AGENTS.md](../AGENTS.md) 中的 5 条死规矩（仅在 3 个外部边界做 Zod 校验、内部零重复判空、严禁吞错与假数据兜底、临时文件 `finally` 即删、零冗余代码与零审计系统）。

---

## 7. 测试与验收策略

1. **离线确定性单元测试（`pnpm test`，零外部网络依赖）**：
   - `tests/platform/db-and-config.test.ts`：配置缺失快速失败、SQLite WAL、单活跃轨道部分唯一索引、`processed_events` 幂等去重。
   - `tests/platform/audio-and-ai.test.ts`：真实本机 FFmpeg 生成短音频 → 分段 `concat` 转 16kHz OPUS + `ffprobe` 时长 → 反向转 16kHz WAV + 临时目录清空；火山 TTS `splitTextIntoTtsChunks` 边界切分；LLM JSON 围栏剥离与单次带错重试。
   - `tests/platform/runtime-and-feishu.test.ts`：卡片动作边界校验、顶层异常隔离不崩进程、优雅关闭等待后台任务。
   - `tests/learning/fsrs.test.ts` & `tests/learning/engine-fsm.test.ts`：内存 SQLite 下验证完整学习闭环、防漏听暂停、防双击并发锁、`/skip` 推进、大纲完结卡与 `last_daily_push_date` 休眠幂等补跑。
   - `tests/bots/history.test.ts` & `tests/bots/english.test.ts`：历史与英语 Prompt/Schema 契约、英语 `ease_mode` 迟滞开启/解除与近 7 次滑窗升档判定。
2. **真机外部链路冒烟脚本（`pnpm smoke` -> `scripts/smoke.ts`）**：
   - 读取真实 `.env`，依次实测：① DeepSeek `json_object` 结构化生成；② 火山豆包多段 TTS 合成 + FFmpeg `concat` 输出 OPUS 与毫秒时长；③ 阿里云百炼 `Qwen-Omni` 流式 WAV 音频理解并校验临时文件零残留。
