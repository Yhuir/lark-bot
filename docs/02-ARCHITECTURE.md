# 顶层架构设计

已启用的飞书 Bot 和调度任务运行在同一 Node.js 进程。外部 I/O 由平台适配器承接，SQLite WAL 持久化学习状态。

## 1. 装配与运行边界

`src/main.ts` 通过配置读取 `HISTORY_LIBRARY_PATH`，按文件名排序读取目录顶层的 `.json` 文件，由 `loadHistoryLibraryFromEntries` 校验并注入历史随身听。空库时记录 WARN 并继续装配，已有文件校验失败时在打开数据库前退出。

单个 `PlatformRuntime` 持有数据库和平台服务，注册历史随身听（`history`）、英语陪练（`english`），以及填齐独立飞书凭证时的历史 3 分钟（`history-brief`）。各插件启动自己的 `WSClient`，学习轨道、剧集进度和 FSRS 以现有的 `bot_id` 隔离，用户数据进一步按 `open_id` 区分。启用第三个 Bot 复用现有 SQLite 表结构。

```mermaid
flowchart TB
    Main["main.ts · 装配与配置注入"]
    subgraph L3["Layer 3 · 独立 Bot 插件"]
        History["历史策略与插件装配"]
        English["英语策略与插件装配"]
        HistoryBrief["历史 3 分钟策略与插件装配（可选）"]
    end
    subgraph L2["Layer 2 · 学习能力包"]
        Learn["学习引擎 · 仓储 · 学习卡片 · FSRS"]
    end
    subgraph L1["Layer 1 · 平台"]
        Runtime["生命周期 · 事件分发 · 定时"]
        Feishu["飞书网关 · 单 Bot WSClient · 音频与卡片"]
        AI["AI 与音频 · 文本、听音、TTS 与 FFmpeg"]
        DB["SQLite WAL · 迁移执行器 · 消息幂等"]
    end
    Main --> History
    Main --> English
    Main --> HistoryBrief
    Main --> Runtime
    History --> Learn
    English --> Learn
    HistoryBrief --> Learn
    Learn --> Runtime
    Learn --> AI
    Learn --> DB
    Runtime --> Feishu
```

## 2. 三层插件化

### 2.1 依赖白名单

| 层级 | 允许依赖 | 禁止依赖 |
|---|---|---|
| `src/platform/**` | 本层、Node 标准库、`@larksuiteoapi/node-sdk`、`openai`、`better-sqlite3`、`drizzle-orm`、`croner`、`pino`、`zod` | `src/config.ts`、`src/capabilities/**`、`src/bots/**` |
| `src/capabilities/learning/**` | 本模块、`src/platform/**` 的公开契约、`drizzle-orm`、`ts-fsrs`、`zod` | `src/config.ts`、`src/bots/**`、飞书 SDK 或原始 WebSocket 帧 |
| `src/bots/<name>/**` | 本插件、`src/platform/**` 与 `src/capabilities/learning/**` 的公开契约、`zod` | 其他 Bot；学科策略和升降级函数中的网络或数据库 I/O |

`platform/db.ts` 持有连接、迁移执行器和 `processed_events`。学习层定义和访问其余四张表，Drizzle Kit 从两处表定义生成统一迁移。依赖方向由 M1 的 `tests/architecture.test.ts` 检查。

## 3. 模块职责

| 模块 | 输入与输出 |
|---|---|
| `platform/plugin.ts`、`runtime.ts` | 定义公开插件契约，分发生命周期和标准化事件。追踪在途业务，停机时先关闭入站再等待落库。 |
| `platform/feishu/` | 从飞书消息和回调提取标准化负载，应用插件注入的 `cardActionSchema`，提供音频上传下载、发卡和回调报文包装。 |
| `platform/ai/` | 根据 Prompt 与 Schema 返回业务类型，负责火山分段合成和 FFmpeg 转码。外层用 `withTempWorkDir` 保持文件可用，直到上传或听音完成。 |
| `platform/scheduler.ts` | 按插件声明注册 `Asia/Shanghai` 定时任务，负责启停和定时入口异常隔离。 |
| `capabilities/learning/` | 编排状态机、绑定归属、命令、批改与补跑，维护仓储、FSRS 和学习卡片。 |
| `bots/history/` | 校验分集库、选择卷目、装配待播原稿与复盘题，提供历史批改和问答。 |
| `bots/english/` | 提供英语大纲与短文生成、复盘和问答契约，以及音色和升降级算法。 |
| `bots/history-brief/` | 提供历史因果大纲、短课剧本、复盘和自由追问契约。 |

`LearningStrategy` 以 `contentMode` 区分内容来源。英语陪练和历史 3 分钟使用 `generated`，建轨时生成大纲，投递时生成剧本与练习。历史随身听使用 `library`，选卷时把该卷的原稿、要点、三问及新卡随 `planned` 剧集存为 SQLite 快照，投递时读取快照。分集库重新加载后，新选卷使用更新后的内容，已建轨继续使用其快照。

## 4. 状态机与时序

### 4.1 剧集

