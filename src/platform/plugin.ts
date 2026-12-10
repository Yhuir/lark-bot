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
