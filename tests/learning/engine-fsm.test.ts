import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { asc, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { createHistoryBotPlugin } from "../../src/bots/history/index.js";
import { loadHistoryLibraryFromEntries, type HistoryLibrary } from "../../src/bots/history/library.js";
import { historyReviewSchema } from "../../src/bots/history/schemas.js";
import { createLearningPlugin } from "../../src/capabilities/learning/engine.js";
import { LearningCardActionSchema, type LearningCardAction } from "../../src/capabilities/learning/cards.js";
import { parseLearningCommand } from "../../src/capabilities/learning/commands.js";
import {
  learningEpisodes, learningFsrsCards, learningSubmissions, learningTracks, type LearningEpisode,
} from "../../src/capabilities/learning/schema.js";
import type { GeneratedLearningStrategy, LearningStrategy, ReviewGradeResult } from "../../src/capabilities/learning/strategy.js";
import { withTempWorkDir } from "../../src/platform/ai/audio.js";
import type { AiClient, PromptSpec } from "../../src/platform/ai/types.js";
import { hasProcessedEvent, openDb, runMigrations, type AppDb } from "../../src/platform/db.js";
import type { FeishuMessenger, InboundMessage, PlatformContext } from "../../src/platform/plugin.js";

const morning = Date.parse("2030-01-02T00:00:00Z");
const day = 86_400_000;
const owner = { chatId: "chat-owner", openId: "user-owner" };
const clock = (t: TestContext, now = morning, timers = false) => {
  t.mock.timers.enable({ apis: timers ? ["Date", "setTimeout"] : ["Date"], now });
  return (time: number) => t.mock.timers.setTime(time);
};

const knowledgeSchema = z.object({ key: z.string(), prompt: z.string(), reference: z.string() });
const rating = z.literal([1, 2, 3, 4]);
const outlineSchema = z.object({
  items: z.array(z.object({ orderIndex: z.number(), title: z.string(), focusSummary: z.string() })),
});
const episodeSchema = z.object({
  title: z.string(), scriptText: z.string(), displayTranscript: z.string(), summary: z.string(),
  questions: z.tuple([z.string(), z.string(), z.string()]), newKnowledgeItems: z.array(knowledgeSchema),
});
const baseReviewSchema = z.object({
  rating, overallScore: z.number(), highlights: z.array(z.string()), gapsAndCorrections: z.array(z.string()),
  needsRemediation: z.boolean(), remediationNote: z.string().nullable(),
  reviewedCardRatings: z.array(z.object({ cardId: z.number(), rating })),
  extraCardsToCreate: z.array(knowledgeSchema).optional(),
});
const englishReviewSchema = (hasAudio: boolean): z.ZodType<ReviewGradeResult> => baseReviewSchema.extend({
  dimensions: z.object({ comprehension: rating, grammar: rating, pronunciation: hasAudio ? rating : z.null() }),
}) as z.ZodType<ReviewGradeResult>;

const gradeFixture: ReviewGradeResult = {
  rating: 1, overallScore: 3.75, highlights: ["抓住主线"], gapsAndCorrections: ["补充细节"],
  needsRemediation: false, remediationNote: null, reviewedCardRatings: [],
};

function waitPoint() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

type EpisodeInput = Parameters<GeneratedLearningStrategy["buildEpisodePrompt"]>[0];
type ReviewInput = Parameters<LearningStrategy["buildReviewPrompt"]>[0];
type AskInput = Parameters<LearningStrategy["buildAskPrompt"]>[0];
type LevelInput = Parameters<NonNullable<LearningStrategy["evaluateLevelProgress"]>>[0];
type CardSend = { chatId: string; card: Record<string, unknown>; uuid: string | undefined };

function harness(t: TestContext, options: {
  english?: boolean; episodes?: number; db?: AppDb; cron?: string; historyLibrary?: HistoryLibrary;
} = {}) {
  const db = options.db ?? openDb(":memory:");
  if (!options.db) {
    runMigrations(db);
    t.after(() => db.$client.close());
  }
  const botId = options.english ? "english" : "history";
  const traces = {
    outlines: [] as { topic: string; level: string | null }[],
    generation: [] as EpisodeInput[], reviews: [] as ReviewInput[], asks: [] as AskInput[],
    levels: [] as LevelInput[],
    structured: [] as PromptSpec[], listening: [] as string[][], workDirs: [] as string[],
    askPrompts: [] as PromptSpec[], audioPrompts: [] as PromptSpec[], spokenTexts: [] as string[],
    uploads: [] as { fileKey: string; durationMs: number }[], voices: [] as number[], downloads: [] as string[],
    texts: [] as { chatId: string; text: string }[],
    attempts: [] as CardSend[], sent: [] as CardSend[], failures: [] as { name: string; err: unknown; chatId?: string }[],
    warnings: [] as Record<string, unknown>[],
  };
  const controls = {
    beforeAI: (_prompt: PromptSpec): void | Promise<void> => {},
    beforeCard: (_send: CardSend): void | Promise<void> => {},
    grade: (_hasAudio: boolean): ReviewGradeResult => options.english ? {
      ...gradeFixture, dimensions: { comprehension: 4, grammar: 4, pronunciation: _hasAudio ? 4 : null },
    } : gradeFixture,
    newKnowledge: (episodeId: number) => [
      { key: `episode-${episodeId}`, prompt: "新记忆", reference: "参考" },
    ],
  };
  const strategy: GeneratedLearningStrategy = {
    contentMode: "generated",
    botId, displayName: options.english ? "英语测试" : "历史测试", defaultTopic: "默认专题",
    defaultLevel: options.english ? "L1" : null, dueCardLimit: options.english ? 2 : 1,
    hideTranscriptByDefault: options.english ?? false,
    getVoiceConfig(track) { return { voiceType: "test", speedRatio: track.level === "L1" ? 0.85 : 1 }; },
    outlineSchema,
    buildOutlinePrompt(topic, level) {
      traces.outlines.push({ topic, level });
      return { system: "outline", user: topic };
    },
    episodeSchema,
    buildEpisodePrompt(input) {
      traces.generation.push(input);
      return { system: "episode", user: String(input.episode.id) };
    },
    buildReviewPrompt(input) {
      traces.reviews.push(input);
      return { system: "review", user: "请批改这一集" };
    },
    getReviewSchema(hasAudio) {
      return options.english ? englishReviewSchema(hasAudio) : baseReviewSchema as z.ZodType<ReviewGradeResult>;
    },
    buildAskPrompt(input) {
      traces.asks.push(input);
      return { system: "ask", user: input.question };
    },
    ...(options.english ? {
      evaluateLevelProgress(input: LevelInput) {
        traces.levels.push(input);
        const { currentLevel, currentEaseMode, recentScores, lapseRate14d } = input;
        const targetLevel = { L1: "L2", L2: "L3", L3: "L4" }[currentLevel as "L1" | "L2" | "L3"];
        const suggestLevelUp = Boolean(targetLevel) && recentScores.length === 7
          && recentScores.reduce((sum, score) => sum + score, 0) / 7 >= 3.3
          && lapseRate14d !== null && lapseRate14d < 0.15;
        return {
          suggestLevelUp, ...(suggestLevelUp && targetLevel ? { targetLevel } : {}),
          enableEaseMode: currentEaseMode ? !(recentScores[0]! >= 3)
            : recentScores.length >= 3 && recentScores.slice(0, 3).every((score) => score <= 2),
        };
      },
    } : {}),
  };

  const ai: AiClient = {
    withTempWorkDir: (consume) => withTempWorkDir((dir) => {
      traces.workDirs.push(dir);
      return consume(dir);
    }),
    async generateStructured(prompt, schema) {
      traces.structured.push(prompt);
      await controls.beforeAI(prompt);
      let response: unknown;
      switch (prompt.system) {
        case "outline":
          response = { items: Array.from({ length: options.episodes ?? 5 }, (_, index) => ({
            orderIndex: index + 1, title: `大纲 ${index + 1}`, focusSummary: `焦点 ${index + 1}`,
          })) };
          break;
        case "episode": {
          const episodeId = Number(prompt.user);
          response = {
            title: `生成剧集 ${episodeId}`, scriptText: `朗读 ${episodeId}`, displayTranscript: "原文与词块",
            summary: `摘要 ${episodeId}`, questions: ["问题一", "问题二", "问题三"],
            newKnowledgeItems: controls.newKnowledge(episodeId),
          };
          break;
        }
        case "review":
          response = controls.grade(false);
          break;
        default:
          assert.equal(schema, historyReviewSchema, `Unexpected prompt ${prompt.system}`);
          response = controls.grade(false);
      }
      return schema.parse(response);
    },
    async generateText(prompt) {
      traces.askPrompts.push(prompt);
      return `答：${prompt.user}`;
    },
    async evaluateAudio(prompt, parts, schema) {
      traces.audioPrompts.push(prompt);
      traces.listening.push(await Promise.all(parts.map(async (part) =>
        part.kind === "text" ? part.text : await readFile(part.wavPath, "utf8"))));
      await controls.beforeAI(prompt);
      return schema.parse(controls.grade(true));
    },
    async synthesizeFeishuOpus(text, voice, workDir) {
      traces.spokenTexts.push(text);
      traces.voices.push(voice.speedRatio);
      const opusPath = join(workDir, "episode.opus");
      await writeFile(opusPath, text);
      return { opusPath, durationMs: 96_000 };
    },
    async convertOpusToWav(opusPath, workDir) {
      const wavPath = join(workDir, `audio-${traces.downloads.length}.wav`);
      await writeFile(wavPath, `WAV ${await readFile(opusPath, "utf8")}`);
      return wavPath;
    },
  };
  const feishu: FeishuMessenger = {
    async sendText(chatId, text) {
      traces.texts.push({ chatId, text });
      return `text-${traces.texts.length}`;
    },
    async sendCard(chatId, card, uuid) {
      const send = { chatId, card, uuid };
      const messageId = `card-${traces.attempts.push(send)}`;
      await controls.beforeCard(send);
      traces.sent.push(send);
      return messageId;
    },
    async patchCard() { throw new Error("Unexpected patch"); },
    async uploadOpus(opusPath, fileName, durationMs) {
      assert.ok(traces.spokenTexts.includes(await readFile(opusPath, "utf8")));
      const fileKey = `file-${traces.uploads.length + 1}-${fileName}`;
      traces.uploads.push({ fileKey, durationMs });
      return fileKey;
    },
    async downloadMessageAudio(messageId, fileKey, workDir) {
      traces.downloads.push(messageId);
      const opus = join(workDir, `${messageId}.opus`);
      await writeFile(opus, fileKey);
      return opus;
    },
  };
  const inFlight = new Set<Promise<void>>();
  const ctx: PlatformContext = {
    botId, db, ai, feishu,
    logger: pino({ level: "warn", base: null, timestamp: false }, {
      write(line) { traces.warnings.push(JSON.parse(line)); },
    }),
    runInBackground(name, fn, chatId) {
      const work = Promise.resolve().then(fn).catch((err: unknown) => {
        traces.failures.push({ name, err, ...(chatId ? { chatId } : {}) });
      }).finally(() => inFlight.delete(work));
      inFlight.add(work);
      return work;
    },
  };
  const credentials = { appId: "test-app", appSecret: "test-secret", cronPush: options.cron ?? "0 8 * * *" };
  const plugin = options.historyLibrary
    ? createHistoryBotPlugin({ ...credentials, voiceType: "history-voice", library: options.historyLibrary })
    : createLearningPlugin(strategy, credentials);
  let sequence = 0;
  const textMsg = (text: string, from = owner, receivedAt = new Date()): InboundMessage => {
    const messageId = `msg-${++sequence}`;
    return { kind: "text", eventId: `ev-${messageId}`, messageId, ...from, receivedAt, text };
  };
  const audioMsg = (fileKey: string, receivedAt = new Date()): InboundMessage => {
    const messageId = `msg-${++sequence}`;
    return { kind: "audio", eventId: `ev-${messageId}`, messageId, ...owner, receivedAt, fileKey, durationMs: 1_500 };
  };
  const receive = (msg: InboundMessage) => plugin.onMessage(ctx, msg);
  const message = (text: string, from = owner) => receive(textMsg(text, from));
  const action = (value: LearningCardAction, from = owner) => plugin.onCardAction!(ctx, {
    eventId: `callback-${++sequence}`, messageId: "old-card", ...from, value,
  });
  return {
    db, botId, ctx, plugin, traces, controls, textMsg, audioMsg, receive, message, action,
    ready: () => plugin.onReady!(ctx),
    daily: () => plugin.schedules![0]!.run(ctx),
    drain: async () => { while (inFlight.size) await Promise.all([...inFlight]); },
    tracks: () => db.select().from(learningTracks).where(eq(learningTracks.botId, botId)).orderBy(asc(learningTracks.id)).all(),
    episodes: () => db.select().from(learningEpisodes).where(eq(learningEpisodes.botId, botId)).orderBy(asc(learningEpisodes.id)).all(),
    fsrs: () => db.select().from(learningFsrsCards).where(eq(learningFsrsCards.botId, botId)).orderBy(asc(learningFsrsCards.id)).all(),
    submissions: () => db.select().from(learningSubmissions).where(eq(learningSubmissions.botId, botId))
      .orderBy(asc(learningSubmissions.id)).all(),
    lastText: () => traces.texts.at(-1)?.text,
    lastCard: () => traces.sent.at(-1)!,
  };
}

type Harness = ReturnType<typeof harness>;

function seedCard(h: Harness, cardKey: string, extra: Partial<typeof learningFsrsCards.$inferInsert> = {}) {
  return h.db.insert(learningFsrsCards).values({
    botId: h.botId, openId: owner.openId, trackId: h.tracks().at(-1)!.id,
    cardKey, prompt: "旧提问", reference: "旧参考", dueAt: Date.now() - day, ...extra,
  }).returning().get();
}

const historyFileName = "01-shiji-sample.json";
const historyRawText = await readFile(new URL(`../fixtures/history-library/${historyFileName}`, import.meta.url), "utf8");
const readHistoryFixture = () => loadHistoryLibraryFromEntries([{ fileName: historyFileName, rawText: historyRawText }]);

function seedLegacyHistoryTrack(h: Harness) {
  const track = h.db.insert(learningTracks).values({
    ...owner, botId: "history", topic: "安史之乱", createdAt: morning, updatedAt: morning,
  }).returning().get();
  h.db.insert(learningEpisodes).values({
    botId: track.botId, trackId: track.id, orderIndex: 1, title: "旧大纲", focusSummary: "旧焦点",
  }).run();
  return track;
}

test("history snapshots a volume, serves its original script and reviews only eligible library cards", async (t) => {
  clock(t);
  const library = readHistoryFixture();
  const h = harness(t, { historyLibrary: library });
  const [first, second] = structuredClone(library.topics[0]!.episodes);
  assert.ok(first && second);
  await h.message("/help");
  assert.match(JSON.stringify(h.lastCard().card), /\/catalog.*切换专题.*课程目录.*\/topic <卷名>/);
  for (const command of ["/catalog", "/topic", "课程目录", "切换专题"]) {
    await h.message(command);
    assert.match(JSON.stringify(h.lastCard().card), /📚 课程目录.*1\. 《史记》（2 集）/);
  }
  await h.message("/topic 未知卷");
  assert.match(h.lastText()!, /未找到该卷.*\/catalog/);
  assert.deepEqual(h.tracks(), []);
  assert.equal(h.traces.structured.length, 0);

  await h.message("/topic  Records OF the Grand Historian ");
  assert.equal(h.tracks()[0]!.topic, "史记");
  assert.match(h.lastText()!, /已开启专题《史记》/);
  assert.deepEqual(h.episodes().map((episode) => ({
    status: episode.status, title: episode.title, focus: episode.focusSummary, script: episode.scriptText,
    transcript: episode.displayTranscript, summary: episode.summary, questions: JSON.parse(episode.questionsJson!),
    cards: JSON.parse(episode.newKnowledgeItemsJson!),
  })), [first, second].map((episode) => ({
    status: "planned", title: episode.title, focus: episode.focus, script: episode.audioScript,
    transcript: episode.displayTranscript, summary: episode.summary, questions: [episode.q1, episode.q2, episode.defaultQ3],
    cards: episode.newCards.map(({ cardKey, question, referenceAnswer }) => ({
      key: cardKey, prompt: question, reference: referenceAnswer,
    })),
  })));
  library.topics[0]!.episodes[1]!.audioScript = "本地文件后来修订的文稿";
  const legacy = seedCard(h, "anshi-rebellion", { prompt: "安史之乱旧题", dueAt: morning - 2 * day });

  await h.message("/now");
  assert.equal(h.traces.structured.length, 0);
  assert.deepEqual(h.traces.spokenTexts, [first.audioScript]);
  assert.equal(h.episodes()[0]!.dueCardIdsJson, "[]");
  assert.deepEqual(JSON.parse(h.episodes()[0]!.questionsJson!), [first.q1, first.q2, first.defaultQ3]);
  assert.doesNotMatch(JSON.stringify(h.lastCard().card), /安史之乱旧题/);

  const remediationNote = "补上楚怀王与诸将的约定";
  h.controls.grade = () => ({ ...gradeFixture, needsRemediation: true, remediationNote });
  await h.message("第一条文字");
  await h.receive(h.audioMsg("语音复盘"));
  await h.message("第二条文字");
  assert.equal((await h.action({ action: "submit_review", episodeId: h.episodes()[0]!.id })).toast?.type, "success");
  await h.drain();
  assert.deepEqual(h.traces.listening, [["第一条文字", "WAV 语音复盘", "第二条文字"]]);
  assert.match(h.traces.audioPrompts[0]!.user, /含 1 条语音.*结合听到的内容和文字作答/);
  assert.ok(h.traces.audioPrompts[0]!.user.includes(first.audioScript));
  assert.equal(h.episodes()[0]!.status, "completed");
  assert.equal(h.episodes()[0]!.remediationNote, remediationNote);
  const dueCard = h.fsrs()[1]!;
  assert.equal(dueCard.cardKey, first.newCards[0]!.cardKey);

  h.controls.beforeCard = () => { throw new Error("Feishu unavailable"); };
  await assert.rejects(h.message("/now"), /Feishu unavailable/);
  const ready = h.episodes()[1]!;
  assert.equal(ready.status, "ready");
  assert.equal(ready.scriptText, second.audioScript);
  assert.equal(ready.displayTranscript, `> 上集补漏：${remediationNote}\n\n${second.displayTranscript}`);
  assert.deepEqual(JSON.parse(ready.questionsJson!), [second.q1, second.q2, dueCard.prompt]);
  assert.equal(ready.dueCardIdsJson, JSON.stringify([dueCard.id]));
  assert.equal(h.traces.structured.length, 0);
  assert.deepEqual(h.traces.spokenTexts, [
    first.audioScript, `上集小复盘：${remediationNote}。好了，咱们接着往下讲。\n\n${second.audioScript}`,
  ]);

  h.controls.beforeCard = () => {};
  await h.message("/now");
  const pushed = h.episodes()[1]!;
  assert.equal(pushed.status, "pushed");
  assert.equal(pushed.audioFileKey, ready.audioFileKey);
  assert.equal(h.traces.uploads.length, 2);
  assert.ok(JSON.stringify(h.lastCard().card).includes(dueCard.prompt));
  await h.message("/ask 刘邦如何离席？");
  const ask = h.traces.askPrompts.at(-1)!;
  assert.match(ask.system, /优先根据本集原稿.*明确说明原稿未涵盖/);
  assert.ok(ask.user.includes(`本集原稿：\n${second.audioScript}`));
  assert.ok(!ask.user.includes(remediationNote));
  assert.equal(h.traces.structured.length, 0);

  h.controls.grade = () => ({ ...gradeFixture, reviewedCardRatings: [{ cardId: dueCard.id, rating: 4 }] });
  await textReview(h);
  assert.match(h.traces.structured[0]!.user, /第 3 问为独立的到期复习题/);
  assert.ok(h.traces.structured[0]!.user.includes(dueCard.reference));
  assert.equal(h.traces.structured.length, 1);
  assert.deepEqual(h.fsrs()[0], legacy);
  assert.equal(h.fsrs()[1]!.reps, dueCard.reps + 1);
  await h.message("/now");
  assert.equal(h.tracks()[0]!.status, "completed");
  assert.match(JSON.stringify(h.lastCard().card), /专题完结.*完成复盘 2 集.*\/topic <卷名>/);
});

test("an empty history library skips daily work and explains setup while English can still deliver", async (t) => {
  clock(t);
  const h = harness(t, { historyLibrary: { topics: [] } });
  await h.message("/start", secondUser);
  assert.match(h.lastText()!, /尚未导入.*pnpm history:import/);
  assert.deepEqual(h.tracks(), []);
  seedLegacyHistoryTrack(h);
  await h.ready();
  await h.daily();
  assert.equal(h.traces.texts.length, 1);
  assert.deepEqual(h.traces.failures, []);
  for (const command of ["/start", "/now", "/topic", "/catalog", "课程目录", "切换专题", "/topic 史记"]) {
    await h.message(command);
    assert.match(h.lastText()!, /尚未导入.*pnpm history:import/);
  }
  assert.equal(h.episodes()[0]!.status, "planned");
  assert.deepEqual(h.traces.structured, []);
  assert.deepEqual(h.traces.uploads, []);
  assert.deepEqual(h.traces.sent, []);
  const english = harness(t, { english: true, db: h.db });
  for (const command of ["/catalog", "课程目录"]) {
    await english.message(command);
    assert.equal(english.lastText(), "当前课程不支持本地目录，请发送 /topic <你想学的主题>。");
  }
  assert.deepEqual(english.tracks(), []);
  assert.deepEqual(english.traces.structured, []);
  await english.message("/now");
  assert.equal(english.episodes()[0]!.status, "pushed");
  assert.equal(english.traces.structured.length, 2);
  const unsupported = await english.action({ action: "select_topic", topicId: "shiji" });
  assert.deepEqual(unsupported.toast, { type: "error", content: "当前课程不支持本地目录。" });
});

test("legacy history outlines require a catalog switch and library snapshots roll back together", async (t) => {
  clock(t);
  const h = harness(t, { historyLibrary: readHistoryFixture() });
  const oldTrack = seedLegacyHistoryTrack(h);
  const oldEpisode = h.episodes()[0]!;
  await h.message("/now");
  assert.match(h.lastText()!, /旧版历史轨道.*\/topic <卷名>.*切换至新书目/);
  await h.ready();
  const notices = h.traces.texts.length;
  assert.equal(notices, 2);
  await h.daily();
  assert.equal(h.traces.texts.length, notices);
  assert.deepEqual(h.episodes(), [oldEpisode]);
  assert.deepEqual(h.traces.structured, []);
  assert.deepEqual(h.traces.uploads, []);

  h.db.$client.exec(`
    CREATE TRIGGER reject_snapshot BEFORE INSERT ON learning_episodes
    WHEN NEW.order_index = 2 BEGIN SELECT RAISE(ABORT, 'snapshot insert failed'); END;
  `);
  const selectTopic = h.textMsg("/topic 史记");
  await assert.rejects(h.receive(selectTopic), /snapshot insert failed/);
  assert.deepEqual(h.episodes(), [oldEpisode]);
  assert.deepEqual(h.tracks().map(({ id, status }) => [id, status]), [[oldTrack.id, "active"]]);
  assert.equal(hasProcessedEvent(h.db, h.botId, selectTopic.messageId), false);
  h.db.$client.exec("DROP TRIGGER reject_snapshot");
  await h.receive(selectTopic);
  assert.deepEqual(h.tracks().map(({ topic, status }) => [topic, status]), [["安史之乱", "archived"], ["史记", "active"]]);
  assert.deepEqual(h.episodes().map(({ status }) => status), ["planned", "planned", "planned"]);
  assert.deepEqual(h.traces.structured, []);
});

function savedFeedback(episode: LearningEpisode): ReviewGradeResult {
  assert.ok(episode.feedbackJson);
  return JSON.parse(episode.feedbackJson) as ReviewGradeResult;
}

test("validates catalog command arguments and card payloads at the boundary", () => {
  for (const command of ["/catalog", "/topic", "课程目录", "切换专题"]) {
    assert.deepEqual(parseLearningCommand(command, true), { kind: "catalog" });
  }
  for (const allowTopicListing of [true, false]) {
    assert.deepEqual(parseLearningCommand("/catalog 史记", allowTopicListing), {
      kind: "invalid", reason: "/catalog 无需参数。",
    });
  }
  assert.deepEqual(LearningCardActionSchema.parse({ action: "catalog_episodes", topicId: " shiji ", page: 1 }),
    { action: "catalog_episodes", topicId: "shiji", page: 1 });
  for (const value of [
    { action: "catalog_topics", page: 0 },
    { action: "catalog_topics", page: 1.5 },
    { action: "catalog_episodes", topicId: "shiji", page: "1" },
    { action: "select_topic", topicId: " " },
  ]) {
    assert.equal(LearningCardActionSchema.safeParse(value).success, false);
  }
});

test("history catalog paginates in place, binds the first visitor, and switches volumes without resetting the current one", async (t) => {
  clock(t);
  const sample = readHistoryFixture().topics[0]!.episodes[0]!;
  const library: HistoryLibrary = { topics: Array.from({ length: 8 }, (_, index) => {
    const number = index + 1;
    return {
      id: `volume-${number}`, title: `第 ${number} 卷`,
      episodes: Array.from({ length: number === 7 ? 12 : 1 }, (_, episodeIndex) => ({
        ...sample, orderIndex: episodeIndex + 1, title: `故事 ${episodeIndex + 1}`, audioScript: "史".repeat(1932),
        newCards: sample.newCards.map((item, cardIndex) => ({
          ...item, cardKey: `lib:${number}-${episodeIndex}-${cardIndex}`,
        })),
      })),
    };
  }) };
  const h = harness(t, { historyLibrary: library });
  const buttonValue = (card: CardSend["card"], label: string) => {
    const button = cardButtonRows(card).flat().find((button) => button.label === label);
    assert.ok(button, `Missing button ${label}`);
    return button.value;
  };
  const otherChat = { ...owner, chatId: "chat-other" };
  const otherUser = { ...owner, openId: secondUser.openId };

  await h.message("/catalog");
  const first = h.lastCard().card;
  assert.match(JSON.stringify(first), /📚 课程目录 · 第 1\/2 页.*6\. 《第 6 卷》（1 集）/);
  assert.doesNotMatch(JSON.stringify(first), /第 7 卷|上一页/);
  assert.deepEqual(h.tracks(), []);
  for (const from of [otherChat, otherUser]) {
    for (const value of [
      buttonValue(first, "下一页"), buttonValue(first, "看目录"), buttonValue(first, "学习本卷"),
    ]) {
      const rejected = await h.action(value, from);
      assert.deepEqual(rejected.toast, { type: "error", content: "请在本人已绑定的单聊中操作。" });
      assert.equal(rejected.card, undefined);
    }
  }
  await h.message("/catalog", otherChat);
  assert.equal(h.traces.sent.length, 1);

  const second = (await h.action(buttonValue(first, "下一页"))).card!;
  assert.match(JSON.stringify(second), /📚 课程目录 · 第 2\/2 页.*7\. 《第 7 卷》（12 集）.*8\. 《第 8 卷》/);
  assert.doesNotMatch(JSON.stringify(second), /第 6 卷|下一页/);
  assert.deepEqual((await h.action(buttonValue(second, "上一页"))).card, first);
  assert.deepEqual((await h.action({ action: "catalog_topics", page: 99 })).card, second);
  for (const value of [
    { action: "catalog_episodes", topicId: "unknown", page: 1 },
    { action: "select_topic", topicId: "第 7 卷" },
  ] as const) {
    assert.equal((await h.action(value)).toast?.type, "error");
  }

  const episodePage = buttonValue(second, "看目录");
  const seventh = (await h.action(episodePage)).card!;
  assert.match(JSON.stringify(seventh), /📖 第 7 卷（共 12 集 · 第 1\/2 页）.*第 1 集 · 故事 1（约 8\.4 分钟）.*第 10 集/);
  assert.doesNotMatch(JSON.stringify(seventh), /第 11 集|✅|🎧|⏭|⬜|史{2}/);
  const later = (await h.action(buttonValue(seventh, "下一页"))).card!;
  assert.match(JSON.stringify(later), /第 2\/2 页.*第 11 集.*第 12 集/);
  assert.doesNotMatch(JSON.stringify(later), /第 10 集|下一页/);
  assert.deepEqual((await h.action({ action: "catalog_episodes", topicId: "volume-7", page: 99 })).card, later);
  assert.deepEqual((await h.action(buttonValue(later, "上一页"))).card, seventh);
  assert.deepEqual((await h.action(buttonValue(later, "返回书目"))).card, second);

  const select = buttonValue(later, "学习本卷");
  const selected = await h.action(select);
  assert.deepEqual(selected.toast, {
    type: "success", content: "已切换到《第 7 卷》，发送 /now 或点击「听今日课程」开始收听",
  });
  assert.match(JSON.stringify(selected.card), /第 2\/2 页.*《第 7 卷》（12 集） · 当前学习中/);
  assert.equal(cardButtonRows(selected.card!)[0]!.length, 1);
  const original = h.tracks()[0]!;
  assert.deepEqual({ chatId: original.chatId, openId: original.openId }, owner);
  assert.equal(h.episodes().length, 12);

  const statuses = ["completed", "pushed", "collecting", "ready", "skipped", "planned"] as const;
  const markers = ["✅", "🎧", "🎧", "🎧", "⏭", "⬜"];
  for (const [index, status] of statuses.entries()) {
    h.db.update(learningEpisodes).set({ status }).where(eq(learningEpisodes.id, h.episodes()[index]!.id)).run();
  }
  const active = (await h.action(episodePage)).card!;
  for (const [index, marker] of markers.entries()) {
    assert.ok(JSON.stringify(active).includes(`${marker} 第 ${index + 1} 集 · 故事 ${index + 1}`));
  }
  assert.doesNotMatch(JSON.stringify(active), /学习本卷/);
  const originalEpisodes = h.episodes();
  const repeated = await h.action(select);
  assert.deepEqual(repeated.toast, { type: "info", content: "当前已在学习《第 7 卷》" });
  assert.deepEqual(repeated.card, selected.card);
  assert.deepEqual(h.tracks(), [original]);
  assert.deepEqual(h.episodes(), originalEpisodes);

  const switched = await h.action(buttonValue(selected.card!, "学习本卷"));
  assert.match(JSON.stringify(switched.card), /《第 8 卷》（1 集） · 当前学习中/);
  assert.deepEqual(h.tracks().map(({ topic, status }) => [topic, status]), [
    ["第 7 卷", "archived"], ["第 8 卷", "active"],
  ]);
  assert.deepEqual(h.episodes().slice(0, 12), originalEpisodes);
  assert.deepEqual(h.traces.structured, []);
  assert.deepEqual(h.traces.uploads, []);
  assert.equal(h.traces.sent.length, 1);
});

test("history catalog selection respects delivery and grading locks", async (t) => {
  clock(t);
  const library = readHistoryFixture();
  const another = structuredClone(library.topics[0]!);
  another.id = "another";
  another.title = "另一卷";
  library.topics.push(another);
  const h = harness(t, { historyLibrary: library });
  await h.message("/start");
  const select = { action: "select_topic", topicId: another.id } as const;
  const sending = waitPoint();
  const sent = waitPoint();
  h.controls.beforeCard = async () => { sending.resolve(); await sent.promise; };
  const push = h.message("/now");
  await sending.promise;
  try {
    const result = await h.action(select);
    assert.equal(result.toast?.type, "warning");
    assert.match(result.toast.content, /正在准备或发送课程/);
    assert.equal(h.tracks().length, 1);
  } finally {
    sent.resolve();
    await push;
  }

  await h.message("待批改的作答");
  const grading = waitPoint();
  const graded = waitPoint();
  h.controls.beforeAI = async () => { grading.resolve(); await graded.promise; };
  const submit = h.action({ action: "submit_review", episodeId: h.episodes()[0]!.id });
  await grading.promise;
  try {
    const result = await h.action(select);
    assert.equal(result.toast?.type, "warning");
    assert.match(result.toast.content, /正在批改/);
    assert.equal(h.tracks().length, 1);
  } finally {
    graded.resolve();
    await submit;
    await h.drain();
  }
  assert.equal((await h.action(select)).toast?.type, "success");
});

function cardElements(card: CardSend["card"]) {
  return (card.body as { elements: Record<string, unknown>[] }).elements;
}

async function textReview(h: Harness, answer = "文字作答") {
  await h.message(answer);
  await h.message("/submit");
  await h.drain();
}

test("binds on /start or first /topic, rejects foreign callbacks and only rebinds a chat on /start", async (t) => {
  const h = harness(t);
  const start = h.textMsg("/start");
  await h.receive(start);
  assert.match(h.lastText()!, /默认专题/);
  assert.deepEqual(h.tracks().map(({ topic, openId, chatId, level }) => ({ topic, openId, chatId, level })),
    [{ topic: "默认专题", ...owner, level: null }]);
  assert.equal(h.episodes().length, 5);
  assert.ok(hasProcessedEvent(h.db, h.botId, start.messageId));
  await h.receive(start);
  assert.equal(h.traces.outlines.length, 1);
  await h.message("/start");
  assert.equal(h.traces.outlines.length, 1);

  const english = harness(t, { english: true, db: h.db });
  await english.message("  /topic  Travel\nEnglish  ");
  assert.deepEqual(english.traces.outlines, [{ topic: "Travel\nEnglish", level: "L1" }]);
  assert.equal(english.tracks().length, 1);
  assert.equal(english.tracks()[0]!.level, "L1");

  await h.message("/now");
  const id = h.episodes()[0]!.id;
  const textCount = h.traces.texts.length;
  const cardCount = h.traces.attempts.length;
  const newChat = { ...owner, chatId: "another-chat" };
  for (const text of ["/topic 不该切换", "不接受的作答"]) {
    const msg = h.textMsg(text, newChat);
    await h.receive(msg);
    assert.deepEqual(h.traces.warnings.at(-1), {
      level: 40, ...newChat, messageId: msg.messageId, msg: "Ignored message from unbound chat",
    });
  }
  for (const outsider of [{ ...owner, openId: "another-user" }, newChat]) {
    const response = await h.action({ action: "skip_episode", episodeId: id }, outsider);
    assert.equal(response.toast?.type, "error");
    assert.deepEqual(h.traces.warnings.at(-1), {
      level: 40, ...outsider, messageId: "old-card", msg: "Rejected card action from unbound user or chat",
    });
  }
  assert.equal(h.traces.texts.length, textCount);
  assert.equal(h.traces.attempts.length, cardCount);
  assert.equal(h.tracks().length, 1);
  assert.equal(h.submissions().length, 0);
  assert.equal(h.episodes()[0]!.status, "pushed");
  const rebind = h.textMsg("/start", newChat);
  await h.receive(rebind);
  assert.ok(hasProcessedEvent(h.db, h.botId, rebind.messageId));
  assert.equal(h.tracks()[0]!.chatId, newChat.chatId);
  assert.equal(h.traces.outlines.length, 1);
  assert.equal((await h.action({ action: "skip_episode", episodeId: id })).toast?.type, "error");
  await h.message("新会话的作答", newChat);
  assert.equal(h.submissions().length, 1);
});

test("invalid first commands produce errors without calling the model or claiming the binding", async (t) => {
  const h = harness(t);
  const outsider = { chatId: "other-chat", openId: "other-user" };
  for (const [command, expected] of [["/topic", /请发送 \/topic/], ["/unknown", /未知命令/]] as const) {
    await h.message(command, outsider);
    assert.match(h.lastText()!, expected);
    assert.deepEqual(h.traces.structured, []);
    assert.deepEqual(h.traces.asks, []);
    assert.deepEqual(h.tracks(), []);
    assert.deepEqual(h.episodes(), []);
  }

  await h.message("/topic 指定专题");
  assert.deepEqual(h.traces.outlines, [{ topic: "指定专题", level: null }]);
  assert.equal(h.traces.structured.length, 1);
  assert.deepEqual(h.tracks().map(({ topic, openId, chatId }) => ({ topic, openId, chatId })),
    [{ topic: "指定专题", ...owner }]);
});

test("binds on ordinary first messages and keeps command errors out of submissions", async (t) => {
  const h = harness(t);
  await h.message("新手如何开始？");
  assert.equal(h.tracks()[0]!.topic, "默认专题");
  assert.equal(h.lastText(), "答：新手如何开始？");
  await h.message("/now");
  for (const [command, expected] of [
    ["/topic", /请发送 \/topic/], ["/ask ", /请发送 \/ask/], ["/level L5", /\/level L1/],
    ["/stuff", /未知命令/], ["/now more", /无需参数/], ["/level L2", /不支持/],
  ] as const) {
    await h.message(command);
    assert.match(h.lastText()!, expected);
  }
  assert.equal(h.submissions().length, 0);
  await h.message("/submit");
  assert.match(h.lastText()!, /请先发送语音或文字作答/);
  assert.equal(h.traces.reviews.length, 0);
});

test("changes topics atomically, preserves memory, and inherits the English level cycle and ease mode", async (t) => {
  const setTime = clock(t);
  const h = harness(t, { english: true });
  await h.message("/start");
  const original = h.tracks()[0]!;
  h.db.update(learningTracks).set({ easeMode: 1 }).where(eq(learningTracks.id, original.id)).run();
  const card = seedCard(h, "remember");
  await h.message("/now");
  await h.message("已作答但没有提交");

  const failing = h.textMsg("/topic 失败专题");
  h.db.$client.exec(`
    CREATE TRIGGER reject_outline BEFORE INSERT ON learning_episodes
    WHEN NEW.track_id > ${original.id} BEGIN SELECT RAISE(ABORT, 'outline write failed'); END;
  `);
  await assert.rejects(h.receive(failing), /outline write failed/);
  assert.equal(h.tracks()[0]!.status, "active");
  assert.equal(h.tracks().length, 1);
  assert.equal(hasProcessedEvent(h.db, h.botId, failing.messageId), false);
  h.db.$client.exec("DROP TRIGGER reject_outline");

  setTime(morning + day);
  const switched = h.textMsg("/topic 旅行沟通");
  await h.receive(switched);
  assert.ok(hasProcessedEvent(h.db, h.botId, switched.messageId));
  assert.deepEqual(h.tracks().map(({ status, topic, level, levelStartedAt, easeMode }) =>
    [status, topic, level, levelStartedAt, easeMode]), [
    ["archived", "默认专题", "L1", original.levelStartedAt, 1],
    ["active", "旅行沟通", "L1", original.levelStartedAt, 1],
  ]);
  assert.deepEqual(h.fsrs(), [card]);
  assert.equal(h.episodes()[0]!.status, "collecting");
  assert.match((await h.action({ action: "submit_review", episodeId: h.episodes()[0]!.id })).toast!.content, /已失效/);
});

test("08:00 Shanghai, startup and catch-up share one push per learner/day even after changing topics", async (t) => {
  const setTime = clock(t, morning - 1);
  const h = harness(t);
  await h.ready(); // No binding.
  await h.message("/start");
  assert.deepEqual(h.plugin.schedules?.map(({ cron }) => cron), ["* * * * *"]);
  await Promise.all([h.ready(), h.daily()]);
  assert.equal(h.traces.generation.length, 0);
  const enter = waitPoint();
  const release = waitPoint();
  h.controls.beforeAI = async ({ system }) => {
    if (system !== "episode") return;
    enter.resolve();
    await release.promise;
  };
  setTime(morning);
  const push = h.daily();
  await enter.promise;
  try {
    await Promise.all([h.ready(), h.daily(), h.message("/now")]);
    assert.match(h.lastText()!, /正在准备或发送课程/);
    assert.equal(h.traces.generation.length, 1);
    assert.equal(h.episodes()[0]!.status, "planned");
  } finally {
    release.resolve();
    await push;
  }
  const episode = h.episodes()[0]!;
  assert.equal(episode.status, "pushed");
  assert.equal(episode.pushedAt, morning);
  assert.equal(episode.cardMessageId, "card-1");
  assert.equal(h.tracks()[0]!.lastDailyPushDate, "2030-01-02");
  assert.equal(h.lastCard().uuid, `history-daily-2030-01-02-episode-${episode.id}`);
  assert.deepEqual(cardElements(h.lastCard().card)[0], {
    tag: "audio", audio_id: `ep_audio_${episode.id}`,
    file_key: episode.audioFileKey, show_time: true,
  });
  assert.ok(!cardElements(h.lastCard().card).some(({ tag }) => tag === "collapsible_panel"));
  await assert.rejects(access(h.traces.workDirs[0]!), { code: "ENOENT" });

  await h.message("/topic 新专题");
  await h.daily();
  assert.equal(h.traces.sent.length, 1);
  assert.equal(h.tracks()[0]!.status, "archived");
  assert.equal(h.tracks()[1]!.lastDailyPushDate, null);
  await h.message("/now");
  assert.equal(h.lastCard().uuid, undefined);
  assert.equal(h.tracks()[1]!.lastDailyPushDate, null);

  const english = harness(t, { english: true, db: h.db });
  await english.message("/start");
  await english.ready();
  const englishEpisode = english.episodes()[0]!;
  assert.equal(english.lastCard().uuid, `english-daily-2030-01-02-episode-${englishEpisode.id}`);
  assert.equal(english.tracks()[0]!.lastDailyPushDate, "2030-01-02");
  const panel = cardElements(english.lastCard().card).find(({ tag }) => tag === "collapsible_panel");
  assert.deepEqual(panel, {
    tag: "collapsible_panel", expanded: false, header: { title: { tag: "plain_text", content: "展开原文与词块" } },
    elements: [{ tag: "div", text: { tag: "plain_text", content: "原文与词块" } }],
  });
  assert.deepEqual(english.plugin.cardActionSchema!.parse({ action: "submit_review", episodeId: englishEpisode.id }),
    { action: "submit_review", episodeId: englishEpisode.id });
  assert.equal(english.plugin.cardActionSchema!.safeParse({ action: "skip_episode", episodeId: 0 }).success, false);
  assert.equal(english.plugin.cardActionSchema!.safeParse({ action: "confirm_level_up", trackId: 1, targetLevel: "L1" }).success, false);

  setTime(morning + day);
  const blocking = h.episodes().find(({ status, trackId }) => status === "pushed" && trackId === h.tracks()[1]!.id)!;
  const aiCalls = h.traces.structured.length;
  const ttsCalls = h.traces.voices.length;
  await h.daily();
  assert.equal(h.lastCard().uuid, `history-daily-2030-01-03-reminder-${blocking.id}`);
  assert.match(JSON.stringify(h.lastCard().card), /复习提醒/);
  assert.equal(h.tracks()[1]!.lastDailyPushDate, "2030-01-03");
  assert.equal(h.traces.structured.length, aiCalls);
  assert.equal(h.traces.voices.length, ttsCalls);
  await h.ready();
  assert.equal(h.traces.sent.length, 3);
});

test("uses the injected Shanghai hour and minute across the local day boundary", async (t) => {
  const setTime = clock(t, Date.parse("2030-01-01T15:59:59Z"));
  const h = harness(t, { cron: "15 0 * * *" });
  await h.message("/start");
  await h.ready();
  assert.equal(h.tracks()[0]!.lastDailyPushDate, "2030-01-01");
  setTime(Date.parse("2030-01-01T16:14:59Z"));
  await h.daily();
  assert.equal(h.traces.sent.length, 1);
  setTime(Date.parse("2030-01-01T16:15:00Z"));
  await h.daily();
  assert.match(h.lastCard().uuid!, /daily-2030-01-02-reminder/);
});

for (const recovery of ["catchup", "/now"] as const) {
  test(`preserves ready after interrupted send and reuses the uploaded audio via ${recovery}`, async (t) => {
    clock(t);
    const h = harness(t);
    await h.message("/start");
    h.controls.beforeCard = () => { throw new Error("Feishu unavailable"); };
    await h.daily();
    assert.match(String(h.traces.failures.at(-1)?.err), /Feishu unavailable/);
    const ready = h.episodes()[0]!;
    assert.equal(ready.status, "ready");
    assert.ok(ready.audioFileKey);
    assert.equal(ready.cardMessageId, null);
    assert.equal(h.tracks()[0]!.lastDailyPushDate, null);
    assert.equal(h.traces.uploads.length, 1);
    assert.equal(h.traces.voices.length, 1);
    await assert.rejects(access(h.traces.workDirs[0]!), { code: "ENOENT" });

    h.controls.beforeCard = () => {};
    const request = h.textMsg("/now");
    if (recovery === "catchup") await h.daily();
    else await h.receive(request);
    assert.equal(h.episodes()[0]!.status, "pushed");
    assert.equal(h.episodes()[0]!.audioFileKey, ready.audioFileKey);
    assert.equal(h.traces.uploads.length, 1);
    assert.equal(h.traces.generation.length, 1);
    assert.equal(h.traces.voices.length, 1);
    assert.deepEqual(h.traces.attempts[0]!.card, h.lastCard().card);
    if (recovery === "catchup") {
      assert.equal(h.traces.attempts[0]!.uuid, h.lastCard().uuid);
      assert.equal(h.tracks()[0]!.lastDailyPushDate, "2030-01-02");
    } else {
      assert.equal(h.lastCard().uuid, undefined);
      assert.ok(hasProcessedEvent(h.db, h.botId, request.messageId));
      assert.equal(h.tracks()[0]!.lastDailyPushDate, null);
    }
  });
}

test("sends completion after the final review, records the daily result, and only counts this track", async (t) => {
  clock(t);
  const h = harness(t, { episodes: 1 });
  await h.message("/start");
  seedCard(h, "prior-track");
  await h.message("/topic 新轨道");
  await h.message("/now");
  await textReview(h);
  const current = h.tracks()[1]!;
  assert.equal(h.traces.generation[0]!.isLastEpisodeInTrack, true);
  assert.equal(h.fsrs().length, 2);
  h.controls.beforeCard = () => { throw new Error("Completion send interrupted"); };
  await h.daily();
  assert.match(String(h.traces.failures.at(-1)?.err), /Completion send interrupted/);
  assert.equal(h.tracks()[1]!.status, "active");
  h.controls.beforeCard = () => {};
  await h.daily();
  assert.equal(h.tracks()[1]!.status, "completed");
  assert.equal(h.tracks()[1]!.lastDailyPushDate, "2030-01-02");
  assert.equal(h.lastCard().uuid, `history-daily-2030-01-02-complete-${current.id}`);
  assert.match(JSON.stringify(h.lastCard().card), /完成复盘 1 集，收录 1 张记忆卡片/);
  const sends = h.traces.sent.length;
  await h.ready();
  await h.message("/now");
  assert.equal(h.traces.sent.length, sends);
  assert.match(h.lastText()!, /当前专题已结束/);
  await h.message("/topic 同日再开");
  await h.daily();
  assert.equal(h.traces.sent.length, sends);
});

test("resends saved feedback after delivery failure, with fast, failed, and over-budget outcomes", async (t) => {
  clock(t, morning, true);
  const h = harness(t);
  await h.message("/start");
  await h.message("/now");
  const episodeId = h.episodes()[0]!.id;
  const submit = () => h.action({ action: "submit_review", episodeId });
  h.controls.beforeCard = () => { throw new Error("feedback unavailable"); };
  await textReview(h);
  assert.equal(h.episodes()[0]!.status, "completed");
  assert.equal(h.episodes()[0]!.reviewRating, 4);
  assert.equal(h.episodes()[0]!.reviewScore, 3.75);
  const saved = h.episodes()[0]!.feedbackJson;
  const originalCard = h.traces.attempts.at(-1)!.card;
  const memory = h.fsrs();
  assert.equal(h.traces.failures[0]!.name, "grade_episode");
  assert.equal(h.traces.failures[0]!.chatId, owner.chatId);

  const failed = await submit();
  assert.equal(failed.toast?.type, "error");
  assert.match(failed.toast!.content, /重发失败/);
  await h.drain();
  assert.match(String(h.traces.failures.at(-1)!.err), /feedback unavailable/);

  h.controls.beforeCard = () => {};
  assert.equal((await submit()).toast?.content, "批改已完成，已重新发送反馈卡片");
  assert.deepEqual(h.lastCard().card, originalCard);

  const sending = waitPoint();
  const finishSend = waitPoint();
  h.controls.beforeCard = async () => {
    sending.resolve();
    await finishSend.promise;
  };
  const sentCount = h.traces.sent.length;
  const slowResponse = submit();
  await sending.promise;
  t.mock.timers.tick(2_900);
  assert.equal((await slowResponse).toast?.content, "批改已完成，正在重新发送反馈卡片");
  assert.equal(h.traces.sent.length, sentCount);
  finishSend.resolve();
  await h.drain();
  assert.equal(h.traces.sent.length, sentCount + 1);
  assert.deepEqual(h.lastCard().card, originalCard);

  h.controls.beforeCard = () => {};
  await h.message("/submit");
  assert.equal(h.lastText(), "批改已完成，已重新发送反馈卡片");
  assert.deepEqual(h.lastCard().card, originalCard);
  assert.equal(h.episodes()[0]!.feedbackJson, saved);
  assert.deepEqual(h.fsrs(), memory);
  assert.equal(h.traces.reviews.length, 1);

  await h.message("/now");
  assert.match((await submit()).toast!.content, /已失效/);
  assert.match((await h.action({ action: "skip_episode", episodeId })).toast!.content, /已失效/);
  assert.equal(h.episodes()[1]!.status, "pushed");
  await h.message("/submit");
  assert.match(h.lastText()!, /请先发送语音或文字作答/);
  assert.equal(h.traces.reviews.length, 1);
});

test("snapshots the first ten mixed answers, rejects grading conflicts, and retries after failed listening", async (t) => {
  clock(t);
  const h = harness(t, { english: true });
  await h.message("/start");
  await h.message("/now");
  const episodeId = h.episodes()[0]!.id;
  const text = h.textMsg("第 2 条");
  const audio = h.audioMsg("voice-1", new Date(morning - 1));
  const moreAudio = h.audioMsg("voice-5");
  await h.receive(text);
  assert.match(h.lastText()!, /已收到作答/);
  await h.receive(text);
  await h.receive(audio);
  for (let index = 3; index <= 12; index++) {
    if (index === 5) await h.receive(moreAudio);
    else await h.message(`第 ${index} 条`);
  }
  assert.equal(h.episodes()[0]!.status, "collecting");
  assert.equal(h.submissions().length, 12);
  assert.deepEqual(h.submissions().slice(0, 2).map(({ kind, sourceMessageId, durationMs }) => ({ kind, sourceMessageId, durationMs })), [
    { kind: "text", sourceMessageId: text.messageId, durationMs: null },
    { kind: "audio", sourceMessageId: audio.messageId, durationMs: 1_500 },
  ]);
  assert.ok(hasProcessedEvent(h.db, h.botId, text.messageId));
  assert.ok(hasProcessedEvent(h.db, h.botId, audio.messageId));
  assert.deepEqual(h.traces.downloads, []);

  const listening = waitPoint();
  const resume = waitPoint();
  h.controls.beforeAI = async ({ system }) => {
    if (system !== "review") return;
    listening.resolve();
    await resume.promise;
    throw new Error("Listening failed");
  };
  const review = h.action({ action: "submit_review", episodeId });
  // Insert a valid row after the snapshot but before the tracked task starts reading it.
  h.db.insert(learningSubmissions).values({
    episodeId, botId: h.botId, kind: "text", contentText: "晚到的记录",
    sourceMessageId: "late-delivery", createdAt: morning - 2,
  }).run();
  assert.match((await review).toast!.content, /已提交/);
  await listening.promise;
  try {
    assert.deepEqual(h.traces.listening[0], [
      "WAV voice-1", "第 2 条", "第 3 条", "第 4 条", "WAV voice-5",
      "第 6 条", "第 7 条", "第 8 条", "第 9 条", "第 10 条",
    ]);
    assert.equal(h.traces.reviews[0]!.audioCount, 2);
    await access(h.traces.workDirs.at(-1)!);
    assert.equal((await h.action({ action: "submit_review", episodeId })).toast!.content, "正在批改中，请勿重复提交");
    await h.message("/submit");
    assert.equal(h.lastText(), "正在批改中，请勿重复提交");
    for (const msg of [h.textMsg("挡住这条"), h.audioMsg("blocked-audio")]) {
      await h.receive(msg);
      assert.equal(h.lastText(), "正在批改中，请等待反馈返回");
    }
    assert.equal((await h.action({ action: "skip_episode", episodeId })).toast!.content, "正在批改中，无法跳过");
    await h.message("/skip");
    assert.equal(h.lastText(), "正在批改中，无法跳过");
    for (const command of ["/topic 不能切题", "/level L2"]) {
      await h.message(command);
      assert.equal(h.lastText(), "正在批改中，请等待反馈返回");
    }
    assert.equal(h.tracks().length, 1);
    assert.equal(h.tracks()[0]!.level, "L1");
    assert.equal(h.submissions().length, 13);
  } finally {
    resume.resolve();
    await h.drain();
  }
  assert.match(String(h.traces.failures[0]!.err), /Listening failed/);
  assert.equal(h.episodes()[0]!.status, "collecting");
  assert.equal(h.episodes()[0]!.feedbackJson, null);
  assert.deepEqual(h.fsrs(), []);
  await assert.rejects(access(h.traces.workDirs.at(-1)!), { code: "ENOENT" });

  h.controls.beforeAI = () => {};
  h.controls.grade = () => ({
    ...gradeFixture, dimensions: { comprehension: 4, grammar: 2, pronunciation: 2 },
  });
  const submit = h.textMsg("/submit");
  await h.receive(submit);
  await h.drain();
  assert.equal(h.episodes()[0]!.status, "completed");
  assert.equal(h.episodes()[0]!.reviewScore, 2.67);
  assert.equal(h.episodes()[0]!.reviewRating, 3);
  assert.equal(savedFeedback(h.episodes()[0]!).dimensions?.pronunciation, 2);
  assert.match(JSON.stringify(h.lastCard().card), /发音 2 \/ 4/);
  assert.ok(hasProcessedEvent(h.db, h.botId, submit.messageId));
  assert.deepEqual(h.traces.downloads, [audio.messageId, moreAudio.messageId, audio.messageId, moreAudio.messageId]);
  await assert.rejects(access(h.traces.workDirs.at(-1)!), { code: "ENOENT" });
});

test("blocks commands that change generation/send prerequisites and blocks grading during a topic switch", async (t) => {
  clock(t);
  const h = harness(t, { english: true });
  await h.message("/start");
  const sending = waitPoint();
  const release = waitPoint();
  h.controls.beforeCard = async () => {
    sending.resolve();
    await release.promise;
  };
  const push = h.message("/now");
  await sending.promise;
  try {
    assert.equal(h.episodes()[0]!.status, "ready");
    for (const command of ["/skip", "/topic 不可换题", "/level L2"]) {
      await h.message(command);
      assert.match(h.lastText()!, /正在准备或发送课程/);
    }
    await h.ready();
    assert.equal(h.traces.attempts.length, 1);
  } finally {
    release.resolve();
    await push;
  }
  await h.message("待批改的作答");
  const outlining = waitPoint();
  const endOutline = waitPoint();
  h.controls.beforeAI = async ({ system }) => {
    if (system !== "outline") return;
    outlining.resolve();
    await endOutline.promise;
  };
  const topic = h.message("/topic 可以换题");
  await outlining.promise;
  try {
    const response = await h.action({ action: "submit_review", episodeId: h.episodes()[0]!.id });
    assert.match(response.toast!.content, /正在准备或发送课程/);
    assert.equal(h.traces.reviews.length, 0);
    await h.message("不能给即将归档的剧集作答");
    assert.equal(h.submissions().length, 1);
  } finally {
    endOutline.resolve();
    await topic;
  }
  assert.deepEqual(h.tracks().map(({ status }) => status), ["archived", "active"]);
});

test("skip advances immediately and the latest completed review supplies remediation across skipped episodes", async (t) => {
  clock(t);
  const h = harness(t);
  await h.message("/start");
  await h.message("/now");
  h.controls.grade = () => ({ ...gradeFixture, needsRemediation: true, remediationNote: "补讲第一集的遗漏" });
  await textReview(h);
  const first = h.episodes()[0]!;
  await h.message("/now");
  assert.equal(h.traces.generation[1]!.previousRemediationNote, "补讲第一集的遗漏");
  const second = h.episodes()[1]!;
  const skip = await h.action({ action: "skip_episode", episodeId: second.id });
  assert.equal(skip.toast?.type, "success");
  await h.drain();
  assert.equal(h.episodes()[1]!.status, "skipped");
  assert.equal(h.episodes()[2]!.status, "pushed");
  assert.equal(h.traces.generation[2]!.previousRemediationNote, "补讲第一集的遗漏");
  assert.equal(h.traces.generation[2]!.previousOutlineFocus, "焦点 2");
  assert.deepEqual(h.traces.generation[2]!.recentSummaries, [`摘要 ${second.id}`, `摘要 ${first.id}`]);
  assert.equal(h.lastCard().uuid, undefined);
  assert.equal(h.tracks()[0]!.lastDailyPushDate, null);
  assert.deepEqual(h.fsrs().map(({ episodeId }) => episodeId), [first.id]);

  h.controls.grade = () => ({ ...gradeFixture, needsRemediation: false, remediationNote: "不应采用" });
  await textReview(h);
  await h.message("/now");
  const skipMessage = h.textMsg("/skip");
  await h.receive(skipMessage);
  assert.ok(hasProcessedEvent(h.db, h.botId, skipMessage.messageId));
  assert.equal(h.episodes()[3]!.status, "skipped");
  assert.equal(h.episodes()[4]!.status, "pushed");
  assert.equal(h.traces.generation[4]!.previousRemediationNote, null);
  assert.deepEqual(h.fsrs().map(({ episodeId }) => episodeId), [first.id, h.episodes()[2]!.id]);
  await h.message("/skip");
  assert.equal(h.tracks()[0]!.status, "completed");
  assert.equal(h.tracks()[0]!.lastDailyPushDate, null);
  assert.match(JSON.stringify(h.lastCard().card), /完成复盘 2 集，收录 2 张记忆卡片/);
});

test("commits feedback, first whitelisted ratings and upserts atomically with the message record", async (t) => {
  clock(t);
  const h = harness(t, { english: true });
  const other = harness(t, { db: h.db });
  await h.message("/start");
  await other.message("/start");
  const used = seedCard(h, "reviewed", { reps: 2, state: 2, stability: 8, difficulty: 5, lastReviewAt: morning - 7 * day });
  const alsoDue = seedCard(h, "due-second");
  const notUsed = seedCard(h, "known-future", { dueAt: morning + day, reps: 8, learningSteps: 2 });
  const foreign = seedCard(other, "other-bot", { dueAt: morning - 4 * day });
  h.controls.newKnowledge = () => [
    { key: used.cardKey, prompt: "更新被复习的卡", reference: "新参考" },
    { key: notUsed.cardKey, prompt: "更新未抽到的卡", reference: "新参考" },
    { key: "new", prompt: "新卡", reference: "新参考" },
  ];
  await h.message("/now");
  const ep = h.episodes()[0]!;
  assert.deepEqual(h.traces.generation[0]!.dueCards.map(({ id }) => id), [used.id, alsoDue.id]);
  assert.equal(ep.dueCardIdsJson, JSON.stringify([used.id, alsoDue.id]));
  h.db.update(learningEpisodes).set({ dueCardIdsJson: JSON.stringify([used.id, alsoDue.id, foreign.id]) })
    .where(eq(learningEpisodes.id, ep.id)).run();
  h.controls.grade = () => ({
    ...gradeFixture, dimensions: { comprehension: 4, grammar: 3, pronunciation: null },
    reviewedCardRatings: [
      { cardId: foreign.id, rating: 1 }, { cardId: notUsed.id, rating: 1 },
      { cardId: used.id, rating: 4 }, { cardId: used.id, rating: 1 },
    ],
    extraCardsToCreate: [{ key: "extra", prompt: "病句", reference: "更地道的说法" }],
  });

  const answer = h.textMsg("纯文字");
  h.db.$client.exec(`
    CREATE TRIGGER reject_submission_event BEFORE INSERT ON processed_events
    WHEN NEW.event_id = '${h.botId}:msg:${answer.messageId}' BEGIN SELECT RAISE(ABORT, 'dedup write failed'); END;
  `);
  await assert.rejects(h.receive(answer), /dedup write failed/);
  assert.equal(h.episodes()[0]!.status, "pushed");
  assert.deepEqual(h.submissions(), []);
  h.db.$client.exec("DROP TRIGGER reject_submission_event");
  await h.receive(answer);

  const interrupted = h.textMsg("/submit");
  h.db.$client.exec(`
    CREATE TRIGGER reject_review_event BEFORE INSERT ON processed_events
    WHEN NEW.event_id = '${h.botId}:msg:${interrupted.messageId}' BEGIN SELECT RAISE(ABORT, 'review transaction failed'); END;
  `);
  await h.receive(interrupted);
  await h.drain();
  assert.match(String(h.traces.failures[0]!.err), /review transaction failed/);
  assert.deepEqual(h.fsrs(), [used, alsoDue, notUsed]);
  assert.equal(h.episodes()[0]!.status, "collecting");
  assert.equal(h.episodes()[0]!.feedbackJson, null);
  assert.equal(h.episodes()[0]!.completedAt, null);
  assert.equal(hasProcessedEvent(h.db, h.botId, interrupted.messageId), false);
  h.db.$client.exec("DROP TRIGGER reject_review_event");

  const retry = h.textMsg("/submit");
  await h.receive(retry);
  await h.drain();
  const completed = h.episodes()[0]!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.reviewScore, 3.5);
  assert.equal(completed.reviewRating, 4);
  assert.equal(completed.completedAt, morning);
  assert.deepEqual(savedFeedback(completed).reviewedCardRatings, [{ cardId: used.id, rating: 4 }]);
  assert.equal(savedFeedback(completed).dimensions?.pronunciation, null);
  assert.ok(!JSON.stringify(h.lastCard().card).includes("发音"));
  assert.deepEqual(h.traces.reviews[1]!.dueCardsUsed.map(({ id }) => id), [used.id, alsoDue.id]);
  assert.match(h.traces.structured.at(-1)!.user, /请批改这一集\n\n用户作答：\n1\. 纯文字/);
  const [reviewed, undisturbed, refreshed, ...newCards] = h.fsrs();
  assert.equal(reviewed!.id, used.id);
  assert.equal(reviewed!.reps, used.reps + 1);
  assert.equal(reviewed!.lapses, used.lapses);
  assert.equal(reviewed!.lastReviewAt, morning);
  assert.equal(reviewed!.prompt, "更新被复习的卡");
  assert.deepEqual(undisturbed, alsoDue);
  assert.deepEqual(refreshed, { ...notUsed, prompt: "更新未抽到的卡", reference: "新参考" });
  assert.deepEqual(newCards.map(({ cardKey, state, reps, learningSteps, dueAt }) =>
    [cardKey, state, reps, learningSteps, dueAt]), [["new", 0, 0, 0, morning], ["extra", 0, 0, 0, morning]]);
  assert.deepEqual(other.fsrs(), [foreign]);
  assert.ok(hasProcessedEvent(h.db, h.botId, retry.messageId));
  assert.equal(h.traces.levels.at(-1)!.lapseRate14d, null);
});

