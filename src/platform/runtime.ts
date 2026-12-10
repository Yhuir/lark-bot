import { performance } from "node:perf_hooks";
import type { Logger } from "pino";
import type { AiClient } from "./ai/types.js";
import { hasProcessedEvent, pruneProcessedEvents, recordProcessedEvent, type AppDb } from "./db.js";
import { createFeishuGateway, type FeishuGateway, type FeishuGatewayFactories } from "./feishu/client.js";
import type {
  CardAction, CardActionResponse, FeishuBotPlugin, InboundMessage, PlatformContext,
} from "./plugin.js";
import { Scheduler } from "./scheduler.js";

interface RuntimeOptions {
  db: AppDb;
  ai: AiClient;
  logger: Logger;
  feishuFactories?: FeishuGatewayFactories;
}

interface RegisteredBot {
  gateway: FeishuGateway;
  onReady(): void;
}

interface ShutdownResult {
  timedOut: boolean;
}

const unavailable: CardActionResponse = {
  toast: { type: "error", content: "机器人正在停止服务，请稍后重试。" },
};
const invalidAction: CardActionResponse = {
  toast: { type: "error", content: "卡片操作无效，请刷新卡片后重试。" },
};
const actionFailed: CardActionResponse = {
  toast: { type: "error", content: "卡片操作处理失败，请重试。" },
};

export class PlatformRuntime {
  private readonly bots = new Map<string, RegisteredBot>();
  private readonly inFlightMessages = new Set<string>();
  private readonly inFlightTasks = new Set<Promise<unknown>>();
  private readonly scheduler = new Scheduler(this.inFlightTasks);
  private starting: Promise<void> | undefined;
  private shuttingDown = false;
  private shutdownResult: Promise<ShutdownResult> | undefined;

  constructor(private readonly options: RuntimeOptions) {}

  register<TCardAction>(plugin: FeishuBotPlugin<TCardAction>): void {
    if (this.starting || this.shuttingDown) throw new Error("Runtime registration is closed");
    if (this.bots.has(plugin.id)) throw new Error(`Duplicate Bot ID: ${plugin.id}`);

    const { db, ai, logger, feishuFactories } = this.options;
    const botLogger = logger.child({ botId: plugin.id }, {
      serializers: {
        // Axios errors include headers and request bodies in enumerable properties.
        err: (err: unknown) => err instanceof Error
          ? { type: err.name, message: err.message, stack: err.stack }
          : { type: typeof err },
      },
    });
    const onReady = plugin.onReady?.bind(plugin);
    const onCardAction = plugin.onCardAction?.bind(plugin);
    const gateway = createFeishuGateway<TCardAction>({
      appId: plugin.appId,
      appSecret: plugin.appSecret,
      logger: botLogger,
      cardActionSchema: plugin.cardActionSchema,
      onMessage: (read) => this.dispatchMessage(ctx, read, (msg) => plugin.onMessage(ctx, msg)),
      onCardAction: (read) => this.dispatchCardAction(ctx, read, onCardAction),
    }, feishuFactories);
    const ctx: PlatformContext = {
      botId: plugin.id,
      db,
      ai,
      logger: botLogger,
      feishu: gateway.messenger,
      runInBackground: (taskName, fn, failureChatId) => {
        return this.track(async () => {
          try {
            await fn();
          } catch (err) {
            botLogger.error({ err, taskName }, "Background task failed");
            if (failureChatId) {
              await this.notifyFailure(ctx, failureChatId, "后台任务处理失败，请重试。");
            }
          }
        });
      },
    };

    if (plugin.schedules) this.scheduler.register(ctx, plugin.schedules);
    this.bots.set(plugin.id, {
      gateway,
      onReady() {
        if (onReady) ctx.runInBackground("onReady", () => onReady(ctx));
      },
    });
  }

  start(): Promise<void> {
    if (this.shuttingDown) return Promise.reject(new Error("Runtime is shutting down"));
    this.starting ??= Promise.resolve().then(() => this.startBots());
    return this.starting;
  }

