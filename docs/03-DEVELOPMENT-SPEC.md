# 开发细节与接口契约文档

> **文档版本**：v1.2
> **定位** · 模块职责、公开接口、持久化、外部协议与测试契约。

---

## 1. 仓库目录结构、文件职责与包配置

```text
lark-bot/
├── AGENTS.md                            # AI 工程宪章与 5 条反防御/反冗余硬红线
├── PLAN.md                              # M1~M6 自治开发里程碑、文件白名单与门禁账本
├── docs/                                # 项目规范文档（01-PRD ~ 04-SETUP）
├── drizzle/                             # Drizzle Kit 生成的 SQL 迁移文件
├── data/                                # 私有数据目录（.gitignore 忽略）
│   ├── history-source/                 # 本地历史原稿
│   ├── history-library/                # 定稿分集 JSON，每卷一份
│   └── lark-bot.db                      # SQLite WAL 单文件数据库
├── scripts/
│   ├── db-migrate.ts                    # 手动执行与应用共用的迁移
│   ├── deploy-remote.sh                 # SSH/SCP 代码部署及可选私有分集库同步
│   ├── deploy-win.ps1                   # 构建、备份、NSSM 部署与就绪验证
│   ├── import-history.ts                # 原稿清洗、分集和离线入库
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
│   │       ├── tts.ts                   # 火山引擎豆包 TTS（V1 唯一实现：按 Unicode 码点和 UTF-8 字节分段）
│   │       └── audio.ts                 # FFmpeg 分段 concat 转 16kHz OPUS / OPUS 转 16kHz WAV / finally 清理
│   ├── capabilities/                    # 【Layer 2】可复用领域能力包
│   │   └── learning/
│   │       ├── schema.ts                # 4 张 learning_* Drizzle 表定义
│   │       ├── repository.ts            # 原子仓储（按 botId、openId 隔离学习状态）
│   │       ├── fsrs.ts                  # ts-fsrs 纯函数封装
│   │       ├── strategy.ts              # LearningStrategy 领域策略契约
│   │       ├── cards.ts                 # 学习场景 Card JSON 2.0 模板（音频/盲听折叠/提醒/反馈/升级/完结/统计）
│   │       ├── commands.ts              # 斜杠命令与菜单文本解析，含历史 /catalog
│   │       └── engine.ts                # 学习闭环编排引擎（核心用例 + 状态机 + 防漏听 + 完结与休眠补跑）
│   └── bots/                            # 【Layer 3】独立即插即拔 Bot 插件（物理隔离、互不引用）
│       ├── history/
│       │   ├── library.ts               # 分集库类型、纯函数校验及卷目匹配
│       │   ├── prompts.ts               # 历史批改与自由追问 Prompt
│       │   ├── schemas.ts               # 历史批改 Zod Schema
│       │   ├── strategy.ts              # library 内容策略
│       │   └── index.ts                 # 导出 createHistoryBotPlugin
│       ├── history-brief/
│       │   ├── prompts.ts               # 历史短课大纲、剧本、批改与自由追问 Prompt
│       │   ├── schemas.ts               # 大纲、剧本、批改 Zod Schema
│       │   ├── strategy.ts              # generated 内容策略
│       │   └── index.ts                 # 导出 createHistoryBriefBotPlugin
│       └── english/
│           ├── levels.ts                # L1~L4 能力配置表 + 近 7 次滑窗升档与 ease_mode 迟滞降压纯函数
│           ├── prompts.ts               # 英语大纲、分级短文/词块、原生音频纠音与追问 Prompt
│           ├── schemas.ts               # 英语输出 Zod v4 Schema（按音频有无约束发音分）
│           ├── strategy.ts              # EnglishStrategy 实现
│           └── index.ts                 # 导出 createEnglishBotPlugin
├── tests/
│   ├── architecture.test.ts           # 三层依赖、异常捕获与 Zod 调用位置
│   ├── platform/
│   │   ├── db-and-config.test.ts        # 配置边界校验、SQLite WAL、部分唯一索引与幂等表测试
│   │   ├── audio-and-ai.test.ts         # 真实 FFmpeg 分段拼接 OPUS/WAV 往返、TTS 按句分段、JSON 解析重试单测
│   │   └── runtime-and-feishu.test.ts   # 按钮回调边界校验、顶层异常隔离、优雅停机等待 inFlight 单测
│   ├── learning/
│   │   ├── fsrs.test.ts                 # FSRS 调度纯函数单测
│   │   ├── engine-fsm.test.ts           # 防漏听、多条作答、状态恢复（内存 SQLite）
│   │   └── commands.test.ts             # 学习命令解析
│   ├── fixtures/history-library/       # 合成分集库样例
│   ├── scripts/import-history.test.ts  # 导入流程与边界测试
│   └── bots/
│       ├── history.test.ts              # 历史随身听策略与分集库测试
│       ├── history-brief.test.ts        # 历史短课策略、引擎集成与同库隔离
│       └── english.test.ts              # 英语 L1~L4 迟滞降压/升档规则与引擎集成测试
├── drizzle.config.ts
├── tsconfig.json
├── tsconfig.build.json
├── package.json
├── pnpm-lock.yaml
└── .env.example
```

### 1.1 `package.json` 关键配置硬约束
- 启用原生 ESM（`"type": "module"`）。Node.js 22+ LTS，`packageManager` 固定为 pnpm 10 的具体补丁版本（`pnpm@10.x` 为系列约束），提交 `pnpm-lock.yaml`。
- `"ts-fsrs": "^5.2.0"`，保留 Node 22 兼容性。
- 明确使用 **Zod v4**（`"zod": "^4.0.0"`），直接使用内置 `z.toJSONSchema()`，**禁止额外安装 `zod-to-json-schema`**。
- 针对 `pnpm` v10 默认拦截原生 C++ 扩展编译，**必须**声明允许 `better-sqlite3` 构建：
  ```json
  "pnpm": {
    "onlyBuiltDependencies": ["better-sqlite3"]
  }
  ```

### 1.2 类型检查、构建与迁移