function assertReset(episode: LearningEpisode) {
  const {
    status, generatedLevel, scriptText, displayTranscript, summary, questionsJson, dueCardIdsJson,
    newKnowledgeItemsJson, audioFileKey, audioDurationMs, cardMessageId,
  } = episode;
  assert.deepEqual({
    status, generatedLevel, scriptText, displayTranscript, summary, questionsJson, dueCardIdsJson,
    newKnowledgeItemsJson, audioFileKey, audioDurationMs, cardMessageId,
  }, {
    status: "planned", generatedLevel: null, scriptText: null, displayTranscript: null, summary: null,
    questionsJson: null, dueCardIdsJson: null, newKnowledgeItemsJson: null, audioFileKey: null, audioDurationMs: null,
    cardMessageId: null,
  });
}

test("manual level change resets ready in the same transaction and keeps a pushed old-level review valid", async (t) => {
  const setTime = clock(t);
  const h = harness(t, { english: true });
  await h.message("/start");
  h.db.update(learningTracks).set({ easeMode: 1 }).where(eq(learningTracks.id, h.tracks()[0]!.id)).run();
  h.controls.beforeCard = () => { throw new Error("Interrupted"); };
  await assert.rejects(h.message("/now"), /Interrupted/);
  const ready = h.episodes()[0]!;
  assert.equal(ready.status, "ready");
  assert.equal(ready.generatedLevel, "L1");
  setTime(morning + 100);
  await h.message("/level L1");
  assert.equal(h.tracks()[0]!.levelStartedAt, morning);
  assert.equal(h.tracks()[0]!.easeMode, 1);
  assert.deepEqual(h.episodes()[0], ready);

  const level = h.textMsg("/level L2");
  h.db.$client.exec(`
    CREATE TRIGGER reject_ready_reset BEFORE UPDATE OF status ON learning_episodes
    WHEN OLD.status = 'ready' AND NEW.status = 'planned' BEGIN SELECT RAISE(ABORT, 'ready reset failed'); END;
  `);
  await assert.rejects(h.receive(level), /ready reset failed/);
  assert.equal(h.tracks()[0]!.level, "L1");
  assert.equal(hasProcessedEvent(h.db, h.botId, level.messageId), false);
  assert.deepEqual(h.episodes()[0], ready);
  h.db.$client.exec("DROP TRIGGER reject_ready_reset");

  await h.receive(level);
  assert.equal(h.tracks()[0]!.levelStartedAt, morning + 100);
  assert.equal(h.tracks()[0]!.easeMode, 0);
  assert.ok(hasProcessedEvent(h.db, h.botId, level.messageId));
  assertReset(h.episodes()[0]!);
  h.controls.beforeCard = () => {};
  await h.message("/now");
  assert.equal(h.episodes()[0]!.generatedLevel, "L2");
  assert.notEqual(h.episodes()[0]!.audioFileKey, ready.audioFileKey);
  assert.deepEqual(h.traces.voices, [0.85, 1]);
  assert.equal(h.traces.generation.at(-1)!.track.level, "L2");

  setTime(morning + 200);
  await h.message("/level L3");
  await textReview(h);
  assert.equal(h.episodes()[0]!.status, "completed");
  assert.equal(h.episodes()[0]!.generatedLevel, "L2");
  assert.deepEqual(h.traces.levels.at(-1)!.recentScores, []);
  assert.equal(h.traces.levels.at(-1)!.currentLevel, "L3");
});