  private async startBots(): Promise<void> {
    if (this.shuttingDown) return;
    let ready = false;
    try {
      pruneProcessedEvents(this.options.db);
      await Promise.all([...this.bots.values()].map(({ gateway }) => gateway.start()));
      if (this.shuttingDown) return;
      this.scheduler.start();
      for (const bot of this.bots.values()) bot.onReady();
      ready = true;
    } finally {
      if (!ready && !this.shuttingDown) await this.shutdown();
    }
  }

  private track<T>(fn: () => Promise<T>): Promise<T> {
    const task = Promise.resolve().then(fn);
    this.inFlightTasks.add(task);
    return task.finally(() => this.inFlightTasks.delete(task));
  }

  private dispatchMessage(
    ctx: PlatformContext,
    read: () => InboundMessage | undefined,
    handler: (msg: InboundMessage) => Promise<void>,
  ): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    return this.track(async () => {
      let msg: InboundMessage | undefined;
      let activeKey: string | undefined;
      try {
        msg = read();
        if (!msg) return;
        const { botId, db } = ctx;
        const key = `${botId}:msg:${msg.messageId}`;
        if (this.inFlightMessages.has(key) || hasProcessedEvent(db, botId, msg.messageId)) return;

        this.inFlightMessages.add(key);
        activeKey = key;
        await handler(msg);
        if (!hasProcessedEvent(db, botId, msg.messageId)) {
          recordProcessedEvent(db, botId, msg.messageId);
        }
      } catch (err) {
        if (!msg && err instanceof SyntaxError) {
          ctx.logger.warn("Invalid JSON in Feishu message content");
          return;
        }
        ctx.logger.error({ err, eventId: msg?.eventId, messageId: msg?.messageId }, "Feishu message handling failed");
        if (msg) await this.notifyFailure(ctx, msg.chatId, "消息处理失败，请重试。");
      } finally {
        if (activeKey) this.inFlightMessages.delete(activeKey);
      }
    });
  }

  private dispatchCardAction<T>(
    ctx: PlatformContext,
    read: () => CardAction<T> | undefined,
    handler: FeishuBotPlugin<T>["onCardAction"],
  ): Promise<CardActionResponse> {
    if (this.shuttingDown) return Promise.resolve(unavailable);
    return this.track(async () => {
      let action: CardAction<T> | undefined;
      try {
        action = read();
        if (!action) return invalidAction;
        return handler ? await handler(ctx, action) : {};
      } catch (err) {
        ctx.logger.error({ err, eventId: action?.eventId }, "Feishu card action failed");
        return actionFailed;
      }
    });
  }

  private async notifyFailure(ctx: PlatformContext, chatId: string, text: string): Promise<void> {
    try {
      await ctx.feishu.sendText(chatId, text);
    } catch (err) {
      ctx.logger.error({ err, chatId }, "Feishu failure notification could not be sent");
    }
  }

  shutdown(timeoutMs = 15_000): Promise<ShutdownResult> {
    if (this.shutdownResult) return this.shutdownResult;
    this.shuttingDown = true;
    this.shutdownResult = this.stopAndDrain(timeoutMs);
    return this.shutdownResult;
  }

  private async stopAndDrain(timeoutMs: number): Promise<ShutdownResult> {
    const deadline = performance.now() + timeoutMs;
    this.scheduler.stop();
    for (const { gateway } of this.bots.values()) gateway.close();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = await Promise.race([
        this.waitForTasks(),
        new Promise<false>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - performance.now()), false);
        }),
      ]);
      if (!drained) {
        this.options.logger.error({ timeoutMs, remainingTasks: this.inFlightTasks.size }, "Runtime shutdown timed out");
        return { timedOut: true };
      }
      const sqlite = this.options.db.$client;
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
      sqlite.close();
      return { timedOut: false };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async waitForTasks(): Promise<true> {
    while (this.inFlightTasks.size) {
      await Promise.allSettled(this.inFlightTasks);
    }
    return true;
  }
}
