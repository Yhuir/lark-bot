import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { AppType, Domain, type EventDispatcher } from "@larksuiteoapi/node-sdk";
import { Cron } from "croner";
import pino from "pino";
import { z } from "zod";
import type { AiClient } from "../../src/platform/ai/types.js";
import { hasProcessedEvent, openDb, processedEvents, recordProcessedEvent, runMigrations } from "../../src/platform/db.js";
import { formatCardActionResponse, patchCard, sendCard, sendText } from "../../src/platform/feishu/cards.js";
import type { FeishuGatewayFactories } from "../../src/platform/feishu/client.js";
import { downloadMessageAudio, uploadOpus } from "../../src/platform/feishu/media.js";
import type { CardAction, FeishuBotPlugin, InboundMessage, PlatformContext } from "../../src/platform/plugin.js";
import { PlatformRuntime } from "../../src/platform/runtime.js";
import { Scheduler } from "../../src/platform/scheduler.js";

function unexpected(): never {
  throw new Error("Unexpected dependency call");
}

const ai: AiClient = {
  withTempWorkDir: unexpected,
  generateStructured: unexpected,
  generateText: unexpected,
  evaluateAudio: unexpected,
  synthesizeFeishuOpus: unexpected,
  convertOpusToWav: unexpected,
};

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function credentials(id: string) {
  return { id, appId: `cli_${id}`, appSecret: `secret-${id}` };
}

type FeishuClient = ReturnType<FeishuGatewayFactories["createClient"]>;
type SocketOptions = Parameters<FeishuGatewayFactories["createWsClient"]>[0];
type Log = { level: number; msg: string; botId?: string; taskName?: string };

