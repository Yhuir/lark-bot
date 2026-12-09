# PLAN.md — 自治开发里程碑与门禁账本

> **编排模式**：T3 Code 跨引擎总控（Antigravity 总控 + 独立 Review / Codex `gpt-6.2-sol` 执行）  
> **推进规则**：默认单线推进（M1 → M2 → M3 → M6）；**M4 与 M5 满足全部 4 条并行门槛，在 M3 锁死 `LearningStrategy` 契约后启用双 Worktree 真并行开发**。

---

## 里程碑总览

- [ ] **M1**：工程骨架、入口配置契约与 SQLite WAL 存储底座
- [ ] **M2**：`platform/` 外部适配器层（AI / 豆包分段 TTS / FFmpeg 双向转码 / 飞书网关 / 调度与优雅启停）
- [ ] **M3**：`capabilities/learning/` 学习闭环核心引擎（仓储 / FSRS / Card 2.0 / 斜杠命令 / 状态机与防漏听）
- [ ] **M4** *(与 M5 双 Worktree 并行)*：`bots/history/` 历史随身听策略插件
- [ ] **M5** *(与 M4 双 Worktree 并行)*：`bots/english/` 英语陪练策略插件（L1–L4 + 迟滞降压 + 原生纠音）
- [ ] **M6**：统一入口装配、休眠补跑巡检、真机冒烟脚本与全量构建收口

---

## 各节点范围白名单与确定性验收门禁

### M1：工程骨架、入口配置契约与 SQLite WAL 存储底座
- **依赖**：无（起始节点）
- **文件白名单**：
  - `package.json`（含 `zod@^4`, `pnpm.onlyBuiltDependencies: ["better-sqlite3"]`）、`tsconfig.json`、`drizzle.config.ts`、`.gitignore`、`.env.example`
  - `src/config.ts`、`src/platform/logger.ts`、`src/platform/db.ts`、`src/capabilities/learning/schema.ts`、`drizzle/**`
  - `tests/platform/db-and-config.test.ts`
- **确定性门禁**：
  - `pnpm typecheck && pnpm test` 全绿；验证 `.env` 缺失必填项时快速报错、SQLite WAL PRAGMA 生效、5 张表迁移成功、`learning_tracks` 部分唯一索引（单 `bot_id` 仅 1 条 `active`）与 `processed_events` 幂等去重生效。

### M2：`platform/` 外部适配器层
- **依赖**：M1
- **文件白名单**：
  - `src/platform/plugin.ts`、`src/platform/runtime.ts`、`src/platform/scheduler.ts`
  - `src/platform/ai/types.ts`、`src/platform/ai/audio.ts`、`src/platform/ai/tts.ts`、`src/platform/ai/llm.ts`
  - `src/platform/feishu/client.ts`、`src/platform/feishu/media.ts`、`src/platform/feishu/cards.ts`
  - `tests/platform/audio-and-ai.test.ts`、`tests/platform/runtime-and-feishu.test.ts`
- **确定性门禁**：
  - `pnpm typecheck && pnpm test` 全绿；含**真实本机 FFmpeg 测试**（合成正弦测试音 → 多段 `concat` 转 16kHz 单声道 OPUS + `ffprobe` 毫秒时长提取 → 反向转 16kHz WAV → 验证临时文件零残留）、火山 TTS ≤240 字按句切分单测、DeepSeek/Qwen-Omni JSON 提取与单次校验重试单测、优雅关闭等待 `inFlightTasks` 单测。

### M3：`capabilities/learning/` 学习闭环核心引擎
- **依赖**：M2（本节点完成后即锁死 `LearningStrategy` 共享契约）
- **文件白名单**：
  - `src/capabilities/learning/strategy.ts`、`src/capabilities/learning/fsrs.ts`、`src/capabilities/learning/repository.ts`
  - `src/capabilities/learning/cards.ts`、`src/capabilities/learning/commands.ts`、`src/capabilities/learning/engine.ts`
  - `tests/learning/fsrs.test.ts`、`tests/learning/engine-fsm.test.ts`
- **确定性门禁**：
  - `pnpm typecheck && pnpm test` 全绿；基于内存 SQLite + Stub AI/Feishu 跑通完整状态机闭环：首次消息零配置绑定 → `/topic` 生成大纲 → 07:55 预生成 → 08:00 推送 → 多条语音聚合收集 → 防双击并发锁 + 异步批改 + FSRS 更新 → 次日未复盘防漏听暂停与提醒卡 → `/skip` 跳过推进 → 大纲耗尽完结卡 → 同一自然日 `last_daily_push_date` 幂等补跑。

### M4：`bots/history/` 历史随身听插件 *(Worktree A，与 M5 并行)*
- **依赖**：M3
- **文件白名单**：`src/bots/history/**`、`tests/bots/history.test.ts`
- **确定性门禁**：`pnpm typecheck && pnpm test` 全绿；验证 10–20 集因果大纲 Prompt/Schema、800–1200 字单核心事件与次日补讲注入、Q3 优先抽取到期 FSRS 历史节点、接入 `LearningEngine` 端到端闭环。

### M5：`bots/english/` 英语陪练插件 *(Worktree B，与 M4 并行)*
- **依赖**：M3
- **文件白名单**：`src/bots/english/**`、`tests/bots/english.test.ts`
- **确定性门禁**：`pnpm typecheck && pnpm test` 全绿；验证 L1–L4 词数/语速/词块配置、盲听默认折叠、`ease_mode` 连续 3 次 ≤2.0 开启与 ≥3.0 迟滞解除、近 7 次 ≥3.3 且 14 天遗忘率 <15% 升档建议与 `confirm_level_up` 生效、原生音频 3 维纠音与高频病句入库 FSRS。

### M6：统一入口装配、真机冒烟脚本与全量收口
- **依赖**：M4 + M5 合并完成
- **文件白名单**：`src/main.ts`、`scripts/smoke.ts`、`package.json`（如仅需补充 `smoke` script）
- **确定性门禁**：
  - `pnpm typecheck && pnpm test && pnpm build` 全绿，`dist/main.js` 产物干净生成；
  - 用户填入真实 `.env` 后执行 `pnpm smoke`，实测 DeepSeek 结构化输出、火山豆包分段 TTS 转 OPUS、阿里云百炼 `Qwen-Omni` 流式 WAV 听音三项外部链路真实连通。
