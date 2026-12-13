# 自治开发里程碑与门禁账本

按 **M1 → M2 → M3 → M4 → M5 → M6** 严格串行。每个里程碑通过门禁和独立 Review 后，本地提交并登记账本，再开下一个干净线程。仅 M2 内部使用双 Worktree。实现文件以各节点白名单为准，本文件用于交接登记。

M1–M6 共用命令 `pnpm typecheck && pnpm test`，均须退出 0。`git status --short` 在交接前须确认仅含授权成果，提交后工作树干净。

## M1 · 工程骨架、配置、SQLite WAL

- 文件白名单为 `package.json`、`pnpm-lock.yaml`、`tsconfig.json`、`tsconfig.build.json`、`drizzle.config.ts`、`.gitignore`、`.env.example`、`src/config.ts`、`src/platform/{logger,db}.ts`、`src/capabilities/learning/schema.ts`、`scripts/db-migrate.ts`、`drizzle/**`、`tests/platform/db-and-config.test.ts`、`tests/architecture.test.ts`。
- 门禁覆盖必填环境变量、非法每日 Cron、**临时文件 SQLite** 的 `PRAGMA journal_mode = wal`、共用迁移源生成 5 张应用表、单活跃轨道索引、消息幂等与架构规则。测试结束清理临时目录。

## M2 · 平台外部适配器

并行条件集中在 M2：共享接口可先冻结，文件白名单互斥，各组有独立测试，集成可一次完成。两个 Worktree 从同一 M2.0 基线创建，各自隔离依赖工作目录、临时库和音频产物。

| 阶段 | 文件白名单与交接 |
|---|---|
| M2.0 | 串行锁定 `src/platform/plugin.ts`、`src/platform/ai/types.ts`，作为两组共同基线 |
| WT-2A | `src/platform/ai/{audio,tts,llm}.ts`、`tests/platform/audio-and-ai.test.ts` |
| WT-2B | `src/platform/feishu/{client,media,cards}.ts`、`src/platform/{runtime,scheduler}.ts`、`tests/platform/runtime-and-feishu.test.ts` |
| M2.5 | 合并两组成果，串行运行全量门禁，清理两个 Worktree，做 **1 次联合独立 Review** |

- 真实本机 FFmpeg 合成短段并拼接，`ffprobe` 断言 OPUS 的 `codec_name=opus`、`channels=1`、`durationMs>0`，反解 WAV 的 `codec_name=pcm_s16le`、`sample_rate=16000`、`channels=1`。上传或听音消费前文件可读，外层作用域成功与抛错后目录均清除。
- 离线验证 TTS Unicode 长串与 UTF-8 上限、LLM 单次带错重试、飞书入站和回调协议、顶层异常隔离、停机先停入站再等后台落库。

## M3 · 学习闭环引擎

- 文件白名单为 `src/capabilities/learning/{strategy,fsrs,repository,cards,commands,engine}.ts`、`tests/learning/{fsrs,engine-fsm}.test.ts`。交接时锁定 `LearningStrategy`。
- 用内存 SQLite 和 AI/飞书替身验证首次绑定、专题、08:00 单阶段生成即推、防漏听、启动与定时补跑、按上海自然日幂等和完结状态。断开发卡后从同一 `ready` 复用 `file_key`，断开反馈后重发已落库结果。验证越权旧卡、提交批次快照及防双击、跳过与补讲顺延、FSRS 完成事务和到期卡白名单。

## M4 · 历史随身听

- 文件白名单为 `src/bots/history/**`、`tests/bots/history.test.ts`。
- 验证 10–20 集对象大纲、单事件目标 800–1200 字与 Schema 容差、最后一集收束、三问抽卡与无卡分支、补讲与引擎集成。

## M5 · 英语陪练

- 文件白名单为 `src/bots/english/**`、`tests/bots/english.test.ts`。
- 验证 10–15 集、L1–L4、盲听折叠、文字与语音不同评分 Schema、迟滞降压、当前档位 7 次窗口、14 天样本门槛及确认升档、FSRS 集成。

## M6 · 装配与真机验收

- 文件白名单为 `src/main.ts`、`scripts/smoke.ts`、`package.json`（仅补 `smoke`）。
- **Stage A · 构建及外部 API**。运行 `pnpm typecheck && pnpm test && pnpm build`，确认生成 `dist/main.js`。用真实 `.env` 运行 `pnpm smoke`，覆盖 DeepSeek 对象输出、豆包分段合成与 OPUS、百炼流式多音频 WAV 和临时清理。
- **Stage B · 飞书客户端**。Stage A 通过后，在飞书 V7.49+ 按下列 5 步记录实际结果。真实凭证或客户端不可用时相应阶段仍待验收。