test("uses the current seven-score cycle and 14-day due-card samples to suggest and reconfirm advancement", async (t) => {
  const setTime = clock(t, morning - 20 * day);
  const h = harness(t, { english: true, episodes: 10 });
  await h.message("/start");
  await h.message("/level L2");
  const cycleStart = morning - 15 * day;
  setTime(cycleStart);
  await h.message("/level L1");
  const archive = h.tracks()[0]!;
  const due = seedCard(h, "sample");
  const excluded = seedCard(h, "not-sampled", { dueAt: morning + day });
  const grades = h.episodes();
  for (let index = 0; index < grades.length; index++) {
    const pushedAt = index === 7 || index === 9 ? cycleStart - 1 : cycleStart;
    const completedAt = index === 1 ? morning - 14 * day
      : index === 9 ? morning - 14 * day - 1 : index === 0 ? morning - 14 * day - 2 : morning - (10 - index) * day;
    const ratings: ReviewGradeResult["reviewedCardRatings"] = index === 1 || index === 2
      ? [{ cardId: due.id, rating: 4 }, { cardId: excluded.id, rating: 1 }]
      : index === 9 ? [{ cardId: due.id, rating: 1 }] : [];
    h.db.update(learningEpisodes).set({
      status: "completed", generatedLevel: index === 8 ? "L2" : "L1", pushedAt, completedAt,
      reviewScore: index === 0 || index >= 7 ? 1 : 3.8,
      feedbackJson: JSON.stringify({ ...gradeFixture, reviewedCardRatings: ratings }),
      dueCardIdsJson: JSON.stringify([due.id]),
    }).where(eq(learningEpisodes.id, grades[index]!.id)).run();
  }

  setTime(morning);
  await h.message("/topic 新场景");
  const active = h.tracks()[1]!;
  assert.equal(active.levelStartedAt, cycleStart);
  assert.equal(active.level, "L1");
  const confirm = (trackId = active.id, targetLevel: "L2" | "L3" = "L2") =>
    h.action({ action: "confirm_level_up", trackId, targetLevel });
  assert.match((await confirm()).toast!.content, /未满足升档条件/);
  assert.equal(h.traces.levels.at(-1)!.lapseRate14d, null);
  assert.match((await confirm(archive.id)).toast!.content, /已失效/);
  assert.match((await confirm(active.id, "L3")).toast!.content, /已失效/);

  h.controls.grade = () => ({
    ...gradeFixture, dimensions: { comprehension: 4, grammar: 4, pronunciation: null },
    reviewedCardRatings: [{ cardId: due.id, rating: 4 }],
  });
  await h.message("/now");
  await textReview(h);
  assert.deepEqual(h.traces.levels.at(-1), {
    currentLevel: "L1", currentEaseMode: false, recentScores: [4, 3.8, 3.8, 3.8, 3.8, 3.8, 3.8], lapseRate14d: 0,
  });
  const confirmationButton = cardElements(h.lastCard().card).find(({ tag }) => tag === "button");
  assert.deepEqual(confirmationButton?.behaviors, [{
    type: "callback", value: { action: "confirm_level_up", trackId: active.id, targetLevel: "L2" },
  }]);

  h.controls.beforeCard = () => { throw new Error("Keep ready"); };
  await assert.rejects(h.message("/now"), /Keep ready/);
  const pending = h.episodes().find((episode) => episode.trackId === active.id && episode.orderIndex === 2)!;
  assert.equal(pending.status, "ready");
  setTime(morning + 1);
  assert.match((await confirm()).toast!.content, /未满足升档条件/);
  assert.equal(h.traces.levels.at(-1)!.lapseRate14d, null);
  assert.equal(h.tracks()[1]!.level, "L1");
  assert.equal(h.episodes().find(({ id }) => id === pending.id)!.status, "ready");

  setTime(morning);
  assert.equal((await confirm()).toast?.type, "success");
  assert.equal(h.tracks()[1]!.level, "L2");
  assert.equal(h.tracks()[1]!.levelStartedAt, morning);
  assert.equal(h.tracks()[1]!.easeMode, 0);
  assertReset(h.episodes().find(({ id }) => id === pending.id)!);
  assert.match((await confirm()).toast!.content, /已失效/);
});