- 使用 `node:test` 与 `tsx` 执行 TypeScript 测试，`pnpm test` 一次运行 `tests/` 全部测试，无外部 API 网络依赖。
- `tsconfig.json` 包含 `src`、`tests`、`scripts`，供 `pnpm typecheck` 使用。 `tsconfig.build.json` 继承其基础设置，用 `rootDir: "src"`、`outDir: "dist"`、`include: ["src/**/*"]` 限定生产编译，并启用输出。 `pnpm build` 调用 `tsc -p tsconfig.build.json`，M6 验证入口为 `dist/main.js`。
- `drizzle.config.ts` 使用 `dialect: 'sqlite'`、`schema: ['./src/platform/db.ts', './src/capabilities/learning/schema.ts']`、`out: './drizzle'`。Schema 变更通过 Drizzle Kit 生成并提交迁移文件。
- `platform/db.ts` 接受注入的路径，打开文件库前自动创建父目录。它通过 `drizzle-orm/better-sqlite3/migrator` 导出 `runMigrations()`。生产入口、`pnpm db:migrate` 与单测都调用同一执行器和 `drizzle/` 迁移源。CLI 命令通过 `src/config.ts` 取路径后注入；平台层持有连接和 `processed_events`，不导入学习表定义。

---

## 2. 核心 TypeScript 接口契约

### 2.1 Layer 1：`src/platform/plugin.ts`（底座核心解耦边界）

```ts
import type { Logger } from 'pino';
import type { z } from 'zod';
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

export interface CardAction<TCardAction = unknown> {
  readonly eventId: string;
  readonly messageId: string;
  readonly chatId: string;
  readonly openId: string;
  readonly value: TCardAction; // feishu/client.ts 解析后的回传值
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
  readonly cron: string;      // 例如 "0 8 * * *" 或 "*/15 * * * *"，时区为 Asia/Shanghai
  readonly run: (ctx: PlatformContext) => Promise<void>;
}

export interface FeishuMessenger {
  sendText(chatId: string, text: string): Promise<string>; // 返回 message_id
  sendCard(chatId: string, card: Record<string, unknown>, uuid?: string): Promise<string>;
  patchCard(messageId: string, card: Record<string, unknown>): Promise<void>;
  uploadOpus(opusPath: string, fileName: string, durationMs: number): Promise<string>; // 返回 file_key
  downloadMessageAudio(messageId: string, fileKey: string, workDir: string): Promise<string>; // 返回临时 OPUS 路径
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
  runInBackground(taskName: string, fn: () => Promise<void>, failureChatId?: string): Promise<void>;
}

export interface FeishuBotPlugin<TCardAction = unknown> {
  readonly id: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly schedules?: readonly CronTaskSpec[];
  readonly cardActionSchema?: z.ZodType<TCardAction>;
  onReady?(ctx: PlatformContext): Promise<void>; // 启动后可用于触发一次幂等补跑检查
  onMessage(ctx: PlatformContext, msg: InboundMessage): Promise<void>;
  onCardAction?(ctx: PlatformContext, action: CardAction<TCardAction>): Promise<CardActionResponse>;
}
```

平台注册与适配器构造保持插件的 `TCardAction` 泛型绑定，异构 Bot 的运行集合存放已绑定生命周期和分发入口，每个插件的 Schema 与处理器保持同一个类型。

### 2.2 Layer 1：`src/platform/ai/types.ts`

```ts
import type { z } from 'zod';

export interface PromptSpec {
  readonly system: string;
  readonly user: string;
  readonly temperature?: number;
  readonly correctionHint?: string;  // 仅首次输出不合格时附在校验错误后
}

export interface VoiceConfig {
  readonly voiceType: string;  // 火山豆包 voice_type
  readonly speedRatio: number; // 0.80 ~ 1.20（如英语 L1=0.85, L2=0.95, L3/L4=1.0）
}

export type AudioReviewPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'audio'; readonly wavPath: string };

export interface AiClient {
  withTempWorkDir<T>(fn: (workDir: string) => Promise<T>): Promise<T>;

  /** 纯文本结构化输出（路由至 DeepSeek，response_format: json_object + z.toJSONSchema 注入） */
  generateStructured<T>(prompt: PromptSpec, schema: z.ZodType<T>): Promise<T>;

  /** 纯文本自由问答（用于 /ask 临时追问） */
  generateText(prompt: PromptSpec): Promise<string>;

  /** 原生多模态音频理解 + 结构化输出（路由至阿里云百炼 Qwen-Omni，强制 stream=true） */
  evaluateAudio<T>(
    prompt: PromptSpec,
    parts: readonly AudioReviewPart[],
    schema: z.ZodType<T>,
  ): Promise<T>;

  /** 火山豆包分段合成 + FFmpeg 无缝拼接为飞书 OPUS */
  synthesizeFeishuOpus(
    text: string,
    voice: VoiceConfig,
    workDir: string,
  ): Promise<{ opusPath: string; durationMs: number }>;

  /** 将飞书下载的 OPUS 转为 Qwen-Omni 所需的 16kHz 单声道 PCM WAV */
  convertOpusToWav(opusPath: string, workDir: string): Promise<string>;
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
  readonly scriptText: string;            // 生成的朗读稿或历史原稿
  readonly displayTranscript: string;     // 卡片展示的原文或要点
  readonly summary: string;
  readonly questions: readonly [string, string, string]; // 固定三问
  readonly newKnowledgeItems: readonly {  // 复盘完成后入 FSRS
    readonly key: string;
    readonly prompt: string;
    readonly reference: string;
  }[];
}

export interface ReviewGradeResult {
  readonly rating: 1 | 2 | 3 | 4;         // 映射 ts-fsrs Rating: Again/Hard/Good/Easy
  readonly overallScore: number;          // 1.0 ~ 4.0（用于统计与英语滑动窗口）
  readonly dimensions?: {                 // 英语必有维度，历史可省略
    readonly comprehension: 1 | 2 | 3 | 4;
    readonly grammar: 1 | 2 | 3 | 4;
    readonly pronunciation: 1 | 2 | 3 | 4 | null;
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

interface GeneratedContent {
  readonly defaultTopic: string;

  buildOutlinePrompt(topic: string, level: string | null): PromptSpec;
  readonly outlineSchema: z.ZodType<{ readonly items: readonly GeneratedOutlineItem[] }>;

  buildEpisodePrompt(input: {
    track: LearningTrack;
    episode: LearningEpisode;
    isLastEpisodeInTrack: boolean;
    previousOutlineFocus: string | null;     // 上一大纲项核心事件，首集为 null
    recentSummaries: readonly string[];       // 前 2 集摘要
    dueCards: readonly LearningFsrsCard[];
    previousRemediationNote: string | null;
  }): PromptSpec;
  readonly episodeSchema: z.ZodType<GeneratedEpisodePayload>;
}

export interface LibraryEpisodeSnapshot extends GeneratedOutlineItem, GeneratedEpisodePayload {}

export interface LibraryTopicListItem {
  readonly id: string;
  readonly title: string;
  readonly episodeCount: number;
}

export interface LibraryTopicOverview {
  readonly id: string;
  readonly title: string;
  readonly episodes: ReadonlyArray<{ orderIndex: number; title: string; charCount: number }>;
}

interface LibraryContent {
  readonly topics: readonly LibraryTopicListItem[];
  readonly dueCardKeyPrefix?: string;
  getTopicOverview(topicId: string): LibraryTopicOverview | undefined;
  resolveTopic(query?: string): { title: string; episodes: readonly LibraryEpisodeSnapshot[] } | undefined;
  assembleEpisode(input: {
    snapshot: GeneratedEpisodePayload;
    dueCards: readonly LearningFsrsCard[];
    previousRemediationNote: string | null;
  }): { speechText: string; displayTranscript: string; questions: GeneratedEpisodePayload["questions"] };
}

interface LearningBehavior {
  readonly botId: string;
  readonly displayName: string;
  readonly defaultLevel: string | null;       // 历史为 null，英语为 "L1"
  readonly dueCardLimit: number;
  readonly hideTranscriptByDefault: boolean;  // 历史 false，英语 true（Card 2.0 collapsible_panel）

  getVoiceConfig(track: LearningTrack): VoiceConfig;

  buildReviewPrompt(input: {
    track: LearningTrack;
    episode: LearningEpisode;
    dueCardsUsed: readonly LearningFsrsCard[];
    audioCount: number;
  }): PromptSpec;
  getReviewSchema(hasAudio: boolean): z.ZodType<ReviewGradeResult>;

  buildAskPrompt(input: {
    track: LearningTrack;
    currentEpisode: LearningEpisode | null;
    audioScript: string | null;
    question: string;
  }): PromptSpec;

  /** 可选：仅需要自适应难度进阶的策略实现（如英语 L1~L4） */
  evaluateLevelProgress?(input: {
    currentLevel: string;
    currentEaseMode: boolean;                 // 必须传入当前降压态以实现迟滞退出
    recentScores: readonly number[];          // 最近最多 7 次有效复盘 overallScore（最新在前）
    lapseRate14d: number | null;              // 旧卡样本不足 3 条时为 null
  }): LevelProgressDecision;
}

export type GeneratedLearningStrategy = LearningBehavior & GeneratedContent & { readonly contentMode: "generated" };
export type LibraryLearningStrategy = LearningBehavior & LibraryContent & { readonly contentMode: "library" };
export type LearningStrategy<Mode extends "generated" | "library" = "generated"> =
  Mode extends "generated" ? GeneratedLearningStrategy : LibraryLearningStrategy;
```