```mermaid
stateDiagram-v2
    [*] --> planned: 建轨写入生成的大纲或历史分集快照
    planned --> ready: 装配剧集并上传 OPUS
    ready --> pushed: 音频卡发送成功
    ready --> planned: 英语切档后重置尚未发出的剧集
    pushed --> collecting: 收到首条作答
    collecting --> collecting: 补充作答或批改失败后重试
    collecting --> completed: 批改与 FSRS 同事务落库
    pushed --> skipped: 用户跳过
    collecting --> skipped: 未在批改时跳过
    completed --> [*]
    skipped --> [*]
```

切换专题仅归档本人的旧活跃轨道，已完成记录和卡片保留。防漏听只针对当前活跃轨道。已完成复盘的反馈可按库内结果重发。

### 4.2 每日按用户推送与断点恢复

每个 Bot 的启动巡检和每分钟定时任务共用一个巡检锁。逐人串行处理时重新读取轨道和上海时间，生成、发送和批改锁按用户独立。单人失败由 runtime 记录 ERROR 后继续下一位，下一轮可重试。历史库为空时跳过历史巡检。

在 `planned → ready` 阶段，历史选取至多一张到期的 `lib:` 卡，用卡片原题替换 Q3。引擎读取同轨道当前集之前序号最大的已完成复盘。该复盘标记需要补讲且有非空 `remediationNote` 时，历史策略将它放在播报正文之前，并在展示要点中标记。库快照中的正文也用于文字追问和批改。

```mermaid
sequenceDiagram
    participant Cron as 定时或巡检
    participant Engine as 学习引擎
    participant DB as SQLite
    participant AI as 平台 AI
    participant Feishu as 飞书网关
    Cron->>Engine: 就绪或触发每分钟巡检
    Engine->>DB: 逐人查当前轨道、推送设置及本人各轨道当日记录
    alt 忙碌、无活跃轨道、已暂停、尚未到点或当日已推
        Engine-->>Cron: 跳过该用户
    else 有待复盘剧集
        Engine->>Feishu: 发送提醒卡
        Engine->>DB: 成功后登记当日推送
    else 有 ready 或 planned 剧集
        opt 无 ready 且有 planned
            Engine->>DB: 查询到期卡及最近已完成复盘的补讲
            alt generated · 英语陪练 / 历史 3 分钟
                Engine->>DB: 查询大纲和前两集摘要
                Engine->>AI: 生成结构化剧本
            else library · 历史
                Engine->>DB: 读取建轨时保存的剧集快照
                Note over Engine: 组装补讲、原稿与 Q3
            end
            Note over Engine,Feishu: 外层 withTempWorkDir 覆盖合成、转码与上传
            Engine->>AI: 分段合成并转 OPUS
            Engine->>Feishu: 上传 OPUS 并取得 file_key
            Engine->>DB: 保存 ready、时长、抽卡 ID 与待入库知识点
        end
        Engine->>Feishu: 从 ready 发音频卡，自动发送使用确定性 uuid
        alt 发卡成功
            Engine->>DB: 同事务置 pushed、记录卡片 ID 及自动推送日期
        else 发卡失败
            Note over Engine,DB: 保留 ready，补跑或 /now 复用 file_key
        end
    else 剧集耗尽
        Engine->>Feishu: 发送专题完结卡
        Engine->>DB: 同事务置轨道 completed 并登记当日推送
    end
```

### 4.3 分条作答、即时响应与后台批改

```mermaid
sequenceDiagram
    participant User as 飞书用户
    participant GW as 飞书网关
    participant Engine as 学习引擎
    participant DB as SQLite
    participant AI as 平台 AI
    User->>GW: 发送语音或文字
    GW->>Engine: 单聊校验、标准化并分发
    Engine->>DB: 校验绑定归属，事务写作答与消息去重键
    User->>GW: 点击提交批改
    GW->>Engine: 传入单点校验后的 submit_review
    Engine->>DB: 校验状态与归属，锁定最早 10 条作答 ID
    Engine-->>GW: 3 秒内响应，后台任务纳入在途追踪
    alt 批次含语音
        Note over Engine,AI: 外层 withTempWorkDir 持有 OPUS 与 WAV 直至听音返回
        Engine->>GW: 按消息 ID 和 file_key 下载 OPUS
        Engine->>AI: 转 WAV，按作答顺序交错送入文字和语音
        AI-->>Engine: Qwen-Omni 流式输出，英语含发音分
    else 批次纯文字
        Engine->>AI: DeepSeek 批改
        AI-->>Engine: 英语发音分为 null
    end
    Engine->>DB: 同事务落库 feedback、FSRS、completed 与档位判定
    Engine->>GW: 发送反馈，失败后可从 feedback 重发
```

## 5. 技术取舍

- Node.js、TypeScript 和飞书官方 SDK 承载长连接。V1 用户操作由单聊、命令与卡片提供。
- SQLite WAL 与 Drizzle 支持本地事务、统一迁移与 Studio 查库。运行态日志使用 `pino`。
- DeepSeek 用于英语陪练与历史 3 分钟的内容生成、各 Bot 的文字批改与问答，以及历史离线导入时的学习资料提取。百炼负责听音批改，火山豆包合成音频，FFmpeg 负责拼接与转码。
- 新学习 Bot 提供自己的 `LearningStrategy` 并在装配入口注册。非学习 Bot 可直接实现 `FeishuBotPlugin`。