test("applies the strategy's ease-mode decision inside review completion and inherits the state across topics", async (t) => {
  clock(t);
  const h = harness(t, { english: true });
  await h.message("/start");
  h.controls.grade = () => ({
    ...gradeFixture, dimensions: { comprehension: 2, grammar: 2, pronunciation: null },
  });
  for (let index = 0; index < 2; index++) {
    await h.message("/now");
    await textReview(h);
    assert.equal(h.tracks()[0]!.easeMode, 0);
  }
  await h.message("/now");
  h.db.$client.exec(`
    CREATE TRIGGER reject_ease BEFORE UPDATE OF ease_mode ON learning_tracks
    WHEN NEW.ease_mode = 1 BEGIN SELECT RAISE(ABORT, 'ease update failed'); END;
  `);
  await textReview(h);
  assert.match(String(h.traces.failures[0]!.err), /ease update failed/);
  assert.equal(h.episodes()[2]!.status, "collecting");
  assert.equal(h.episodes()[2]!.feedbackJson, null);
  assert.equal(h.fsrs().length, 2);
  h.db.$client.exec("DROP TRIGGER reject_ease");
  await h.message("/submit");
  await h.drain();
  assert.equal(h.tracks()[0]!.easeMode, 1);
  await h.message("/topic 保留当前周期");
  await h.message("/now");
  assert.equal(h.traces.generation.at(-1)!.track.easeMode, 1);
  h.controls.grade = () => ({
    ...gradeFixture, dimensions: { comprehension: 3, grammar: 3, pronunciation: null },
  });
  await textReview(h);
  assert.deepEqual(h.traces.levels.at(-1), {
    currentLevel: "L1", currentEaseMode: true, recentScores: [3, 2, 2, 2], lapseRate14d: null,
  });
  assert.equal(h.tracks()[1]!.easeMode, 0);
});