引擎接收 `LearningStrategy<"generated" | "library">`。英语陪练和历史 3 分钟使用 `generated`，历史随身听使用 `library`。两种模式共用批改与问答契约。纯文字批次将作答按快照顺序追加到 `prompt.user`，含音频批次以有序部件单次提交。

### 2.4 历史分集库 JSON 契约

每个顶层 `.json` 文件是一个卷目对象。`src/bots/history/library.ts` 的 `loadHistoryLibraryFromEntries` 校验单卷结构及全库唯一性。

| 对象 | 字段与规则 |
|---|---|
| 卷目 | `id`、`title` 为非空字符串。`aliases` 可省略，存在时为非空字符串组成的数组，允许空数组。`episodes` 至少 1 项。跨卷的 ID、标题和别名在去首尾空白、转小写后不可冲突。 |
| 分集 | `orderIndex` 必须沿数组顺序从 1 连续递增。`title`、`focus`、`audioScript`、`displayTranscript`、`summary`、`q1`、`q2`、`defaultQ3` 均为非空字符串。`audioScript` 最长 2000，`displayTranscript` 最长 800，长度按 JavaScript `string.length` 计。`newCards` 为 1～2 项。 |
| 新卡 | `cardKey`、`question`、`referenceAnswer` 均为非空字符串。`cardKey` 须以 `lib:` 开头且在全库唯一，导入生成键形如 `lib:<id>:ep01:c1`。 |

目录缺失或没有 `.json` 时返回空库。文件存在但 JSON 或字段不合法时，启动失败并报出文件与字段位置。建轨时将当前卷目写为剧集快照，后续更新库文件会在下次启动生效，已建轨可通过重新选卷读取新快照。旧版历史轨道若仍有缺少原稿的 `planned` 集，推进时提示重新选卷。

---

## 3. 数据库设计（SQLite WAL + Drizzle ORM，共 5 张应用表）

Drizzle 自带的 `__drizzle_migrations` 不计入应用表数量。

### 3.1 SQLite 连接初始化 PRAGMA（`src/platform/db.ts`）