function harness(t: TestContext, autoReady = true) {
  const dir = mkdtempSync(join(tmpdir(), "lark-wt2b-"));
  const dbPath = join(dir, "test.db");
  const db = openDb(dbPath);
  runMigrations(db);
  const logs: Log[] = [];
  const logger = pino({ level: "debug" }, {
    write: (line) => { logs.push(JSON.parse(line) as Log); },
  });
  const createMessage = t.mock.fn<FeishuClient["im"]["message"]["create"]>(
    async () => ({ code: 0, data: { message_id: "outbound" } }),
  );
  const patchMessage = t.mock.fn<FeishuClient["im"]["message"]["patch"]>(async () => ({ code: 0, data: {} }));
  const createFile = t.mock.fn<FeishuClient["im"]["file"]["create"]>(async () => ({ file_key: "uploaded" }));
  const getResource = t.mock.fn<FeishuClient["im"]["messageResource"]["get"]>(unexpected);
  const client = {
    im: {
      message: { create: createMessage, patch: patchMessage },
      file: { create: createFile },
      messageResource: { get: getResource },
    },
  };
  const sockets = new Map<string, {
    options: SocketOptions;
    dispatcher: EventDispatcher;
  }>();
  const closed: { appId: string; force: boolean | undefined }[] = [];
  const createClient = t.mock.fn<FeishuGatewayFactories["createClient"]>(() => client);
  const runtime = new PlatformRuntime({
    db,
    ai,
    logger,
    feishuFactories: {
      createClient,
      createWsClient(options) {
        return {
          async start({ eventDispatcher }) {
            sockets.set(options.appId, { options, dispatcher: eventDispatcher });
            if (autoReady) options.onReady?.();
          },
          close(closeOptions) {
            closed.push({ appId: options.appId, force: closeOptions?.force });
          },
        };
      },
    },
  });

  t.after(async () => {
    try {
      await runtime.shutdown(20);
    } finally {
      if (db.$client.open) db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function socket(bot = "history") {
    const connection = sockets.get(credentials(bot).appId);
    assert.ok(connection, `Expected a WebSocket for ${bot}`);
    return connection;
  }

  async function emit(type: string, eventId: string, event: object, bot?: string): Promise<unknown> {
    return socket(bot).dispatcher.invoke({
      schema: "2.0",
      header: { event_type: type, event_id: eventId },
      event,
    }, { needCheck: false });
  }

  function message(messageId: string, options: {
    bot?: string; eventId?: string; senderType?: string; chatType?: string; kind?: string; content?: string;
  } = {}) {
    return emit("im.message.receive_v1", options.eventId ?? `event-${messageId}`, {
      sender: { sender_type: options.senderType ?? "user", sender_id: { open_id: "user-1" } },
      message: {
        message_id: messageId,
        chat_id: "chat-1",
        chat_type: options.chatType ?? "p2p",
        message_type: options.kind ?? "text",
        create_time: "1796889600123",
        content: options.content ?? JSON.stringify({ text: "回答" }),
      },
    }, options.bot);
  }

  function action(value: Record<string, unknown>, bot?: string) {
    return emit("card.action.trigger", "action-1", {
      operator: { open_id: "user-1" },
      context: { open_chat_id: "chat-1", open_message_id: "card-1" },
      action: { value },
    }, bot);
  }

  return {
    dir, dbPath, db, logs, logger, runtime, client, closed, createClient, createMessage, patchMessage,
    createFile, getResource, socket, message, action,
  };
}

test("starts distinct Bot connections, prunes first, and invokes onReady once after handshakes", async (t) => {
  const h = harness(t, false);
  const ready: string[] = [];
  const now = Date.now();
  recordProcessedEvent(h.db, "history", "expired", now - 8 * 86_400_000);
  recordProcessedEvent(h.db, "history", "recent", now - 86_400_000);
  const history: FeishuBotPlugin = {
    ...credentials("history"), onMessage: unexpected,
    async onReady(ctx) {
      ready.push(ctx.botId);
      throw new Error("startup patrol failed");
    },
  };
  const english: FeishuBotPlugin = {
    ...credentials("english"), onMessage: unexpected,
    async onReady(ctx) { ready.push(ctx.botId); },
  };
  h.runtime.register(history);
  h.runtime.register(english);
  assert.throws(() => h.runtime.register(history), /Duplicate Bot ID/);

  const starting = h.runtime.start();
  assert.equal(h.runtime.start(), starting);
  assert.throws(() => h.runtime.register({ ...history, id: "late" }), /registration is closed/);
  await Promise.resolve();
  assert.equal(hasProcessedEvent(h.db, "history", "expired"), false);
  assert.equal(hasProcessedEvent(h.db, "history", "recent"), true);
  assert.deepEqual(h.createClient.mock.calls.map(({ arguments: [options] }) =>
    [options.appId, options.appSecret, options.appType, options.domain],
  ), [
    ["cli_history", "secret-history", AppType.SelfBuild, Domain.Feishu],
    ["cli_english", "secret-english", AppType.SelfBuild, Domain.Feishu],
  ]);
  assert.notEqual(h.socket().dispatcher, h.socket("english").dispatcher);
  for (const id of ["history", "english"]) {
    const { options } = h.socket(id);
    assert.equal(options.appSecret, `secret-${id}`);
    assert.equal(options.domain, Domain.Feishu);
  }
  h.socket().options.onReady?.();
  await Promise.resolve();
  assert.deepEqual(ready, []);
  h.socket("english").options.onReady?.();
  await starting;
  await setImmediate();
  assert.deepEqual(ready, ["history", "english"]);
  assert.ok(h.logs.some((log) => log.level === 50 && log.botId === "history" && log.taskName === "onReady"));
});

test("silences raw Feishu REST request logs and keeps WebSocket logs on the Bot logger", async (t) => {
  const h = harness(t);
  const history = credentials("history");
  h.runtime.register({ ...history, onMessage: unexpected });
  await h.runtime.start();

  const restLogger = h.createClient.mock.calls[0]?.arguments[0].logger;
  assert.ok(restLogger);
  const requestBody = JSON.stringify({ app_id: history.appId, app_secret: history.appSecret });
  const logCount = h.logs.length;
  for (const level of ["error", "warn", "info", "debug", "trace"] as const) {
    await restLogger[level]("Feishu token request failed", { data: requestBody });
  }
  assert.equal(h.logs.length, logCount);

  const wsLogger = h.socket().options.logger;
  assert.ok(wsLogger);
  await wsLogger.info("WebSocket connected");
  assert.ok(h.logs.some((log) => log.msg === "WebSocket connected" && log.botId === history.id));
});

test("filters unsupported Feishu messages and normalizes valid text and audio payloads", async (t) => {
  const h = harness(t);
  const received: InboundMessage[] = [];
  h.runtime.register({
    ...credentials("history"),
    async onMessage(_ctx, msg) { received.push(msg); },
  });
  await h.runtime.start();
  await h.message("group", { chatType: "group", content: "ignored before parsing" });
  await h.message("bot", { senderType: "app", content: "ignored before parsing" });
  await h.message("image", { kind: "image", content: "ignored before parsing" });
  await h.message("bad-json", { content: "{" });
  await h.message("bad-audio", { kind: "audio", content: JSON.stringify({ file_key: "audio", duration: 0 }) });
  await h.message("text");
  await h.message("audio", { kind: "audio", content: JSON.stringify({ file_key: "audio", duration: 1234 }) });

  const base = { chatId: "chat-1", openId: "user-1", receivedAt: new Date(1796889600123) };
  assert.deepEqual(received, [
    { ...base, messageId: "text", eventId: "event-text", kind: "text", text: "回答" },
    { ...base, messageId: "audio", eventId: "event-audio", kind: "audio", fileKey: "audio", durationMs: 1234 },
  ]);
  assert.deepEqual(h.db.select().from(processedEvents).all().map(({ eventId }) => eventId), [
    "history:msg:text", "history:msg:audio",
  ]);
  assert.equal(h.logs.filter((log) => log.level === 20 && log.msg === "Ignored Feishu message").length, 3);
  assert.ok(h.logs.some((log) => log.level === 40 && log.msg === "Invalid JSON in Feishu message content"));
  assert.ok(h.logs.some((log) => log.level === 40 && log.msg === "Invalid Feishu audio content"));
});

test("blocks concurrent redelivery per Bot, preserves transaction records, and allows retries after errors", async (t) => {
  const h = harness(t);
  const entered = deferred();
  const complete = deferred();
  const calls: string[] = [];
  for (const bot of ["history", "english"]) {
    h.runtime.register({
      ...credentials(bot),
      async onMessage(ctx, msg) {
        calls.push(`${ctx.botId}:${msg.messageId}`);
        if (ctx.botId === "history" && msg.messageId === "slow") {
          entered.release();
          await complete.promise;
        }
        if (msg.messageId === "transaction") {
          ctx.db.transaction((tx) => {
            assert.equal(recordProcessedEvent(tx, ctx.botId, msg.messageId, 123), true);
          });
        }
        if (msg.messageId === "retry" && msg.eventId === "first-delivery") throw new Error("handler failed");
      },
    });
  }
  await h.runtime.start();

  const first = h.message("slow");
  await entered.promise;
  try {
    await h.message("slow", { eventId: "concurrent-delivery" });
    assert.deepEqual(calls, ["history:slow"]);
    assert.equal(hasProcessedEvent(h.db, "history", "slow"), false);
    await h.message("slow", { bot: "english" });
    assert.equal(hasProcessedEvent(h.db, "english", "slow"), true);
  } finally {
    complete.release();
  }
  await first;
  assert.equal(hasProcessedEvent(h.db, "history", "slow"), true);
  await h.message("slow", { eventId: "later-delivery" });
  assert.deepEqual(calls, ["history:slow", "english:slow"]);

  await h.message("transaction");
  assert.ok(h.db.select().from(processedEvents).all().some(({ eventId, processedAt }) =>
    eventId === "history:msg:transaction" && processedAt === 123,
  ));
  await h.message("retry", { eventId: "first-delivery" });
  assert.equal(hasProcessedEvent(h.db, "history", "retry"), false);
  assert.ok(h.logs.some((log) => log.level === 50 && log.msg === "Feishu message handling failed"));
  assert.deepEqual(h.createMessage.mock.calls[0]?.arguments[0], {
    params: { receive_id_type: "chat_id" },
    data: { receive_id: "chat-1", msg_type: "text", content: JSON.stringify({ text: "消息处理失败，请重试。" }) },
  });
  await h.message("retry", { eventId: "redelivery" });
  assert.equal(hasProcessedEvent(h.db, "history", "retry"), true);
});

test("validates and formats card actions with each Bot's own type and isolates callback failures", async (t) => {
  const h = harness(t);
  const card = { schema: "2.0", body: { elements: [] } };
  const toast = { type: "success", content: "已保存" } as const;
  const received: CardAction<{ count: number }>[] = [];
  h.runtime.register({
    ...credentials("history"),
    cardActionSchema: z.object({ count: z.string().regex(/^\d+$/).transform(Number) }),
    onMessage: unexpected,
    async onCardAction(_ctx, input) {
      received.push(input);
      if (input.value.count === 0) throw new Error("callback failed");
      return input.value.count === 1 ? { toast, card } : { card };
    },
  });
  h.runtime.register({
    ...credentials("english"),
    cardActionSchema: z.object({ command: z.literal("save") }),
    onMessage: unexpected,
    async onCardAction(_ctx, input) {
      return { toast: { type: "info", content: input.value.command } };
    },
  });
  await h.runtime.start();

  assert.deepEqual(await h.action({ count: 1 }), {
    toast: { type: "error", content: "卡片操作无效，请刷新卡片后重试。" },
  });
  assert.deepEqual(received, []);
  assert.ok(h.logs.some((log) => log.level === 40 && log.msg === "Invalid Feishu card action value"));
  assert.deepEqual(await h.action({ count: "1" }), { toast, card: { type: "raw", data: card } });
  assert.deepEqual(received, [{
    eventId: "action-1", messageId: "card-1", chatId: "chat-1", openId: "user-1", value: { count: 1 },
  }]);
  assert.deepEqual(await h.action({ count: "2" }), { card: { type: "raw", data: card } });
  assert.deepEqual(await h.action({ command: "save" }, "english"), { toast: { type: "info", content: "save" } });
  assert.deepEqual(await h.action({ count: "0" }), {
    toast: { type: "error", content: "卡片操作处理失败，请重试。" },
  });
  assert.ok(h.logs.some((log) => log.level === 50 && log.msg === "Feishu card action failed"));
  assert.deepEqual(h.db.select().from(processedEvents).all(), []);
  assert.deepEqual(formatCardActionResponse({}), {});
});

test("sends and updates messages using the SDK payloads and rejects unsuccessful responses", async (t) => {
  const h = harness(t);
  const card = { schema: "2.0" };
  assert.equal(await sendText(h.client, "chat-1", "你好"), "outbound");
  assert.equal(await sendCard(h.client, "chat-1", card, "daily"), "outbound");
  await patchCard(h.client, "card-1", card);
  assert.deepEqual(h.createMessage.mock.calls.map(({ arguments: [request] }) => request), [
    {
      params: { receive_id_type: "chat_id" },
      data: { receive_id: "chat-1", msg_type: "text", content: JSON.stringify({ text: "你好" }) },
    },
    {
      params: { receive_id_type: "chat_id" },
      data: { receive_id: "chat-1", msg_type: "interactive", content: JSON.stringify(card), uuid: "daily" },
    },
  ]);
  assert.deepEqual(h.patchMessage.mock.calls[0]?.arguments[0], {
    path: { message_id: "card-1" }, data: { content: JSON.stringify(card) },
  });

  h.createMessage.mock.mockImplementationOnce(async () => ({ code: 123, msg: "denied", data: { message_id: "invalid" } }));
  h.createMessage.mock.mockImplementationOnce(async () => ({ code: 0 }), 3);
  h.patchMessage.mock.mockImplementationOnce(async () => ({ code: 123, msg: "denied" }));
  await assert.rejects(sendText(h.client, "chat-1", "x"), /code 123.*denied/);
  await assert.rejects(sendCard(h.client, "chat-1", card), /message_id/);
  await assert.rejects(patchCard(h.client, "card-1", card), /code 123.*denied/);
  await assert.rejects(patchCard(h.client, "", card), /message_id/);
  assert.equal(h.patchMessage.mock.callCount(), 2);
});

test("uses SDK OPUS upload and one writeFile per resource in the caller's directory", async (t) => {
  const h = harness(t);
  const opus = Buffer.from("OPUS bytes");
  const source = join(h.dir, "upload.opus");
  writeFileSync(source, opus);
  await assert.rejects(uploadOpus(h.client, source, "lesson.opus", 1.5), /positive integer/);
  assert.equal(h.createFile.mock.callCount(), 0);
  assert.equal(await uploadOpus(h.client, source, "lesson.opus", 1900), "uploaded");
  assert.deepEqual(h.createFile.mock.calls[0]?.arguments[0], {
    data: { file_type: "opus", file_name: "lesson.opus", duration: 1900, file: opus },
  });
  h.createFile.mock.mockImplementationOnce(async () => null);
  await assert.rejects(uploadOpus(h.client, source, "lesson.opus", 1900), /file_key/);

  const writeFile = t.mock.fn(async (path: string) => { writeFileSync(path, opus); });
  h.getResource.mock.mockImplementation(async () => ({ writeFile, getReadableStream: unexpected, headers: {} }));
  const paths = await Promise.all([
    downloadMessageAudio(h.client, "same-message", "user-file", h.dir),
    downloadMessageAudio(h.client, "same-message", "user-file", h.dir),
  ]);
  assert.notEqual(paths[0], paths[1]);
  for (const path of paths) {
    assert.equal(dirname(path), h.dir);
    assert.match(path, /\.opus$/);
    assert.deepEqual(readFileSync(path), opus);
  }
  assert.deepEqual(writeFile.mock.calls.map(({ arguments: [path] }) => path), paths);
  assert.deepEqual(h.getResource.mock.calls.map(({ arguments: [request] }) => request), [
    { path: { message_id: "same-message", file_key: "user-file" }, params: { type: "file" } },
    { path: { message_id: "same-message", file_key: "user-file" }, params: { type: "file" } },
  ]);
});

test("background failures are isolated and a failed notification is logged without rejecting the callback", async (t) => {
  const h = harness(t);
  const finish = deferred();
  let patrol: Promise<void> | undefined;
  const toast = { type: "info", content: "已受理" } as const;
  h.runtime.register({
    ...credentials("history"),
    onMessage: unexpected,
    async onCardAction(ctx, action) {
      assert.deepEqual(action.value, { command: "review" });
      ctx.runInBackground("review", async () => {
        await finish.promise;
        throw new Error("review failed");
      }, action.chatId);
      patrol = ctx.runInBackground("patrol", async () => { throw new Error("patrol failed"); });
      return { toast };
    },
  });
  await h.runtime.start();
  h.createMessage.mock.mockImplementationOnce(async () => { throw new Error("SDK unavailable"); });
  try {
    assert.deepEqual(await h.action({ command: "review" }), { toast });
    assert.ok(patrol instanceof Promise);
    assert.equal(await patrol, undefined);
    assert.ok(h.logs.some((log) => log.taskName === "patrol" && log.level === 50));
    assert.equal(h.createMessage.mock.callCount(), 0);
  } finally {
    finish.release();
  }
  assert.deepEqual(await h.runtime.shutdown(), { timedOut: false });
  assert.deepEqual(h.createMessage.mock.calls[0]?.arguments[0], {
    params: { receive_id_type: "chat_id" },
    data: { receive_id: "chat-1", msg_type: "text", content: JSON.stringify({ text: "后台任务处理失败，请重试。" }) },
  });
  for (const taskName of ["review", "patrol"]) {
    assert.ok(h.logs.some((log) => log.level === 50 && log.taskName === taskName && log.msg === "Background task failed"));
  }
  assert.ok(h.logs.some((log) => log.level === 50 && log.msg === "Feishu failure notification could not be sent"));
  assert.equal(h.createMessage.mock.callCount(), 1);
});

test("schedules at Shanghai local time, skips overlaps and releases the lock after an error", async (t) => {
  const h = harness(t);
  const jobs = t.mock.method(Cron.prototype, "schedule");
  const inFlight = new Set<Promise<unknown>>();
  const scheduler = new Scheduler(inFlight);
  t.after(() => scheduler.stop());
  const entered = deferred();
  const finish = deferred();
  let calls = 0;
  const ctx: PlatformContext = {
    botId: "history", db: h.db, ai, logger: h.logger, feishu: {
      sendText: unexpected, sendCard: unexpected, patchCard: unexpected,
      uploadOpus: unexpected, downloadMessageAudio: unexpected,
    },
    runInBackground: unexpected,
  };
  scheduler.register(ctx, [{
    name: "morning",
    cron: "0 8 * * *",
    async run(receivedCtx) {
      assert.equal(receivedCtx, ctx);
      calls++;
      if (calls === 1) {
        entered.release();
        await finish.promise;
        throw new Error("cron failed");
      }
    },
  }]);
  scheduler.start();
  const job = jobs.mock.calls[0]?.this;
  assert.ok(job instanceof Cron);
  assert.equal(job.nextRun(new Date("2030-01-01T23:59:59Z"))?.toISOString(), "2030-01-02T00:00:00.000Z");

  const first = job.trigger();
  await entered.promise;
  try {
    assert.equal(inFlight.size, 1);
    await job.trigger();
    assert.equal(calls, 1);
    assert.ok(h.logs.some((log) => log.level === 40 && log.taskName === "morning" && log.msg === "Skipped overlapping scheduled task"));
  } finally {
    finish.release();
  }
  await first;
  assert.equal(inFlight.size, 0);
  assert.ok(h.logs.some((log) => log.level === 50 && log.taskName === "morning" && log.msg === "Scheduled task failed"));
  await job.trigger();
  assert.equal(calls, 2);
  scheduler.stop();
  assert.equal(job.isStopped(), true);
});

test("shutdown closes ingress first and checkpoints only after messages, callbacks, cron and nested work persist", async (t) => {
  const h = harness(t);
  const jobs = t.mock.method(Cron.prototype, "schedule");
  const sqlite = h.db.$client;
  const originalPragma = sqlite.pragma.bind(sqlite);
  const checkpoint = t.mock.method(sqlite, "pragma", (...[source, options]: Parameters<typeof originalPragma>) => {
    if (source === "wal_checkpoint(TRUNCATE)") {
      for (const messageId of ["active-message", "card-write", "cron-write", "nested-write"]) {
        assert.equal(hasProcessedEvent(h.db, "history", messageId), true, messageId);
      }
    }
    return originalPragma(source, options);
  });

  const started = { msg: deferred(), card: deferred(), cron: deferred() };
  const finish = deferred();
  const finishNested = deferred();
  const nestedStarted = deferred();
  const seen = { messages: 0, cards: 0 };
  h.runtime.register({
    ...credentials("history"),
    schedules: [{
      name: "patrol",
      cron: "*/15 * * * *",
      async run(ctx) {
        started.cron.release();
        await finish.promise;
        recordProcessedEvent(ctx.db, ctx.botId, "cron-write");
      },
    }],
    async onMessage(_ctx, _msg) {
      seen.messages++;
      started.msg.release();
      await finish.promise;
    },
    async onCardAction(ctx, _action) {
      seen.cards++;
      started.card.release();
      await finish.promise;
      recordProcessedEvent(ctx.db, ctx.botId, "card-write");
      ctx.runInBackground("nested", async () => {
        nestedStarted.release();
        await finishNested.promise;
        recordProcessedEvent(ctx.db, ctx.botId, "nested-write");
      });
      return {};
    },
  });
  await h.runtime.start();
  const job = jobs.mock.calls[0]?.this;
  assert.ok(job instanceof Cron);

  const message = h.message("active-message");
  const card = h.action({ command: "active" });
  const cron = job.trigger();
  await Promise.all(Object.values(started).map(({ promise }) => promise));
  const stopping = h.runtime.shutdown(1_000);
  try {
    assert.equal(h.runtime.shutdown(), stopping);
    assert.equal(job.isStopped(), true);
    assert.deepEqual(h.closed, [{ appId: "cli_history", force: true }]);
    await h.message("rejected-message");
    assert.deepEqual(await h.action({ command: "rejected" }), {
      toast: { type: "error", content: "机器人正在停止服务，请稍后重试。" },
    });
    assert.deepEqual(seen, { messages: 1, cards: 1 });
    assert.equal(sqlite.open, true);
    assert.equal(checkpoint.mock.callCount(), 0);

    finish.release();
    await Promise.all([message, card, cron, nestedStarted.promise]);
    assert.equal(sqlite.open, true);
    assert.equal(checkpoint.mock.callCount(), 0);
  } finally {
    finish.release();
    finishNested.release();
  }

  assert.deepEqual(await stopping, { timedOut: false });
  assert.deepEqual(checkpoint.mock.calls.map(({ arguments: args }) => args), [["wal_checkpoint(TRUNCATE)"]]);
  assert.equal(sqlite.open, false);
  const reopened = openDb(h.dbPath);
  try {
    assert.deepEqual(reopened.select().from(processedEvents).all().map(({ eventId }) => eventId).sort(), [
      "history:msg:active-message", "history:msg:card-write", "history:msg:cron-write", "history:msg:nested-write",
    ]);
  } finally {
    reopened.$client.close();
  }
});

test("shutdown times out without checkpointing or closing SQLite under an active write", async (t) => {
  const h = harness(t);
  const checkpoint = t.mock.method(h.db.$client, "pragma");
  const entered = deferred();
  const finish = deferred();
  h.runtime.register({
    ...credentials("history"),
    async onMessage(ctx) {
      entered.release();
      await finish.promise;
      recordProcessedEvent(ctx.db, ctx.botId, "late-write");
    },
  });
  await h.runtime.start();
  const processing = h.message("long-running");
  await entered.promise;

  const stopping = h.runtime.shutdown(5);
  try {
    assert.deepEqual(await stopping, { timedOut: true });
    assert.equal(h.runtime.shutdown(1_000), stopping);
    assert.equal(h.db.$client.open, true);
    assert.equal(checkpoint.mock.callCount(), 0);
    assert.deepEqual(h.closed, [{ appId: "cli_history", force: true }]);
    assert.ok(h.logs.some((log) => log.level === 50 && log.msg === "Runtime shutdown timed out"));
  } finally {
    finish.release();
  }
  await processing;
  assert.equal(hasProcessedEvent(h.db, "history", "late-write"), true);
  assert.equal(hasProcessedEvent(h.db, "history", "long-running"), true);
  assert.equal(h.db.$client.open, true);
  assert.equal(checkpoint.mock.callCount(), 0);
});

test("shutdown during the initial handshake closes the socket and leaves onReady unscheduled", async (t) => {
  const h = harness(t, false);
  const ready = t.mock.fn(async () => {});
  h.runtime.register({ ...credentials("history"), onMessage: unexpected, onReady: ready });
  const starting = h.runtime.start();
  await Promise.resolve();
  h.socket();
  assert.deepEqual(await h.runtime.shutdown(), { timedOut: false });
  await starting;
  assert.deepEqual(h.closed, [{ appId: "cli_history", force: true }]);
  assert.equal(ready.mock.callCount(), 0);
});

test("a terminal startup failure closes the other Bot connections before rejecting start", async (t) => {
  const h = harness(t, false);
  const ready = t.mock.fn(async () => {});
  for (const botId of ["history", "english"]) {
    h.runtime.register({ ...credentials(botId), onMessage: unexpected, onReady: ready });
  }
  const starting = h.runtime.start();
  await Promise.resolve();
  h.socket().options.onReady?.();
  h.socket("english").options.onError?.(new Error("handshake failed"));
  await assert.rejects(starting, /handshake failed/);
  assert.deepEqual(h.closed, [
    { appId: "cli_history", force: true }, { appId: "cli_english", force: true },
  ]);
  assert.equal(ready.mock.callCount(), 0);
  assert.equal(h.db.$client.open, false);
});