test("routes explicit asks, free text and unprompted audio, and renders current study statistics", async (t) => {
  clock(t);
  const h = harness(t, { english: true });
  await h.message("/start");
  await h.message("下次学什么？");
  assert.equal(h.traces.asks[0]!.currentEpisode, null);
  assert.equal(h.lastText(), "答：下次学什么？");
  await h.receive(h.audioMsg("unbound-audio"));
  assert.equal(h.lastText(), "自由追问请发送文字（或 /ask <问题>）；如需开启新课程请发 /now");
  assert.equal(h.traces.downloads.length, 0);
  await h.message("/stats");
  assert.match(JSON.stringify(h.lastCard().card), /暂无复盘记录/);

  await h.message("/now");
  const episode = h.episodes()[0]!;
  await h.message("/ask 这个短语怎么用？");
  assert.equal(h.lastText(), "答：这个短语怎么用？");
  assert.equal(h.submissions().length, 0);
  assert.equal(h.traces.asks.at(-1)!.currentEpisode?.id, episode.id);
  await textReview(h);
  await h.message("刚才的语法还能怎么练？");
  assert.equal(h.traces.asks.at(-1)!.currentEpisode?.id, episode.id);
  assert.equal(h.submissions().length, 1);
  await h.message("/stats");
  const stats = JSON.stringify(h.lastCard().card);
  for (const value of ["学习统计", "已复盘 1 / 5 集", "当前档位 L1", "到期记忆卡 1 张", "近 7 次平均分 4.00 / 4"]) {
    assert.ok(stats.includes(value), `Missing ${value}`);
  }
});