打开文件数据库时执行以下 PRAGMA。内存库用于状态机测试，WAL 模式在临时文件库断言。

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
```

### 3.2 表结构全览（零审计表、零死字段）

#### 表 1：`processed_events`（Layer 1 公共幂等表）
防止飞书 WebSocket 重投同一条消息。卡片点击走领域状态判定。

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `event_id` | `TEXT` | `PRIMARY KEY` | `${botId}:msg:${messageId}` |
| `bot_id` | `TEXT` | `NOT NULL` | 所属 Bot ID |
| `processed_at` | `INTEGER` | `NOT NULL` | Unix 毫秒时间戳 |

*索引*：`idx_processed_events_at (processed_at)`（进程启动时顺带执行 `DELETE FROM processed_events WHERE processed_at < now - 7d`）。

#### 表 2：`learning_tracks`（学习专题与用户绑定轨道）

| 字段名 | SQLite 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | 轨道 ID |
| `bot_id` | `TEXT` | `NOT NULL` | `history` / `english` / `history-brief` 等（强制域隔离） |
| `chat_id` | `TEXT` | `NOT NULL` | 飞书单聊 `chat_id`（首次消息自动绑定） |
| `open_id` | `TEXT` | `NOT NULL` | 飞书用户 `open_id` |
| `topic` | `TEXT` | `NOT NULL` | 当前主题，如 `安史之乱` / `日常生活恢复` |
| `level` | `TEXT` | `NULL` | 英语档位 `L1` / `L2` / `L3` / `L4`，历史为 `NULL` |
| `level_started_at` | `INTEGER` | `NULL` | 英语当前连续档位周期的起点（ms），同档换专题继承，历史为 NULL |
| `ease_mode` | `INTEGER` | `NOT NULL DEFAULT 0` | 英语自动降压标志（`0` 正常 / `1` 降压） |
| `status` | `TEXT` | `NOT NULL DEFAULT 'active'` | `active` / `completed` / `archived` |
| `daily_push_minute` | `INTEGER` | `NULL` | 上海时间分钟数，0–1439 表示自定义时间，−1 暂停，NULL 使用 CRON_PUSH |
| `last_daily_push_date` | `TEXT` | `NULL` | 最近一次完成每日自动推送的自然日（`YYYY-MM-DD`, `Asia/Shanghai`），用于休眠补跑与单日最多推一次幂等 |
| `created_at` | `INTEGER` | `NOT NULL` | 创建时间戳（ms） |
| `updated_at` | `INTEGER` | `NOT NULL` | 更新时间戳（ms） |

*约束与索引*：同一 `(bot_id, open_id)` 下最多仅允许 1 条 `status = 'active'` 轨道（部分唯一索引 `CREATE UNIQUE INDEX uq_tracks_active_bot_user ON learning_tracks(bot_id, open_id) WHERE status = 'active'`）。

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
| `script_text` | `TEXT` | `NULL` | 历史原稿在建轨时写入，英语朗读稿在 `ready` 时写入 |
| `display_transcript` | `TEXT` | `NULL` | 历史脉络要点（`ready` 时可加补讲），或英语折叠区内容 |
| `summary` | `TEXT` | `NULL` | 剧集摘要 |
| `questions_json` | `TEXT` | `NULL` | `[q1, q2, q3]`。历史建轨保存默认 Q3，置 `ready` 时可替换为到期旧卡题。 |
| `due_card_ids_json` | `TEXT` | `NULL` | JSON 字符串：本集 Q3/Step3 抽查的 `fsrs_card.id[]` |
| `new_knowledge_items_json` | `TEXT` | `NULL` | 历史在建轨时写入，英语在 `ready` 时写入。复盘完成时纳入 FSRS。 |
| `generated_level` | `TEXT` | `NULL` | `ready` 保存的英语生成档位，历史为 NULL |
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
| `bot_id` | `TEXT` | `NOT NULL` | 所属机器人 |
| `open_id` | `TEXT` | `NOT NULL` | 本 Bot 内的学习用户 |
| `track_id` | `INTEGER` | `NOT NULL REFERENCES learning_tracks(id)` | 来源轨道 |
| `episode_id` | `INTEGER` | `NULL REFERENCES learning_episodes(id)` | 来源剧集 |
| `card_key` | `TEXT` | `NOT NULL` | 知识键（历史分集库用 `lib:` 前缀，英语使用词块或病句键） |
| `prompt` | `TEXT` | `NOT NULL` | 复习提问面 |
| `reference` | `TEXT` | `NOT NULL` | 因果要点 / 地道例句与释义 |
| `due_at` | `INTEGER` | `NOT NULL` | 下次到期复习时间戳（ms） |
| `stability` | `REAL` | `NOT NULL DEFAULT 0` | FSRS `stability` |
| `difficulty` | `REAL` | `NOT NULL DEFAULT 0` | FSRS `difficulty` |
| `elapsed_days` | `INTEGER` | `NOT NULL DEFAULT 0` | FSRS `elapsed_days` |
| `scheduled_days` | `INTEGER` | `NOT NULL DEFAULT 0` | FSRS `scheduled_days` |
| `reps` | `INTEGER` | `NOT NULL DEFAULT 0` | 复习次数 |
| `lapses` | `INTEGER` | `NOT NULL DEFAULT 0` | FSRS 返回的卡片遗忘计数 |
| `state` | `INTEGER` | `NOT NULL DEFAULT 0` | FSRS `State` 枚举（`0=New, 1=Learning, 2=Review, 3=Relearning`） |
| `last_review_at` | `INTEGER` | `NULL` | FSRS `last_review`（ms） |
| `learning_steps` | `INTEGER` | `NOT NULL DEFAULT 0` | `ts-fsrs` v5 的当前学习步数 |

*约束与索引*：
- `UNIQUE(bot_id, open_id, card_key)`
- `idx_fsrs_bot_user_due (bot_id, open_id, due_at)`

---

## 4. 外部协议

### 4.1 飞书 SDK 与 Card JSON 2.0

#### 4.1.1 长连接与入站

每个插件创建自己的 `Lark.Client`（`AppType.SelfBuild`、`Domain.Feishu`）与 `Lark.WSClient`，向 `new Lark.EventDispatcher({}).register(...)` 注册 `im.message.receive_v1` 和 `card.action.trigger`，以 `await wsClient.start({ eventDispatcher })` 启动。SDK 回调接收展开的事件数据。

- **消息**。仅处理 `data.message.chat_type === 'p2p'` 的人类用户文本及语音。取 `data.sender.sender_id.open_id` 与 `data.message` 的聊天及消息 ID，解析消息 JSON `content` 中的文字或语音元数据。按发送者 openId 查活跃轨道，再查最近轨道。首次建轨与帮助入口遵循 [PRD §2](./01-PRD.md#2-交互载体与零配置体验)。已绑定用户可在无在途锁时用 `/start` 更新会话，其他非当前会话来信记 WARN 后忽略。
- **去重**。键为 `${botId}:msg:${messageId}`。分发前查询 `processed_events` 并挡住同键在途重入。学习处理器有业务写库时，在同一事务内写入该键（典型如保存作答或新建专题）；无业务写库时，在处理器成功处理或接收任务后记账。写库尚未成功且处理抛错时保留重投机会。背景命令部分完成时以业务状态恢复，例如 `/now` 复用 `ready`。
- **回调**。取 `data.operator.open_id`、`data.context.open_chat_id`、`data.context.open_message_id`、`data.action.value`。网关使用插件注入的 `cardActionSchema` 安全解析，对非法负载记录 `WARN` 并返回错误 Toast。学习引擎只接收强类型动作，校验 Bot、轨道及目标剧集的归属和有效状态。回调不写入 `processed_events`，旧卡或重复操作均返回明确 Toast。已完成剧集的提交按钮允许恢复反馈，见 §5.3。
- **回包**。3 秒内返回响应。`resp.card` 存在时，返回 `{ toast: resp.toast, card: { type: 'raw', data: resp.card } }`；否则仅返回 Toast 或空响应。LLM、TTS 与长耗时工作由 `ctx.runInBackground` 执行。 [回调接收方式](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)
- **历史课程目录**。`/catalog`、无参 `/topic` 以及「课程目录」「切换专题」在历史单聊打开同一张卡。建轨前的 `openId` / `chatId` 绑定保存在插件进程内，服务重启后首次浏览者重新打开目录。建轨后从轨道读取绑定。回调沿用网关校验与会话归属检查。
- **目录卡动作**。`catalog_topics` 和 `catalog_episodes` 在原卡翻页，每页 6 卷或 10 集，页码超界时钳制。分集卡用原稿字数除以 230 估算分钟数，取一位小数。当前卷按分集序号关联活跃轨道状态。`select_topic` 使用已有换卷事务和在途锁，选择当前卷时保留已有进度，成功换卷后原地更新目录。目录查询与选卷均无需调用模型。

#### 4.1.2 文件与消息 SDK 调用

- 下载用 `client.im.messageResource.get({ path: { message_id: messageId, file_key: fileKey }, params: { type: 'file' } })`，再 `await resp.writeFile(opusPath)`。路径位于调用方传入的 `workDir`，同批消息的文件名互异。读取响应流一次。
- 上传用 `client.im.file.create({ data: { file_type: 'opus', file_name: fileName, duration: durationMs, file: await fs.readFile(opusPath) } })`，成功后取得 `res.data.file_key`。上传和发卡使用同一个 Bot 的 AppID，`duration` 为正整数毫秒。
- 发卡用 `client.im.message.create`，`params.receive_id_type = 'chat_id'`，`data` 包含 `receive_id: chatId`、`msg_type: 'interactive'`、`content: JSON.stringify(card)` 和可选的 `uuid`。成功响应提供 `message_id`。每日自动发送使用确定性 `${botId}-daily-${todayStr}-${kind}-${id}`，其中 `kind` 为 `episode`、`reminder`、`complete`，前两者用剧集 ID，完结用轨道 ID。相同请求在飞书侧有 1 小时防重窗口，应用跨窗口的成功记录使用数据库。 [发送消息 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)

#### 4.1.3 音频卡、盲听折叠与回传

以下 JSON 的 `42` 和 `file_v3_example` 分别换成实际剧集 ID 和 `fileKey`。`audio_id` 采用 `ep_audio_${episodeId}`，首字符为字母且在同卡内唯一。音频时长在 `client.im.file.create` 上传 OPUS 时传入正整数毫秒 `duration`，Card 2.0 的 `audio` 元素不传 `duration` 字段。英语原文用客户端原生 `collapsible_panel`，`expanded: false`，展开由客户端处理。

```json
{
  "schema": "2.0",
  "config": { "update_multi": true, "enable_forward": false },
  "body": {
    "elements": [
      {
        "tag": "audio",
        "audio_id": "ep_audio_42",
        "file_key": "file_v3_example",
        "show_time": true
      },
      {
        "tag": "button",
        "text": { "tag": "plain_text", "content": "提交批改" },
        "type": "primary",
        "behaviors": [
          { "type": "callback", "value": { "action": "submit_review", "episodeId": 42 } }
        ]
      }
    ]
  }
}
```

按钮通过 `behaviors[].value` 发送对象，网关从 `data.action.value` 取出。学习插件的判别联合形状如下，使用整数正 ID。 [飞书卡片交互](https://open.feishu.cn/document/feishu-cards/configuring-card-interactions)

```ts
const LearningCardActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('set_push_time'), minute: z.number().int().min(-1).max(1439) }),
  z.object({ action: z.literal('set_level'), level: z.enum(['L1', 'L2', 'L3', 'L4']) }),
  z.object({ action: z.literal('submit_review'), episodeId: z.number().int().positive() }),
  z.object({ action: z.literal('skip_episode'), episodeId: z.number().int().positive() }),
  z.object({
    action: z.literal('confirm_level_up'),
    trackId: z.number().int().positive(),
    targetLevel: z.enum(['L2', 'L3', 'L4']),
  }),
  z.object({ action: z.literal('catalog_topics'), page: z.number().int().min(1) }),
  z.object({
    action: z.literal('catalog_episodes'),
    topicId: z.string().trim().min(1),
    page: z.number().int().min(1),
  }),
  z.object({ action: z.literal('select_topic'), topicId: z.string().trim().min(1) }),
]);
```

### 4.2 火山豆包 TTS 与 FFmpeg

1. `splitTextIntoTtsChunks(text, maxChars = 240)` 将每段限制在 `maxChars` 个 Unicode 码点、900 个 UTF-8 字节以内。先按句末标点与换行分段并合并相邻短段，再按逗号、顿号、空格拆分过长单句。仍超限的连续串用 `Array.from` 按码点硬切。各级合并同时满足两项上限并保留原文顺序。
2. 每段向 `https://openspeech.bytedance.com/api/v3/tts/unidirectional` 发送 POST 请求，超时 120 秒。请求头包含 `Content-Type: application/json`、`X-Api-Key`、`X-Api-Resource-Id` 和独立 UUID `X-Api-Request-Id`。资源 ID 默认 `seed-tts-2.0`，音色须与资源匹配。`speech_rate` 的协议范围为 `[-50, 100]`，对应 0.5 到 2 倍速。 [豆包语音 V3 HTTP Chunked 单向流式协议](https://docs.volcengine.com/docs/doubao-voice/http-chunked-sse-unidirectional-streaming-v3?lang=zh)

   ```ts
   {
     user: { uid: 'lark-bot' },
     req_params: {
       text: chunk,
       speaker: voice.voiceType,
       audio_params: {
         format: 'mp3',
         sample_rate: 24000,
         speech_rate: Math.round((voice.speedRatio - 1) * 100),
       },
     },
   }
   ```

   HTTP 状态必须为 200，其他状态取消响应体并抛错。响应文本按 NDJSON 逐行解析，跳过空行，每帧须为带数字 `code` 的对象。`code === 0` 时，严格校验并解码非空 Base64 音频，按帧顺序追加字节，跳过 `data` 为 `null` 或缺失的元数据帧。收到 `code === 20000000` 结束帧且拼接音频非空后，写入 `seg-0.mp3` 等分段文件。其他状态码、无效帧、空音频或缺少结束帧均抛错。

