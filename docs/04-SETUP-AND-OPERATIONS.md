# 环境配置、飞书应用搭建与运维指南

> **文档版本**：v1.1  
> **目标**：指导开发者从零完成本地/服务器环境准备、飞书双 Bot 配置、国内 AI/TTS 密钥申请、零代码数据查看与 7×24 稳定运行。

---

## 1. 前置运行环境

| 依赖 | 最低版本 | 检查命令 | macOS 安装 / 启用参考 |
|---|---|---|---|
| **Node.js** | `22.x LTS` 或以上 | `node -v` | `brew install node@22`（Node 22/24/26 均支持） |
| **pnpm** | `9.x` / `10.x` | `pnpm -v` | `corepack enable pnpm`（Node 自带 Corepack 一键启用） |
| **FFmpeg**（含 `ffprobe`） | `6.x` 或以上 | `ffmpeg -version && ffprobe -version` | `brew install ffmpeg` |
| **飞书客户端** | `V7.49` 或以上 | 飞书「关于」页面查看 | 升级至最新版（Card 2.0 音频组件与折叠面板硬要求） |

> 需确认 FFmpeg 内置 `libopus` 编码器：`ffmpeg -encoders 2>/dev/null | grep libopus` 应有输出。

---

## 2. 飞书开放平台双 Bot 配置清单

