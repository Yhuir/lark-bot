import * as Lark from "@larksuiteoapi/node-sdk";
import type { Logger } from "pino";
import { z } from "zod";
import type {
  CardAction, CardActionResponse, FeishuMessenger, InboundMessage,
} from "../plugin.js";
import { formatCardActionResponse, patchCard, sendCard, sendText, type MessageClient } from "./cards.js";
import { downloadMessageAudio, uploadOpus, type MediaClient } from "./media.js";

export interface FeishuGatewayFactories {
  createClient(options: ConstructorParameters<typeof Lark.Client>[0]): MessageClient & MediaClient;
  createWsClient(options: ConstructorParameters<typeof Lark.WSClient>[0]): Pick<Lark.WSClient, "start" | "close">;
}

const sdkFactories: FeishuGatewayFactories = {
  createClient: (options) => new Lark.Client(options),
  createWsClient: (options) => {
    // The SDK returns without invoking onError when the App ID is malformed.
    if (!/^cli_[0-9a-fA-F]{16}$/.test(options.appId)) throw new Error("Invalid Feishu App ID");
    return new Lark.WSClient(options);
  },
};

const silentClientLogger = {
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
};

interface GatewayOptions<TCardAction> {
  appId: string;
  appSecret: string;
  logger: Logger;
  cardActionSchema?: z.ZodType<TCardAction> | undefined;
  // The runtime owns the error boundary, including failures while decoding an event.
  onMessage(read: () => InboundMessage | undefined): Promise<void>;
  onCardAction(read: () => CardAction<TCardAction> | undefined): Promise<CardActionResponse>;
}

export interface FeishuGateway {
  readonly messenger: FeishuMessenger;
  start(): Promise<void>;
  close(): void;
}

const id = z.string().trim().min(1);
const messageEnvelope = z.object({
  event_id: id,
  sender: z.object({
    sender_type: z.string(),
    sender_id: z.object({ open_id: id.optional() }).optional(),
  }),
  message: z.object({
    message_id: id,
    chat_id: id,
    chat_type: z.string(),
    message_type: z.string(),
    content: z.string(),
    create_time: z.string().regex(/^\d+$/).transform((value) => new Date(Number(value))).pipe(z.date()),
  }),
});
const textContent = z.object({ text: z.string() });
const audioContent = z.object({ file_key: id, duration: z.number().int().positive() });

const actionEnvelope = z.object({
  event_id: id,
  operator: z.object({ open_id: id }),
  context: z.object({ open_chat_id: id, open_message_id: id }),
  action: z.object({ value: z.record(z.string(), z.unknown()) }),
});

function decodeMessage(data: unknown, logger: Logger): InboundMessage | undefined {
  const envelope = messageEnvelope.safeParse(data);
  if (!envelope.success) {
    logger.warn({ issues: envelope.error.issues }, "Invalid Feishu message envelope");
    return;
  }
  const { event_id: eventId, sender, message } = envelope.data;
  const { chat_type: chatType, message_type: kind, message_id: messageId } = message;
  if (chatType !== "p2p" || sender.sender_type !== "user" || (kind !== "text" && kind !== "audio")) {
    logger.debug({ eventId, chatType, senderType: sender.sender_type, kind }, "Ignored Feishu message");
    return;
  }
  const openId = sender.sender_id?.open_id;
  if (!openId) {
    logger.warn({ eventId, messageId }, "Feishu message is missing the sender open_id");
    return;
  }

  const content: unknown = JSON.parse(message.content);
  const base = { eventId, messageId, openId, chatId: message.chat_id, receivedAt: message.create_time };
  if (kind === "text") {
    const parsed = textContent.safeParse(content);
    if (parsed.success) return { ...base, kind, text: parsed.data.text };
    logger.warn({ eventId, messageId, issues: parsed.error.issues }, "Invalid Feishu text content");
  } else {
    const parsed = audioContent.safeParse(content);
    if (parsed.success) {
      return { ...base, kind, fileKey: parsed.data.file_key, durationMs: parsed.data.duration };
    }
    logger.warn({ eventId, messageId, issues: parsed.error.issues }, "Invalid Feishu audio content");
  }
}

function decodeCardAction<T>(data: unknown, options: GatewayOptions<T>): CardAction<T> | undefined {
  const envelope = actionEnvelope.safeParse(data);
  if (!envelope.success) {
    options.logger.warn({ issues: envelope.error.issues }, "Invalid Feishu card action envelope");
    return;
  }
  const { event_id: eventId, operator, context, action } = envelope.data;
  const parsed = options.cardActionSchema?.safeParse(action.value);
  if (parsed && !parsed.success) {
    options.logger.warn({ eventId, issues: parsed.error.issues }, "Invalid Feishu card action value");
    return;
  }
  return {
    eventId,
    messageId: context.open_message_id,
    chatId: context.open_chat_id,
    openId: operator.open_id,
    // Plugins without a schema receive the raw value under the plugin contract.
    value: parsed ? parsed.data : action.value as T,
  };
}

export function createFeishuGateway<T>(
  options: GatewayOptions<T>,
  factories: FeishuGatewayFactories = sdkFactories,
): FeishuGateway {
  const { appId, appSecret, logger } = options;
  const credentials = { appId, appSecret, domain: Lark.Domain.Feishu };
  // REST failures propagate to the runtime. The SDK logs raw request bodies for those failures.
  const client = factories.createClient({
    ...credentials,
    appType: Lark.AppType.SelfBuild,
    logger: silentClientLogger,
  });
  const dispatcher = new Lark.EventDispatcher({ logger }).register({
    "im.message.receive_v1": (data) => options.onMessage(() => decodeMessage(data, logger)),
    "card.action.trigger": async (data: unknown) =>
      formatCardActionResponse(await options.onCardAction(() => decodeCardAction(data, options))),
  });

  let socket: Pick<Lark.WSClient, "start" | "close"> | undefined;
  let releaseStart: (() => void) | undefined;
  return {
    messenger: {
      sendText: (chatId, text) => sendText(client, chatId, text),
      sendCard: (chatId, card, uuid) => sendCard(client, chatId, card, uuid),
      patchCard: (messageId, card) => patchCard(client, messageId, card),
      uploadOpus: (opusPath, fileName, durationMs) => uploadOpus(client, opusPath, fileName, durationMs),
      downloadMessageAudio: (messageId, fileKey, workDir) => downloadMessageAudio(client, messageId, fileKey, workDir),
    },
    async start() {
      let onReady!: () => void;
      let onError!: (err: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        onReady = resolve;
        onError = reject;
      });
      releaseStart = onReady;
      socket = factories.createWsClient({ ...credentials, logger, handshakeTimeoutMs: 15_000, onReady, onError });
      // WSClient.start() initiates the connection and returns before the handshake completes.
      try {
        await Promise.all([socket.start({ eventDispatcher: dispatcher }), ready]);
      } finally {
        releaseStart = undefined;
      }
    },
    close() {
      socket?.close({ force: true });
      releaseStart?.();
    },
  };
}