3. 用 `node:child_process` 的 `execFile` 和参数数组启动 FFmpeg、ffprobe。下列命令用占位路径表示。拼接清单与各分段在同一目录，使用相对文件名，例如 `file 'seg-0.mp3'`。

   ```bash
   ffmpeg -y -f concat -safe 0 -i <list.txt> -c:a libopus -ar 16000 -ac 1 -b:a 24k -application voip <output.opus>
   ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 <output.opus>
   ffmpeg -y -i <input.opus> -acodec pcm_s16le -ar 16000 -ac 1 <output.wav>
   ```

   `ffprobe` 输出须解析为有限正数秒，乘 1000 四舍五入后为正整数毫秒。OPUS 的探测采样率采用容器/编解码器报告值，门禁验证编码、单声道和时长。反解 WAV 的采样率门禁为 16000 Hz。

4. `audio.ts` 实现并导出 `withTempWorkDir`，在 `os.tmpdir()/lark-bot/<uuid>/` 创建独立目录，外层 `finally` 执行 `await fs.rm(workDir, { recursive: true, force: true })`。生成外层在该作用域内调用 `synthesizeFeishuOpus(text, voice, workDir)` 并等待飞书上传；语音批改外层用同一作用域下载 OPUS、调用 `convertOpusToWav(opusPath, workDir)` 并等待模型听音（含修正重试）。返回路径的子函数不回收目录。