const secondUser = { chatId: "chat-two", openId: "user-two" };

function cardButtonRows(card: Record<string, unknown>) {
  return cardElements(card).filter(({ tag }) => tag === "column_set").map((row) =>
    (row.columns as { elements: { tag: string; type: string; text: { content: string };
      behaviors: { value: LearningCardAction }[] }[] }[]).map(({ elements: [button] }) => {
      assert.equal(button!.tag, "button");
      return { label: button!.text.content, type: button!.type, value: button!.behaviors[0]!.value };
    }));
}

test("help and pre-binding settings explain how to start without allocating a track or using AI", async (t) => {
  for (const english of [false, true]) {
    const h = harness(t, { english });
    await h.message("/help");
    const help = JSON.stringify(h.lastCard().card);
    assert.equal(h.lastCard().card.schema, "2.0");
    for (const command of ["/start", "/topic", "/now", "/skip", "/submit", "/ask", "/stats", "/time", "/settings", "/help"]) {
      assert.ok(help.includes(command), command);
    }
    assert.equal(help.includes("/level"), english);
    assert.match(help, /语音或文字/);
    for (const cmd of ["/settings", "/time", "/time 0:00", "/time OFF"]) {
      await h.message(cmd);
      assert.match(h.lastText()!, /\/start.*\/topic/);
    }
    for (const cmd of ["/time 24:00", "/time 8:7", "/time 12:60", "/time 12:00 extra"]) {
      await h.message(cmd);
      assert.match(h.lastText()!, /\/time HH:MM/);
    }
    for (const cmd of ["/help all", "/settings all"]) {
      await h.message(cmd);
      assert.match(h.lastText()!, /无需参数/);
    }
    assert.deepEqual(h.tracks(), []);
    assert.deepEqual(h.traces.structured, []);
    assert.deepEqual(h.traces.asks, []);
  }
});