在 [飞书开放平台](https://open.feishu.cn/app) 分别创建 **2 个企业自建应用**（无需公网服务器，全程采用**长连接模式**）：
- 应用 1：**历史随身听**（对应 `HISTORY_FEISHU_*`）
- 应用 2：**英语陪练**（对应 `ENGLISH_FEISHU_*`）

两个应用的配置步骤**完全一致**，请逐项核对：

### 2.1 开启机器人能力
1. 进入应用后台 → **添加应用能力** → 添加 **机器人**。
2. 记录「凭证与基础信息」中的 **`App ID`** 与 **`App Secret`**。

### 2.2 权限管理（开通以下最小必要权限）
在「权限管理」搜索并批量开通：
- `im:message`（获取与发送单聊、群组消息）
- `im:message.p2p_msg:readonly`（读取用户发给机器人的单聊消息）
- `im:message:send_as_bot`（以应用身份发消息）
- `im:resource`（获取与上传图片或文件资源，**上传 OPUS 与下载用户语音必选**）

### 2.3 事件与回调配置（关键）
> **提示**：选择长连接模式保存时，飞书平台会校验客户端是否已建立过一次连接，因此在本地填好 `.env` 并启动程序后再点击「保存」长连接配置最顺畅。

1. **事件配置 → 订阅方式**：选择 **「使用长连接接收事件」**。
2. **添加事件**：勾选 **`接收消息 v2.0` (`im.message.receive_v1`)**。
3. **回调配置 → 订阅方式**：选择 **「使用长连接接收回调」**。
4. **添加回调**：勾选 **`卡片回传交互` (`card.action.trigger`)**。

### 2.4 版本管理与发布
1. 创建版本（如 `1.0.0`），设置可用范围为自己（或目标测试范围）。
2. 提交发布并审批通过后，即可在飞书搜索框找到两个机器人发起单聊，发送 `/start` 自动完成 `chat_id` 绑定。

---

## 3. 国内 AI 与语音服务账号准备

| 服务 | 用途 | 申请与关键配置提示 |
|---|---|---|
| **DeepSeek 开放平台** | 历史/英语大纲、每日剧本、纯文本批改与自由追问 | 获取 `API Key`；Base URL 为 `https://api.deepseek.com`；模型推荐 `deepseek-chat`。 |
| **阿里云百炼（DashScope）** | `Qwen-Omni` 原生音频直听批改（英语纠音 + 历史语音复盘） | 开通对应地域（如北京）API Key；**Base URL 必须与 API Key 所属地域一致**（如 `https://dashscope.aliyuncs.com/compatible-mode/v1` 或带 WorkspaceId 的地域兼容域名）；模型推荐 `qwen3.5-omni-flash` / `qwen3.8-omni-flash`。 |
| **火山引擎语音技术（豆包 TTS）** | 中文说书与英文自然音色合成（V1 唯一 TTS 实现） | 控制台创建语音合成应用，获取 `AppID`、`Access Token`、`Cluster`（默认 `volcano_tts`）与选定中英文 `voice_type`。 |

---

## 4. 环境变量契约模板（`.env.example`）

所有环境变量在启动时经 `src/config.ts` 的 `Zod` Schema 严格校验（字段命名与全仓代码 100% 一致），缺少必填项立即快速失败并给出明确字段报错：

```env
# === 基础运行配置 ===
NODE_ENV=production
LOG_LEVEL=info
TZ=Asia/Shanghai
DATABASE_PATH=./data/lark-bot.db

# === 每日定时任务（24小时制 Cron，默认 Asia/Shanghai 时区）===
CRON_PREPARE=55 7 * * *
CRON_PUSH=0 8 * * *

# === 飞书 Bot #1：历史随身听 ===
HISTORY_FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxx
HISTORY_FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# === 飞书 Bot #2：英语陪练 ===
ENGLISH_FEISHU_APP_ID=cli_yyyyyyyyyyyyyyyy
ENGLISH_FEISHU_APP_SECRET=yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy

# === 文本大模型（DeepSeek，OpenAI 兼容 json_object 协议）===
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=sk-xxxxxxxxxxxxxxxx
LLM_MODEL=deepseek-chat

# === 原生音频多模态模型（阿里云百炼 Qwen-Omni，强制 stream=true）===
OMNI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
OMNI_API_KEY=sk-xxxxxxxxxxxxxxxx
OMNI_MODEL=qwen3.5-omni-flash

# === 火山引擎豆包 TTS（V1 唯一 TTS 实现）===
VOLC_TTS_APP_ID=xxxxxxxxxx
VOLC_TTS_ACCESS_TOKEN=xxxxxxxxxxxxxxxx
VOLC_TTS_CLUSTER=volcano_tts
HISTORY_TTS_VOICE=zh_male_jingqiang_moon_bigtts
ENGLISH_TTS_VOICE=en_female_amanda_mars_bigtts
```

> **安全提醒**：真实 `.env` 必须加入 `.gitignore`，严禁提交至 Git 仓库。

---

## 5. 本地开发、真机冒烟与零代码数据管理

### 5.1 标准脚本命令（`package.json` scripts）

```bash
# 安装依赖（package.json 已声明 pnpm.onlyBuiltDependencies 允许编译 better-sqlite3）
pnpm install

# 执行数据库结构迁移（首次启动及更新 Schema 后）
pnpm db:migrate

# 类型检查与核心纯函数 / 状态机单元测试（离线零外部 API 依赖）
pnpm typecheck && pnpm test

# 真机外部 API 连通性冒烟校验（需配置真实 .env，实测 DeepSeek + 豆包分段 TTS 转 OPUS + Qwen-Omni 听音）
pnpm smoke

# 开发模式运行（TypeScript 热启动）
pnpm dev

# 生产构建与启动
pnpm build && pnpm start

# 打开零代码数据库可视化后台（替代自研管理后台页面）
pnpm db:studio
```

### 5.2 使用 Drizzle Studio 查看与微调数据
无需开发任何 Web 管理界面，在本地运行 `pnpm db:studio`（底层调用 `drizzle-kit studio`），即可在浏览器中直接浏览与编辑 `learning_tracks`、`learning_episodes`、`learning_submissions`、`learning_fsrs_cards` 等全部表记录。

---

## 6. 生产部署与数据备份

### 6.1 单进程 7×24 托管（轻量云服务器 / 常开 Mac）
由于系统为单进程模块化单体（内存约 60–120 MB，无外部数据库容器），最简且最稳的托管方式为 `systemd`（Linux）或 `pm2`：

```ini
# /etc/systemd/system/lark-bot.service
[Unit]
Description=Lark Multi-Bot Platform (History & English Learning Agents)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/lark-bot
EnvironmentFile=/opt/lark-bot/.env
ExecStart=/usr/bin/node dist/main.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

> `TimeoutStopSec=20` 略大于应用内 15 秒优雅关闭上限，确保重启服务时正在进行的批改与 WAL Checkpoint 完整落盘。

### 6.2 SQLite WAL 安全备份
因启用了 WAL 模式，直接 `cp lark-bot.db` 可能漏掉 `-wal` 日志文件。推荐使用 SQLite 官方在线备份命令，每天 1 条 cron 即可实现无锁热备：

```bash
sqlite3 /opt/lark-bot/data/lark-bot.db ".backup '/opt/backups/lark-bot-$(date +%F).db'"
```

---

## 7. 常见故障与错误码速查表

| 现象 / 错误码 | 根本原因 | 解决方案 |
|---|---|---|
| 飞书发卡报错 `300220` (`audio elem don't support forward`) | Card JSON 2.0 包含 `audio` 组件但未禁用转发 | 检查卡片根节点 `config.enable_forward` 是否显式设为 `false` |
| 飞书发卡报错 `300240` (`file_key is invalid`) | 音频不是 OPUS，或上传文件的 Bot AppID 与发卡 Bot 不一致 | 确认经 FFmpeg 转码、`client.im.file.create` 传 `file_type='opus'` 且由同一 Bot 上传与发卡 |
| 卡片音频显示降级占位图无法播放 | 飞书客户端版本低于 `V7.49` | 升级手机/桌面端飞书客户端至最新版本 |
| 音频播放器进度条显示 `00:00` 或错乱 | 上传 `/im/v1/files` 时未传毫秒级 `duration` | 确认 `ffprobe` 正确返回时长并以整数毫秒传入上传接口 |
| 点击【提交批改】提示卡片交互超时 | 回调处理器在返回响应前同步等待 LLM 批改 | 确保 `onCardAction` 仅校验参数并立即返回 Toast，耗时任务放入 `ctx.runInBackground` |
| DeepSeek 请求返回 `400 Bad Request` | 误用了 OpenAI 专有的 `json_schema` 或 Prompt 未包含 `"json"` 单词 | 确认使用 `response_format: { type: 'json_object' }` 且 System Prompt 显式含 `"json"` 与 `z.toJSONSchema()` |
| 火山豆包 TTS 合成长历史故事报错 | 单次请求 `text` 超过 `/api/v1/tts` 的 `1024 UTF-8 字节` 上限 | 确认已按句切分为 `≤ 240` 字符分段请求并用 FFmpeg `concat` 拼接转 OPUS |
| 火山豆包 TTS 返回 `401` 鉴权失败 | `Authorization` Header 少了分号或 Token 过期 | 核对 Header 格式为 `Bearer; ${VOLC_TTS_ACCESS_TOKEN}`（注意分号加空格） |
| 阿里云百炼 `Qwen-Omni` 报错不支持非流式 | 未开启 `stream: true` | 确认 `platform/ai/llm.ts` 固定传 `stream: true` 并拼接 `delta.content` |
| 阿里云百炼 `Qwen-Omni` 报音频格式无效 | 直接传了 `.opus` 或未加 Data URI 前缀 | 确认先经 `toModelWav` 转 WAV，且 `input_audio.data` 以 `data:audio/wav;base64,` 开头 |
| `better-sqlite3` 启动报找不到 `.node` 绑定 | `pnpm` v10 默认拦截原生编译安装脚本 | 确认 `package.json` 含 `"pnpm": { "onlyBuiltDependencies": ["better-sqlite3"] }` 后重跑 `pnpm install` |