### 4.3 DeepSeek 与 Qwen-Omni

两个 `openai` 客户端使用注入的 Base URL、密钥与模型，设置 `timeout: 120_000`、`maxRetries: 1`。HTTP 传输重试与下述输出修正次数各自独立。

- **DeepSeek**。默认 `deepseek-flash`。Chat Completions 的结构化请求用 `response_format: { type: 'json_object' }`、`max_tokens: 4096`，显式关闭思考模式（`thinking: { type: 'disabled' }`）。System Prompt 包含 `json`，用 `z.toJSONSchema(schema, { io: "input" })` 指定模型返回的原始 JSON 形状并要求顶层单一对象。生成的大纲响应形如 `{ "items": [...] }`，引擎读取 `items` 后写库。自由问答用 `generateText`。历史离线导入另用同一 JSON 对象协议提取学习资料，客户端 `maxRetries: 0`，允许一次输出修正。 [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)
- **Qwen-Omni**。使用支持多段音频与文本组合的模型，例如 `qwen3.5-omni-flash` 或 `qwen3.8-omni-flash`。本项目固定 `stream: true` 和 `modalities: ['text']`，同一条 user 消息中按 `created_at ASC, id ASC` 交错放入 `{ type: 'text', text }` 与 `{ type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,...', format: 'wav' } }`。批改指令及 JSON Schema 随 Prompt 传入，拼接流式 `delta.content` 形成输出，忽略无内容增量。 [百炼 Qwen-Omni](https://www.alibabacloud.com/help/zh/model-studio/qwen-omni)
- **模型输出边界**。在 `llm.ts` 去掉可选首尾 JSON 代码围栏后执行 `schema.parse(JSON.parse(cleaned))`。仅在首次 JSON 解析或 Zod 校验失败时附上原始输出与实际解析/校验错误，做一次修正。重试保留原输入（包括音频部件）且失败直接上抛。模型 Schema 保持可转为 JSON Schema，依赖业务上下文的判定留在相应业务流程。

---

## 5. 领域逻辑与状态边界

### 5.1 FSRS 与补讲

- `fsrs.ts` 用 `createEmptyCard(now)` 实现 `createInitialCard(now)`，用 `fsrs(generatorParameters({ enable_fuzz: true }))` 的 `repeat(card, now)[grade].card` 实现复习。评分 `1..4` 映射 `Rating.Again / Hard / Good / Easy`。仓储往返完整的 v5 Card 参数（含 `learning_steps`）。
- 准备剧集时从同一 `(bot_id, open_id)` 下取 `due_at <= now` 的卡，按 `due_at ASC, id ASC` 排序。历史随身听用 `dueCardKeyPrefix: "lib:"` 隔离旧生成卡，取至多 1 张交给 `assembleEpisode`，到期统计也按此前缀查询。英语陪练取至多 2 张，历史 3 分钟取至多 1 张，各自交给 `buildEpisodePrompt`。`ready` 保存 `due_card_ids_json`，发卡与批改沿用这批 ID。
- 完成复盘时，在同一 SQLite 事务内更新剧集为 `completed`、写 `feedback_json`、调度抽中的旧卡，并将 `new_knowledge_items_json` 和英语 `extraCardsToCreate` 按 `(bot_id, open_id, card_key)` upsert。旧键只更新 `prompt/reference`，保留记忆状态；新键用 `createInitialCard(now)`。批改输出的 `reviewedCardRatings` 只接受 `due_card_ids_json` 白名单中该 Bot 当前用户的卡片，每个卡 ID 计一次，保留首条有效评分并将过滤后的结果写入反馈。跳过或归档未完成剧集时不写入新卡。
- 生成同轨道第 `N` 集时，只查询 `order_index < N` 且 `status = 'completed'` 的剧集，按 `ORDER BY order_index DESC LIMIT 1` 取一条。仅当该集 `needs_remediation = 1` 且 `remediation_note` 非空时，将该说明传入 `previousRemediationNote`，其余情况传 `null`。新的已完成复盘成为后续补讲来源，中间跳过的剧集不改变该来源。

### 5.2 学科内容与评分契约

| 契约 | 历史随身听 | 英语陪练 | 历史 3 分钟 |
|---|---|---|---|
| 建轨 | 按库内卷目写入 `planned` 快照 | `{ items }` 含 10–15 集，`orderIndex` 从 1 连续递增，场景递进 | `{ items }` 含 10–20 集，`orderIndex` 从 1 连续递增，聚焦事件与前置因果 |
| 剧本 | 原稿用于播报，卡片展示离线提取的要点。有补讲时仅在播报与卡片开头加说明。 | 英文朗读稿按档位控制词数、语速与词块数，复用薄弱词块。`displayTranscript` 提供原文、按档位匹配的中文释义或要点及核心词块。 | `scriptText` 目标 800～1200 字。请求 10 段非空文字，按顺序用换行合为一篇，也接受原有整篇字符串。合成后的正文须为 700～1400 字符，过短时反馈实测长度。`displayTranscript` 直接展示原文或要点。 |
| 三问 | 定稿 Q1 复述因果、Q2 追问决策。有到期 `lib:` 卡时 Q3 使用其原题，否则沿用定稿 `defaultQ3`。 | 英文复述、今日词块造句、到期旧卡抽查。无卡时 Step 3 用本集第 3 个核心词块造句。 | Q1 复述主线，Q2 追问决策，Q3 依次选用到期卡、上一集事件或首集反事实。 |
| 新卡与补讲 | 1–2 张定稿知识卡。关键遗漏或偏差用 `needsRemediation` 和 ≤100 字 `remediationNote`。 | 3–5 张核心词块卡（按档位）。典型高频病句可生成 0–2 张额外卡。 | 1–2 张因果知识卡，≤100 字的补讲说明供模型揉入下一集开篇 2–3 句。 |

按作答快照计算 `audioCount`，两种学科均在有音频时调用 `evaluateAudio`，纯文字调用 `generateStructured`。调用前取 `getReviewSchema(audioCount > 0)`。历史两分支可返回同一 Schema。所有 `1..4` 离散评分字段统一使用 `z.literal([1, 2, 3, 4])`，包括 `rating`、`reviewedCardRatings[].rating`、英语 `dimensions.comprehension`、`dimensions.grammar` 和含语音分支的 `dimensions.pronunciation`。英语 Schema 必须有 `dimensions`，纯文字分支的 `pronunciation` 使用 `z.null()`。

引擎按校验后的评分维度确定性计算英语综合分及评级，并写库。

- 含语音：`overallScore = Number(((comprehension + grammar + pronunciation) / 3).toFixed(2))`。
- 纯文字：`overallScore = Number(((comprehension + grammar) / 2).toFixed(2))`，发音分为 `null`，反馈卡省略发音评分。
- 两分支统一使用 `rating = Math.min(4, Math.max(1, Math.round(overallScore))) as 1 | 2 | 3 | 4`。历史综合分使用历史 Schema 的分值，综合档也按同一公式对齐。旧卡各自的 `reviewedCardRatings[].rating` 用于 FSRS 调度。

### 5.3 提交、跳过与反馈恢复

1. 收到文本或语音作答时，依据当前待复盘集写入 `learning_submissions` 并将首条作答推进为 `collecting`。显式 `/ask <问题>` 跳过作答收集，无待复盘集时普通文字视为自由追问。自由追问场景收到纯语音仅回复「自由追问请发送文字（或 `/ask <问题>`）；如需开启新课程请发 `/now`」。
2. `submit_review` 或 `/submit` 同步查验归属、活跃状态与 该用户在 `gradingByUser` 中的批改锁，读取按 `created_at ASC, id ASC` 排序的前 10 条作答 ID。0 条即提示先作答。已有锁时返回「正在批改中，请勿重复提交」。锁定并登记后台任务后立即应答，后台按该 ID 快照原顺序读取；批改期间继续作答提示「正在批改中，请等待反馈返回」，`/skip` 或跳过按钮提示「正在批改中，无法跳过」。后台在 `finally` 释放锁。
3. 批改失败且未落库时保留作答与 `collecting`，用户可再次提交。批改落库成功且 `completed`、`feedback_json` 非空时，原卡提交按钮在校验归属后允许重发同一反馈。 `/submit` 在无当前阻塞集时重发该 Bot 同一绑定用户最近一次已完成反馈。如有更新的阻塞集，原卡提交回明确旧卡提示，`/submit` 处理当前集。旧卡跳过或无效升档只回明确 Toast。
4. 反馈重发在受追踪任务中只发已有反馈卡。发卡在回调应答预算内成功时回 Toast「批改已完成，已重新发送反馈卡片」。发卡较慢时先在 3 秒内回「批改已完成，正在重新发送反馈卡片」，由同一任务继续发卡；失败由 runtime 提示。 `/submit` 用文字回复相同结果。重发不调用模型、不再写 FSRS。
5. `/skip` 仅对当前阻塞集生效，落库为 `skipped` 后立即申请推送下一集。换专题时在同一事务归档旧活跃轨道，并创建新轨道及分集。历史随身听保存本地分集快照，英语陪练和历史 3 分钟在生成大纲成功后写入。批改及生成/发卡在途时拒绝会改变其前提的跳过、换专题或档位操作，返回稍后再试提示。

### 5.4 英语等级与统计

| 档位 | CEFR | 词数 | 语速 | 词块数 | 下一档 |
|---|---|---:|---:|---:|---|
| L1 | A1–A2 | 120–160 | 0.85 | 3 | L2 |
| L2 | A2–B1 | 180–240 | 0.95 | 4 | L3 |
| L3 | B1–B2 | 250–320 | 1.00 | 4 | L4 |
| L4 | B2–C1 | 350–420 | 1.00 | 5 | — |

- `resolveEffectiveLevelSpec` 在 `ease_mode` 下将词数上下限乘 0.8 后四舍五入，语速减 0.10 并保持至少 0.80，词块数照表。
- `recentScores` 是当前英语 Bot 用户、当前 `generated_level`、当前连续档位周期内推送的最近最多 7 条 `completed` 剧集的 `review_score`，按 `completed_at DESC, id DESC` 排列。使用 `pushed_at >= level_started_at` 确认所属周期，换专题继承档位、周期与降压状态；实际切档开启新周期并关闭降压，切回旧档也重新累积。已发旧档的剧集仍可复盘，评分归原生成档位。
- 遗忘率以近 14 天同 Bot 同用户 `completed`、`completed_at >= now - 14 * 86_400_000` 的剧集为样本，遍历 `feedback_json.reviewedCardRatings`，仅统计当集 `due_card_ids_json` 命中的旧卡。计 `reviewCount14d` 和其中 `rating === 1` 的 `lapseCount14d`。样本 <3 时传 `lapseRate14d: null`，否则为两计数之比。
- `evaluateEnglishLevelProgress` 与 `LearningStrategy.evaluateLevelProgress` 都接收 `lapseRate14d: number | null`。非 L4、已有 7 条综合分且均分 ≥3.3、遗忘率非空且 <0.15 时，`suggestLevelUp = true`。降压未启用时需连续 3 次 ≤2.0 才开启；启用后需最新一次 ≥3.0 方才关闭。无新样本维持原降压状态。
- `confirm_level_up` 验证当前活跃轨道、用户、目标确为下一档及当前仍满足升档条件，才应用档位。 `/level` 仅英语接受 L1–L4。实际切档与 `ready → planned` 在同一事务完成，原待发内容、抽卡、音频与档位字段清空。

### 5.5 每日自动推送与手动恢复

`CRON_PUSH` 仅接受 `M H * * *`（分钟 0–59，小时 0–23），默认 `0 8 * * *`，时区固定 `Asia/Shanghai`。该配置提供默认分钟数。每个 Bot 仅注册 `daily_push`（`* * * * *`），与 `onReady` 共用巡检与防重入标志。逐位用户重查当前活跃轨道与上海日期。该用户批改或投递在途、已暂停、尚未到时刻，或本人任一轨道已记录今日推送时跳过。每人独立持有投递锁；等待 `runInBackground("daily_push_user", work)` 完成，失败只记 ERROR 后继续下一位。

`/settings` 和 `/time` 使用本人的活跃或最近轨道。时间按钮和英语档位按钮通过原生 `column_set` 排列，回调在当前会话校验归属后返回 Toast 和更新的卡片。设置推送时间可在批改中完成；切档须本人空闲，重复选择当前档位仅回 Toast。时间和会话变更与入站消息幂等键同事务写入。

- **A · 待复盘**。当有 `pushed` 或 `collecting` 剧集时发防漏听提醒卡，标注当前阻塞集。成功后记当日日期，零 LLM/TTS 调用。
- **B · 可推剧集**。已有 `ready` 则用已上传的 `file_key` 发卡。有 `planned` 时按序选下一条，历史装配快照，英语生成内容，均经过豆包 TTS、OPUS 转码及上传。先写 `ready`、内容、抽卡和新增知识项，再发卡。成功后事务置 `pushed`，写消息 ID、时间及当日自动推送日期。发卡失败时保留 `ready`，补跑或 `/now` 复用音频。
- **C · 专题完结**。既无阻塞集也无待发剧集，发完结卡，汇总本轨道完成集数和来源为本轨道的 FSRS 卡片数。自动发送成功后，同一事务置轨道 `completed` 并记日期。后续巡检仅处理 `active` 轨道。

`/now` 与跳过后的推进共用 B、C 的生成与发送，成功的手动推送不占当日自动额度。有阻塞集时 `/now` 提示先复盘或跳过。手动完结同样置轨道 `completed`；主动创建新专题可随即用 `/now` 听首集。

---

## 6. 生命周期与工程门禁

- 启动时装配配置、SQLite 与插件，注册定时并启动 WS；就绪后调用一次插件 `onReady`。定时触发及业务任务均纳入 `inFlightTasks`，可定位用户的失败按 [AGENTS.md](../AGENTS.md) 提示。
- `SIGINT/SIGTERM` 进入总时限 15 秒的优雅停机。先置 `shuttingDown = true` 拒绝新入站，停止全部 `croner` 并关闭 `WSClient`。再等待已登记的 `inFlightTasks` 落库，执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并关闭 SQLite，正常退出 `process.exit(0)`。超过时限记录 `ERROR` 后非零退出，下次启动从持久化状态恢复；仍有在途写入时不得抢先关闭 SQLite。

## 7. 测试与验收策略

1. **`tests/architecture.test.ts`**。用 TypeScript AST 静态扫描 `src/**`，解析静态导入、转导出、动态导入与类型导入的目标，含相对 `.js` 到源文件的解析及包子路径。依 [架构 §2.1](./02-ARCHITECTURE.md#21-依赖白名单) 检查层级包白名单和跨 Bot 引用。检查 `catch` 子句与 Promise `.catch`，仅保留 AGENTS 授权位置；允许仅释放资源的 `try/finally`。识别 Zod 的 `.parse/.safeParse` 及异步变体调用（含链式或导入 Schema），并允许 `JSON.parse`、`z.toJSONSchema` 与内部 Schema 定义。失败输出文件、行号、规则和修复提示。
2. **`db-and-config.test.ts`**。边界配置、严格 Cron、临时文件库 WAL、共用迁移生成 5 张应用表、部分唯一索引和消息幂等。0001 以轨道 ID 和 Bot 回填旧卡的 open_id，保留卡片 ID 及排期字段，无法归属的旧卡触发整个迁移事务回滚。
3. **`audio-and-ai.test.ts`**。真实 FFmpeg 拼接的 OPUS 验证 `codec_name=opus`、`channels=1`、`durationMs>0`，反解 WAV 验证 `codec_name=pcm_s16le`、`sample_rate=16000`、`channels=1`。验证临时目录消费后清理、三级分段、混合作答顺序、JSON 对象与一次带错修正。
4. **`runtime-and-feishu.test.ts`**。单聊、消息去重时机、非法回传和 raw 响应格式、后台错误隔离、拒绝新入站以及等待已有任务落库。
5. **`fsrs.test.ts`、`engine-fsm.test.ts`**。FSRS 纯函数和内存 SQLite 状态机，覆盖当日三分支、启动与逐分钟巡检、换题后按 Bot 和用户幂等、`ready` 重发、快照和双击、跳过、反馈重发、补讲与记忆写入事务。
6. **`history.test.ts`、`import-history.test.ts`、`english.test.ts`、`history-brief.test.ts`**。覆盖历史分集库与离线导入、英语分级与评分，以及历史短课生成、混合或纯文字复盘、补讲和两个历史 Bot 的同库隔离。
7. **M6 真机验收**。 `pnpm smoke` 用真实环境验证 DeepSeek 对象、豆包合成并转 OPUS、百炼多段 WAV 流式听音及清理。飞书客户端执行 [M6 的 5 步](../PLAN.md#m6--装配与真机验收)。