test("settings callbacks refresh the original card, authorize the chat and retain settings across completion", async (t) => {
  clock(t);
  const h = harness(t, { english: true, episodes: 1 });
  await h.message("/start");
  await h.message("/settings");
  const card = h.lastCard().card;
  const rows = cardButtonRows(card);
  assert.deepEqual(rows.map((row) => row.map(({ label }) => label)),
    [["07:00", "07:30", "08:00"], ["08:30", "21:00", "暂停自动推送"], ["L1", "L2", "L3", "L4"]]);
  assert.match(JSON.stringify(card), /08:00（默认）/);
  assert.deepEqual(rows.flat().filter(({ type }) => type === "primary").map(({ label }) => label), ["08:00", "L1"]);
  assert.ok(!JSON.stringify(card).includes("select_static"));
  for (const button of rows.flat()) assert.deepEqual(h.plugin.cardActionSchema!.parse(button.value), button.value);
  for (const minute of [-2, 1440, 1.5]) {
    assert.equal(h.plugin.cardActionSchema!.safeParse({ action: "set_push_time", minute }).success, false);
  }
  await h.message("/start", secondUser);
  for (const value of [rows[0]![1]!.value, rows[2]![1]!.value]) {
    assert.equal((await h.action(value, { ...owner, openId: secondUser.openId })).toast?.type, "error");
  }
  const time = await h.action(rows[0]![1]!.value);
  assert.equal(time.toast?.type, "success");
  assert.equal(cardButtonRows(time.card!)[0]![1]!.type, "primary");
  await h.message("/time");
  assert.match(h.lastText()!, /07:30/);

  h.controls.beforeCard = () => { throw new Error("Keep ready"); };
  await assert.rejects(h.message("/now"), /Keep ready/);
  const ready = h.episodes()[0]!;
  assert.equal((await h.action(rows[2]![0]!.value)).toast?.type, "info");
  assert.deepEqual(h.episodes()[0], ready);
  const level = await h.action(rows[2]![1]!.value);
  assert.equal(level.toast?.type, "success");
  assert.equal(cardButtonRows(level.card!)[2]![1]!.type, "primary");
  assertReset(h.episodes()[0]!);
  h.controls.beforeCard = () => {};
  await h.message("/now");
  await h.message("/skip");
  assert.equal(h.tracks()[0]!.status, "completed");
  const late = h.textMsg("/time 9:05");
  await h.receive(late);
  assert.ok(hasProcessedEvent(h.db, h.botId, late.messageId));
  await h.action({ action: "set_level", level: "L3" });
  await h.message("/settings");
  assert.match(JSON.stringify(h.lastCard().card), /09:05/);
  await h.message("/topic 第二专题");
  assert.deepEqual(h.tracks().map(({ level, dailyPushMinute }) => [level, dailyPushMinute]),
    [["L3", 545], ["L1", null], ["L3", 545]]);
  const history = harness(t);
  await history.message("/start");
  await history.message("/settings");
  assert.equal(cardButtonRows(history.lastCard().card).length, 2);
  assert.equal((await history.action({ action: "set_level", level: "L4" })).toast?.type, "error");
  assert.equal(history.tracks()[0]!.level, null);
});