1. 启动双 Bot，对两个 Bot 分别单聊 `/start`，确认绑定和双长连接，重连重投同一消息仅处理一次。
2. 分别 `/topic`、`/now`，验证大纲集数、卡片 OPUS 播放、英语原文默认折叠且可展开。
3. 发语音、文字、语音，点【提交批改】，3 秒内收到 Toast，随后验证反馈与 FSRS；英语另完成一次纯文字复盘，确认无发音分。
4. 保留未复盘剧集，触发下一日定时或补跑，验证提醒卡与零生成调用，点【跳过】后验证下一集推进。
5. 按[恢复演练](./docs/04-SETUP-AND-OPERATIONS.md#8-恢复演练)验证发卡断点、反馈重发与音频临时目录回收。

## T1 · 多用户隔离与飞书原生设置

- 基线 `bf22fda`。同 Bot 按 openId 隔离活跃轨道、批改与投递锁、记忆和成绩。启动及每分钟巡检按用户设置推送，失败可逐人重试。
- 保留五张业务表。迁移 0001 从旧轨道回填 FSRS 归属，原卡 ID 与复习状态保留，孤儿卡触发事务回滚。
- 飞书入口包括 `/help`、`/time` 和 `/settings`。[运维指南 §2.4](./docs/04-SETUP-AND-OPERATIONS.md#24-飞书机器人自定义菜单配置清单)列出双 Bot 菜单配置。
- 本轮本地验收为 `pnpm typecheck && pnpm test && pnpm build`，覆盖旧库迁移、跨用户并发、推送故障隔离、英语评分、卡片回调与后台任务契约。

## 里程碑执行交接账本（Execution Ledger）

| 里程碑 | 状态 | 交接记录 |
|---|---|---|
| M0 | 已收口 | 七份规范定稿 |
| M1 | 已收口 | 实现提交 `e9c6609`、R1 定点修复 `72e211e`；`pnpm install --frozen-lockfile`、`pnpm typecheck && pnpm test`（9/9）、`pnpm build`、`pnpm db:generate` 与临时库 `pnpm db:migrate`（WAL + 5 表）全绿；独立 Review R1 发现 2 项契约缺口（移除 `SQLITE_DB_PATH` 别名、通用化 `level/generatedLevel` 列类型），修复后核验放行（免 R2）；未决项：无 |
| M2 | 已收口 | M2.0 契约 `f01debf`、WT-2A `5a93174`、WT-2B `2a5c9aa`、M2.5 合并 `2207f92`、R1 定点修复 `93978f0`；`pnpm typecheck && pnpm test`（32/32，含真实本机 FFmpeg MP3→OPUS→WAV 往返与临时文件 SQLite 停机落库）、`pnpm build` 全绿，两个临时 Worktree 与分支已清理；独立 Review R1 确认 `spec_passed: true` 并发现 2 项生产缺陷（静默飞书 REST SDK logger 防 `app_secret` 明文泄漏、过滤 TTS 边界纯空白分片），修复后核验放行（免 R2）；未决项：无（真机 API/飞书联调按计划留待 M6） |
| M3 | 已收口 | 实现提交 `7182f61`、R1 定点修复 `ae9d9df`；`pnpm typecheck && pnpm test`（53/53，含架构门禁、M1/M2 回归与 21 个 M3 FSRS/状态机测试）、`pnpm build` 全绿；已锁定 `LearningStrategy` 契约；独立 Review R1 发现 2 项契约缺口（非绑定来信记录 `WARN` 后静默忽略、未绑定先校验非法斜杠命令不建轨），修复后总控核验 diff 与全量门禁放行（免 R2）；未决项：无 |
| M4 | 已收口 | 实现提交 `63faff6`；`pnpm typecheck && pnpm test`（60/60，含架构门禁、M1–M3 回归与 7 项 M4 Schema/Prompt/引擎集成测试）、`pnpm build` 全绿；独立 Review R1 裁决 `SHIP`（`spec_passed: true`，`must_fix: []`，`notes: []`）；未决项：无 |
| M5 | 已收口 | 实现提交 `476bda4`；`pnpm typecheck && pnpm test`（68/68，含架构门禁、M1–M4 回归与 8 项 M5 L1–L4 算法/Schema/Prompt/盲听/FSRS/升降档集成测试）、`pnpm build` 全绿；独立 Review R1 裁决 `SHIP`（`spec_passed: true`，`must_fix: []`，`notes: []`）；未决项：无 |
| M6 | 待真机验收 | 实现提交 `b875486`；`pnpm typecheck && pnpm test`（68/68，含架构门禁覆盖 `src/main.ts`）、`pnpm build`（生成 `dist/main.js`）与缺凭证入口快速失败校验全绿；独立 Review R1 裁决 `SHIP_WITH_NOTES`（`spec_passed: true`，`must_fix: []`，附 1 条 `scripts/smoke.ts` 错误信息脱敏收口备注）；未决项：当前环境无真实 `.env`，Stage A 外部 API 冒烟（`pnpm smoke`）与 Stage B 飞书 V7.49+ 客户端 5 步验收待配置真实凭证后执行 |

每次交接补记实现提交 SHA、命令结果、Review 结论与未决项。

## 历史本地分集库改版 · Windows 私有数据同步

- 基线 `bf9e7db` 已实现历史 `library` 策略、离线导入、建轨快照和 `lib:` 到期卡隔离。英语使用 `generated` 策略。
- 本轮更新 `scripts/deploy-{remote.sh,win.ps1}`、`README.md`、`PLAN.md`、`docs/01-PRD.md` 至 `docs/04-SETUP-AND-OPERATIONS.md`。代码通过 Git bundle 部署，私有分集库由 `--sync-history-library` 选项通过独立 SCP 传输。运维步骤见 [离线导入与 Windows 同步](./docs/04-SETUP-AND-OPERATIONS.md#53-历史分集库离线导入与-windows-同步)。

### 验收清单

- 本地部署入口通过 `bash -n scripts/deploy-remote.sh`，`scripts/deploy-remote.sh --help` 显示同步与路径参数。
- `pnpm typecheck`、`pnpm test`、`pnpm build` 通过，测试覆盖历史格式校验、导入、快照和抽卡，以及双 Bot 学习流程回归。
- Windows 实机待验收。空库部署打印提示并通过双 Bot `ws client ready`，同步后显示 JSON 数量，库外文件保留，历史 `/topic` 可查看同步后的卷目。