test("minute sweep isolates a failed recipient, custom and paused schedules, and same-day topic switches", async (t) => {
  const setTime = clock(t, morning - 30 * 60_000);
  const h = harness(t);
  const paused = { openId: "paused", chatId: "chat-paused" };
  for (const learner of [owner, secondUser, paused]) await h.message("/start", learner);
  await h.message("/time 7:30", owner);
  await h.message("/time oFf", paused);
  h.controls.beforeCard = ({ chatId }) => { if (chatId === owner.chatId) throw new Error("delivery failed"); };
  await h.ready();
  assert.deepEqual(h.traces.attempts.map(({ chatId }) => chatId), [owner.chatId]);
  setTime(morning);
  await h.daily();
  assert.deepEqual(h.traces.sent.map(({ chatId }) => chatId), [secondUser.chatId]);
  assert.deepEqual(h.traces.failures.map(({ name, err, chatId }) => [name, String(err), chatId]), [
    ["daily_push_user", "Error: delivery failed", undefined], ["daily_push_user", "Error: delivery failed", undefined],
  ]);
  h.controls.beforeCard = () => {};
  await h.daily();
  await h.message("/topic 新的一集");
  await h.daily();
  assert.deepEqual(h.traces.sent.map(({ chatId }) => chatId), [secondUser.chatId, owner.chatId]);
  setTime(morning + day - 30 * 60_000);
  await h.daily();
  assert.equal(h.lastCard().chatId, owner.chatId);
  setTime(morning + day);
  await h.daily();
  assert.deepEqual(h.traces.sent.map(({ chatId }) => chatId),
    [secondUser.chatId, owner.chatId, owner.chatId, secondUser.chatId]);
  assert.match(JSON.stringify(h.lastCard().card), /复习提醒/);
});

test("one learner's grading and transition locks leave another learner free to study and change settings", async (t) => {
  clock(t);
  const h = harness(t, { english: true });
  const entered = waitPoint();
  const release = waitPoint();
  h.controls.beforeAI = async ({ system, user }) => {
    if (system === "outline" && user === "专题 A") { entered.resolve(); await release.promise; }
  };
  const first = h.message("/topic 专题 A");
  await entered.promise;
  try {
    await h.message("/topic 专题 B", secondUser);
    await h.message("/now", secondUser);
    await h.message("/now");
    assert.match(h.lastText()!, /正在准备/);
  } finally {
    release.resolve();
    await first;
  }
  await h.message("/now");
  await h.message("A 的答案");
  const grading = waitPoint();
  const finish = waitPoint();
  h.controls.beforeAI = async ({ system }) => {
    if (system === "review") { grading.resolve(); await finish.promise; }
  };
  await h.message("/submit");
  await grading.promise;
  try {
    await h.message("/start", { ...owner, chatId: "busy-rebind" });
    assert.equal(h.tracks().find(({ openId }) => openId === owner.openId)?.chatId, owner.chatId);
    assert.equal((await h.action({ action: "set_level", level: "L2" })).toast?.type, "warning");
    assert.equal((await h.action({ action: "set_push_time", minute: 450 })).toast?.type, "success");
    await h.daily();
    assert.deepEqual(h.traces.sent.filter(({ uuid }) => uuid).map(({ chatId }) => chatId), [secondUser.chatId]);
    await h.message("/skip", secondUser);
    assert.match(h.lastText()!, /已跳过/);
    await h.message("/topic B 的新专题", secondUser);
    await h.message("/level L2", secondUser);
    assert.equal((await h.action({ action: "set_level", level: "L3" }, secondUser)).toast?.type, "success");
    await h.message("/skip");
    assert.match(h.lastText()!, /正在批改/);
  } finally {
    finish.resolve();
    await h.drain();
  }
  assert.deepEqual(h.tracks().filter(({ status }) => status === "active").map(({ topic, level }) => [topic, level]),
    [["专题 A", "L1"], ["B 的新专题", "L3"]]);
});

test("FSRS keys, old-card ratings, feedback, score and lapse windows stay within the learner", async (t) => {
  clock(t);
  const h = harness(t, { english: true, episodes: 9 });
  h.controls.newKnowledge = () => [{ key: "shared", prompt: "题", reference: "答" }];
  await h.message("/start");
  await h.message("/start", secondUser);
  for (const from of [owner, secondUser]) {
    await h.message("/now", from);
    assert.deepEqual(h.traces.generation.at(-1)!.dueCards, []);
    await h.message("回答", from);
    await h.message("/submit", from);
    await h.drain();
  }
  const [alice, bob] = h.fsrs();
  assert.deepEqual(h.fsrs().map(({ openId, cardKey }) => [openId, cardKey]),
    [[owner.openId, "shared"], [secondUser.openId, "shared"]]);
  assert.match((await h.action({ action: "submit_review", episodeId: bob!.episodeId! })).toast!.content, /已失效/);
  h.controls.grade = () => ({
    ...gradeFixture, dimensions: { comprehension: 4, grammar: 4, pronunciation: null },
    reviewedCardRatings: [{ cardId: bob!.id, rating: 1 }, { cardId: alice!.id, rating: 4 }],
  });
  for (let i = 0; i < 6; i++) {
    h.db.update(learningFsrsCards).set({ dueAt: morning }).where(eq(learningFsrsCards.id, alice!.id)).run();
    await h.message("/now");
    const input = h.traces.generation.at(-1)!;
    assert.deepEqual(input.dueCards.map(({ id }) => id), [alice!.id]);
    h.db.update(learningEpisodes).set({ dueCardIdsJson: JSON.stringify([alice!.id, bob!.id]) })
      .where(eq(learningEpisodes.id, input.episode.id)).run();
    await textReview(h);
    assert.deepEqual(h.traces.reviews.at(-1)!.dueCardsUsed.map(({ id }) => id), [alice!.id]);
  }
  assert.deepEqual(h.fsrs()[1], bob);
  const [aliceTrack, bobTrack] = h.tracks();
  const confirm = (trackId: number, from = owner) => h.action({ action: "confirm_level_up", trackId, targetLevel: "L2" }, from);
  assert.match((await confirm(bobTrack!.id, secondUser)).toast!.content, /未满足/);
  assert.deepEqual(h.traces.levels.at(-1)!.recentScores, [4]);
  assert.equal(h.traces.levels.at(-1)!.lapseRate14d, null);
  assert.equal((await confirm(aliceTrack!.id)).toast?.type, "success");
  await h.message("/stats", secondUser);
  assert.match(JSON.stringify(h.lastCard().card), /到期记忆卡 1 张/);
  assert.deepEqual(h.tracks().map(({ level }) => level), ["L2", "L1"]);
  h.controls.grade = () => ({
    ...gradeFixture, dimensions: { comprehension: 1, grammar: 1, pronunciation: null },
  });
  for (let i = 0; i < 3; i++) {
    await h.message("/now", secondUser);
    await h.message("B 的答案", secondUser);
    await h.message("/submit", secondUser);
    await h.drain();
  }
  assert.deepEqual(h.traces.levels.at(-1)!.recentScores, [1, 1, 1, 4]);
  assert.deepEqual(h.tracks().map(({ easeMode }) => easeMode), [0, 1]);
  await h.message("/stats", secondUser);
  assert.match(JSON.stringify(h.lastCard().card), /近 7 次平均分 1.75/);
});
