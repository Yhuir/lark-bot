import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { asc, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { createEnglishBotPlugin, createEnglishStrategy } from "../../src/bots/english/index.js";
import { evaluateEnglishLevelProgress, resolveEffectiveLevelSpec } from "../../src/bots/english/levels.js";
import { englishEpisodeSchema, englishOutlineSchema, getEnglishReviewSchema } from "../../src/bots/english/schemas.js";
import type { LearningCardAction } from "../../src/capabilities/learning/cards.js";
import { learningEpisodes, learningFsrsCards, learningTracks, type LearningEpisode } from "../../src/capabilities/learning/schema.js";
import type { ReviewGradeResult } from "../../src/capabilities/learning/strategy.js";
import { withTempWorkDir } from "../../src/platform/ai/audio.js";
import type { PromptSpec, VoiceConfig } from "../../src/platform/ai/types.js";
import { openDb, runMigrations } from "../../src/platform/db.js";
import type { PlatformContext } from "../../src/platform/plugin.js";

const owner = { chatId: "english-chat", openId: "english-learner" };
const options = { appId: "english-app", appSecret: "english-secret", voiceType: "english-voice", cronPush: "15 8 * * *" };
const strategy = createEnglishStrategy(options.voiceType);
const now = Date.parse("2030-01-20T00:00:00Z");
const day = 86_400_000;

function outline(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    orderIndex: i + 1, title: `场景 ${i + 1}`, focusSummary: `交流目标 ${i + 1}`,
  }));
}

function knowledgeItem(key: string) {
  return { key, prompt: `Use ${key} in a sentence.`, reference: `An example for ${key}.` };
}

function episodePayload(sequence: number, chunkCount = 3) {
  return {
    title: `听力场景 ${sequence}`,
    scriptText: "Could you help me find the train station?",
    displayTranscript: "Could you help me find the train station? 你能帮我找到火车站吗？",
    summary: `场景摘要 ${sequence}`,
    questions: ["Retell the conversation.", "Use two chunks.", "Make a sentence with the review chunk."],
    newKnowledgeItems: Array.from({ length: chunkCount }, (_, i) => knowledgeItem(`chunk-${sequence}-${i + 1}`)),
  };
}

const correction = { key: "error-agree-with", prompt: "Correct: I am agree.", reference: "I agree." };
const review = {
  rating: 1,
  overallScore: 1,
  dimensions: { comprehension: 4, grammar: 3, pronunciation: null },
  highlights: ["抓住了问路的目的"],
  gapsAndCorrections: ["I am agree. -> I agree.（agree 在这里是动词）"],
  needsRemediation: false,
  remediationNote: null,
  reviewedCardRatings: [],
  extraCardsToCreate: [],
} satisfies ReviewGradeResult;

test("english strategy declares L1–L4 and adjusts words and voice without changing the chunk count", () => {
  const { botId, displayName, defaultTopic, defaultLevel, dueCardLimit, hideTranscriptByDefault } = strategy;
  assert.deepEqual({ botId, displayName, defaultTopic, defaultLevel, dueCardLimit, hideTranscriptByDefault }, {
    botId: "english", displayName: "英语陪练", defaultTopic: "日常生活恢复", defaultLevel: "L1",
    dueCardLimit: 2, hideTranscriptByDefault: true,
  });
  assert.equal(strategy.evaluateLevelProgress, evaluateEnglishLevelProgress);
  for (const [level, cefr, words, speed, count, nextLevel, easedWords, easedSpeed] of [
    ["L1", "A1–A2", [120, 160], 0.85, 3, "L2", [96, 128], 0.8],
    ["L2", "A2–B1", [180, 240], 0.95, 4, "L3", [144, 192], 0.85],
    ["L3", "B1–B2", [250, 320], 1, 4, "L4", [200, 256], 0.9],
    ["L4", "B2–C1", [350, 420], 1, 5, undefined, [280, 336], 0.9],
  ] as const) {
    const base = resolveEffectiveLevelSpec(level, false);
    const eased = resolveEffectiveLevelSpec(level, true);
    assert.deepEqual([base.cefr, [base.minWords, base.maxWords], base.speedRatio, base.chunkCount, base.nextLevel],
      [cefr, words, speed, count, nextLevel]);
    assert.deepEqual(eased, { ...base, minWords: easedWords[0], maxWords: easedWords[1], speedRatio: easedSpeed });
  }
});

test("ease mode stays latched until the newest score reaches 3, and enters only after three consecutive scores at most 2", () => {
  for (const [currentEaseMode, recentScores, expected] of [
    [false, [], false], [true, [], true], [false, [1, 2], false], [false, [2, 2, 2], true],
    [false, [2, 2.01, 2, 2], false], [true, [2.99, 4], true], [true, [3, 1, 1], false],
  ] as const) {
    assert.deepEqual(evaluateEnglishLevelProgress({ currentLevel: "L1", currentEaseMode, recentScores, lapseRate14d: null }),
      { enableEaseMode: expected, suggestLevelUp: false });
  }
});

test("advancement checks seven scores at the exact 3.3 boundary and a strict 15% lapse threshold", () => {
  const atThreshold = Array<number>(7).fill(3.3);
  const eligible = { currentLevel: "L1", currentEaseMode: false, recentScores: atThreshold, lapseRate14d: 0.1499 };
  for (const [currentLevel, targetLevel] of [["L1", "L2"], ["L2", "L3"], ["L3", "L4"]] as const) {
    assert.deepEqual(evaluateEnglishLevelProgress({ ...eligible, currentLevel }),
      { enableEaseMode: false, suggestLevelUp: true, targetLevel });
  }
  for (const overrides of [
    { currentLevel: "L4" }, { recentScores: atThreshold.slice(1) }, { recentScores: [3.29, ...atThreshold.slice(1)] },
    { lapseRate14d: null }, { lapseRate14d: 0.15 }, { lapseRate14d: 0.2 },
  ]) {
    assert.deepEqual(evaluateEnglishLevelProgress({ ...eligible, ...overrides }), { enableEaseMode: false, suggestLevelUp: false });
  }
});

test("outline and episode schemas enforce series length, ordering, three steps and core cards", () => {
  assert.equal(strategy.outlineSchema, englishOutlineSchema);
  assert.equal(strategy.episodeSchema, englishEpisodeSchema);
  for (const count of [10, 15]) assert.deepEqual(englishOutlineSchema.parse({ items: outline(count) }), { items: outline(count) });
  const items = outline(10);
  for (const invalid of [outline(9), outline(16), items.slice().reverse(), items.map((item) => ({
    ...item, orderIndex: item.orderIndex + 1,
  })), [items[0], items[0], ...items.slice(2)]]) {
    assert.throws(() => englishOutlineSchema.parse({ items: invalid }), z.ZodError);
  }
  for (const count of [3, 4, 5]) assert.deepEqual(englishEpisodeSchema.parse(episodePayload(1, count)), episodePayload(1, count));
  for (const count of [2, 6]) assert.throws(() => englishEpisodeSchema.parse(episodePayload(1, count)), z.ZodError);
  assert.throws(() => englishEpisodeSchema.parse({ ...episodePayload(1), questions: ["Retell.", "Make a sentence."] }), z.ZodError);
  for (const schema of [englishOutlineSchema, englishEpisodeSchema]) assert.equal(z.toJSONSchema(schema).type, "object");
});

test("review schemas serialize the scoring branches and validate scores, remediation and extra cards", () => {
  for (const hasAudio of [false, true]) {
    const schema = getEnglishReviewSchema(hasAudio);
    const exported = z.toJSONSchema(schema);
    assert.deepEqual(z.toJSONSchema(strategy.getReviewSchema(hasAudio)), exported);
    const dimensions = exported.properties?.dimensions;
    assert.ok(typeof dimensions === "object");
    const { comprehension, grammar, pronunciation } = dimensions.properties!;
    for (const field of [comprehension, grammar, ...(hasAudio ? [pronunciation] : [])]) {
      assert.ok(typeof field === "object");
      assert.deepEqual(field.enum, [1, 2, 3, 4]);
    }
    if (!hasAudio) {
      assert.ok(typeof pronunciation === "object");
      assert.equal(pronunciation.type, "null");
    }
    const valid = { ...review, dimensions: { ...review.dimensions, pronunciation: hasAudio ? 4 : null } };
    assert.deepEqual(schema.parse(valid), valid);
    const remediation = {
      ...valid, needsRemediation: true, remediationNote: "词".repeat(100),
      reviewedCardRatings: [{ cardId: 1, rating: 4 }], extraCardsToCreate: [correction, knowledgeItem("error-tense")],
    };
    assert.deepEqual(schema.parse(remediation), remediation);
    for (const invalid of [
      { dimensions: undefined }, { dimensions: { ...valid.dimensions, pronunciation: hasAudio ? null : 3 } },
      { dimensions: { ...valid.dimensions, pronunciation: 2.5 } }, { dimensions: { ...valid.dimensions, comprehension: 0 } },
      { dimensions: { ...valid.dimensions, grammar: 2.5 } }, { rating: 5 }, { overallScore: 4.01 },
      { reviewedCardRatings: [{ cardId: 1, rating: 2.5 }] }, { reviewedCardRatings: [{ cardId: 0, rating: 3 }] },
      { extraCardsToCreate: [correction, correction, correction] },
      { needsRemediation: true }, { needsRemediation: true, remediationNote: " " },
      { needsRemediation: true, remediationNote: "词".repeat(101) }, { remediationNote: "需要补讲" },
    ]) assert.throws(() => schema.parse({ ...valid, ...invalid }), z.ZodError);
  }
});

function harness(t: TestContext, initialTime = now) {
  t.mock.timers.enable({ apis: ["Date"], now: initialTime });
  const db = openDb(":memory:");
  t.after(() => db.$client.close());
  runMigrations(db);
  const plugin = createEnglishBotPlugin(options);
  const outlines: PromptSpec[] = [];
  const episodes: PromptSpec[] = [];
  const reviews: PromptSpec[] = [];
  const listens: { prompt: PromptSpec; answers: string[] }[] = [];
  const asks: PromptSpec[] = [];
  const voices: VoiceConfig[] = [];
  const cards: Record<string, unknown>[] = [];
  const texts: string[] = [];
  const background: Promise<void>[] = [];
  const controls: { grade: ReviewGradeResult; failCard: boolean } = { grade: review, failCard: false };
  let uploadCount = 0;
  const ctx: PlatformContext = {
    botId: plugin.id, db, logger: pino({ level: "silent" }),
    runInBackground(_name, work) {
      const task = Promise.resolve().then(work);
      background.push(task);
      return task;
    },
    ai: {
      withTempWorkDir,
      async generateStructured(prompt, schema) {
        if (Object.is(schema, englishOutlineSchema)) {
          outlines.push(prompt);
          return schema.parse({ items: outline(10) });
        }
        if (Object.is(schema, englishEpisodeSchema)) {
          const count = episodes.push(prompt);
          const chunkCount = Number(/融入 (\d) 个地道的核心词块/.exec(prompt.user)?.[1]);
          assert.ok(chunkCount > 0);
          return schema.parse(episodePayload(count, chunkCount));
        }
        assert.deepEqual(z.toJSONSchema(schema), z.toJSONSchema(getEnglishReviewSchema(false)));
        reviews.push(prompt);
        return schema.parse(controls.grade);
      },
      async evaluateAudio(prompt, parts, schema) {
        assert.deepEqual(z.toJSONSchema(schema), z.toJSONSchema(getEnglishReviewSchema(true)));
        const answers = await Promise.all(parts.map((part) => part.kind === "text" ? part.text : readFile(part.wavPath, "utf8")));
        listens.push({ prompt, answers });
        return schema.parse(controls.grade);
      },
      async generateText(prompt) { asks.push(prompt); return "Try: I agree with you."; },
      async synthesizeFeishuOpus(text, voice, workDir) {
        voices.push(voice);
        const opusPath = join(workDir, "episode.opus");
        await writeFile(opusPath, text);
        return { opusPath, durationMs: 60_000 };
      },
      async convertOpusToWav(opusPath, workDir) {
        const wavPath = join(workDir, "answer.wav");
        await writeFile(wavPath, `WAV ${await readFile(opusPath, "utf8")}`);
        return wavPath;
      },
    },
    feishu: {
      async sendText(chatId, body) { assert.equal(chatId, owner.chatId); return `text-${texts.push(body)}`; },
      async sendCard(chatId, card) {
        assert.equal(chatId, owner.chatId);
        if (controls.failCard) throw new Error("Feishu delivery interrupted");
        return `card-${cards.push(card)}`;
      },
      async patchCard() { assert.fail("Unexpected card patch"); },
      async uploadOpus(opusPath) {
        assert.equal(await readFile(opusPath, "utf8"), episodePayload(1).scriptText);
        return `audio-${++uploadCount}`;
      },
      async downloadMessageAudio(messageId, fileKey, workDir) {
        const opusPath = join(workDir, `${messageId}.opus`);
        await writeFile(opusPath, fileKey);
        return opusPath;
      },
    },
  };
  let sequence = 0;
  const envelope = () => ({ ...owner, eventId: `event-${++sequence}`, messageId: `message-${sequence}`, receivedAt: new Date() });
  const message = (text: string) => plugin.onMessage(ctx, { ...envelope(), kind: "text", text });
  const audio = (fileKey: string) => plugin.onMessage(ctx, { ...envelope(), kind: "audio", fileKey, durationMs: 1_500 });
  const action = (value: LearningCardAction, messageId: string) => plugin.onCardAction!(ctx, { ...envelope(), messageId, value });
  const drain = async () => {
    assert.equal(background.length, 1);
    await background.shift()!;
  };
  const textReview = async (overrides: Partial<ReviewGradeResult> = {}) => {
    controls.grade = { ...review, ...overrides };
    await message("They asked for directions to the station.");
    await message("/submit");
    await drain();
  };
  const track = () => db.select().from(learningTracks).where(eq(learningTracks.status, "active")).get()!;
  const course = () => db.select().from(learningEpisodes).where(eq(learningEpisodes.trackId, track().id))
    .orderBy(asc(learningEpisodes.orderIndex)).all();
  const memory = () => db.select().from(learningFsrsCards).orderBy(asc(learningFsrsCards.id)).all();
  const cardBody = () => (cards.at(-1)!.body as { elements: Record<string, unknown>[] }).elements;
  const lastCard = () => JSON.stringify(cards.at(-1));
  return { db, plugin, outlines, episodes, reviews, listens, asks, voices, texts, controls, message, audio, action,
    drain, textReview, track, course, memory, cardBody, lastCard };
}

test("episode prompts adapt the format and TTS parameters for every English level", async (t) => {
  const h = harness(t);
  await h.message("/start");
  const track = h.track();
  for (const [level, format] of [
    ["L1", /完整中文翻译.*音标和英文例句/], ["L2", /中文要点.*常用搭配/],
    ["L3", /英英释义和地道替换/], ["L4", /习语及抽象表达的语气和修辞效果/],
  ] as const) {
    for (const easeMode of [0, 1] as const) {
      const spec = resolveEffectiveLevelSpec(level, easeMode === 1);
      const current = { ...track, level, easeMode };
      const prompt = strategy.buildEpisodePrompt({
        track: current, episode: h.course()[0]!, recentSummaries: [], dueCards: [],
        isLastEpisodeInTrack: false, previousOutlineFocus: null, previousRemediationNote: null,
      });
      assert.ok(prompt.user.includes(`${level}（CEFR ${spec.cefr}）`));
      assert.ok(prompt.user.includes(`${spec.minWords}–${spec.maxWords} 词，TTS 语速 ${spec.speedRatio.toFixed(2)}x，融入 ${spec.chunkCount} 个`));
      assert.match(prompt.user, format);
      assert.deepEqual(strategy.getVoiceConfig(current), { voiceType: options.voiceType, speedRatio: spec.speedRatio });
    }
  }
});

test("english plugin integrates blind listening, both scoring modes, FSRS and persistent ease mode", async (t) => {
  const h = harness(t);
  assert.equal(h.plugin.id, "english");
  assert.equal(h.plugin.appId, options.appId);
  assert.equal(h.plugin.appSecret, options.appSecret);
  assert.ok(h.plugin.schedules?.some(({ cron }) => cron === "* * * * *"));
  await h.message("/start");
  const firstTrack = h.track();
  assert.equal(firstTrack.topic, "日常生活恢复");
  assert.equal(h.course().length, 10);
  assert.match(h.outlines[0]!.user, /日常生活恢复[\s\S]*L1（CEFR A1–A2）[\s\S]*10–15 集递进场景大纲.*orderIndex 从 1 开始连续递增/);
  await h.message("/ask agree 怎么用？");
  assert.equal(h.asks.at(-1)!.user, "专题：日常生活恢复\n当前档位：L1\n问题：agree 怎么用？");
  assert.equal(h.texts.at(-1), "Try: I agree with you.");

  await h.message("/now");
  const first = h.course()[0]!;
  assert.equal(first.status, "pushed");
  assert.equal(first.dueCardIdsJson, "[]");
  const [audio, level, questions, transcript, ...actions] = h.cardBody();
  assert.equal(audio!.tag, "audio");
  assert.equal(audio!.file_key, first.audioFileKey);
  assert.match(JSON.stringify(level), /当前内容档位 L1/);
  assert.match(JSON.stringify(questions), /Retell.*Use two chunks.*review chunk/);
  assert.deepEqual(transcript, {
    tag: "collapsible_panel", expanded: false, header: { title: { tag: "plain_text", content: "展开原文与词块" } },
    elements: [{ tag: "div", text: { tag: "plain_text", content: first.displayTranscript } }],
  });
  assert.ok(!JSON.stringify([audio, level, questions, ...actions]).includes(first.displayTranscript!));
  assert.match(h.episodes[0]!.user, /Step 1 听音复述：请用英文.*\nStep 2 词块造句：请任选今日 2–3 个核心词块.*\nStep 3 无到期旧卡：请用本集第 3 个核心词块/);
  assert.deepEqual(h.memory(), []);
  await h.message("/ask 为什么用 could？");
  assert.match(h.asks.at(-1)!.user, /本集标题：听力场景 1\n本集焦点：交流目标 1\n本集摘要：场景摘要 1\n问题：为什么用 could？/);

  const low = { comprehension: 2, grammar: 2, pronunciation: null } as const;
  const remediationNote = "复用 I agree with，并示范如何同意对方。";
  await h.textReview({ dimensions: low, extraCardsToCreate: [correction], needsRemediation: true, remediationNote });
  assert.match(h.reviews[0]!.user, /纯文字作答.*pronunciation 必须为 null.*两项均值/);
  assert.match(h.reviews[0]!.user, /原句 -> 更地道说法（原因）[\s\S]*extraCardsToCreate 写入 0–2 张[\s\S]*无抽查旧卡[\s\S]*用户作答：\n1\. They asked/);
  assert.match(h.lastCard(), /综合分 2\.00 \/ 4 · 理解 2 \/ 4 · 语法 2 \/ 4/);
  assert.doesNotMatch(h.lastCard(), /发音/);
  const completed = h.course()[0]!;
  assert.deepEqual([completed.status, completed.reviewScore, completed.reviewRating, completed.remediationNote], ["completed", 2, 2, remediationNote]);
  assert.deepEqual(getEnglishReviewSchema(false).parse(JSON.parse(completed.feedbackJson!)).dimensions, low);
  const initialCards = h.memory();
  assert.deepEqual(initialCards.map(({ cardKey, episodeId, dueAt, reps, botId }) => [cardKey, episodeId, dueAt, reps, botId]),
    [...episodePayload(1).newKnowledgeItems, correction].map(({ key }) => [key, first.id, now, 0, "english"]));

  const errorCard = initialCards[3]!;
  h.db.update(learningFsrsCards).set({ dueAt: now - 1 }).where(eq(learningFsrsCards.id, errorCard.id)).run();
  await h.message("/now");
  const second = h.course()[1]!;
  const chunk = initialCards[0]!;
  assert.equal(second.dueCardIdsJson, JSON.stringify([errorCard.id, chunk.id]));
  assert.match(h.episodes[1]!.user, /Step 3 旧词块抽查.*造句或改错题（最多 2 张）/);
  assert.ok(h.episodes[1]!.user.includes(remediationNote));
  assert.ok(h.episodes[1]!.user.includes(errorCard.cardKey));
  assert.ok(h.episodes[1]!.user.includes(chunk.cardKey));
  assert.ok(!h.episodes[1]!.user.includes(initialCards[1]!.cardKey));

  const audioDimensions = { comprehension: 2, grammar: 1, pronunciation: 2 } as const;
  h.controls.grade = { ...review, dimensions: audioDimensions, reviewedCardRatings: [
    { cardId: errorCard.id, rating: 3 }, { cardId: chunk.id, rating: 4 },
  ] };
  await h.message("My summary.");
  await h.audio("My pronunciation.");
  await h.message("My example.");
  assert.equal((await h.action({ action: "submit_review", episodeId: second.id }, second.cardMessageId!)).toast?.type, "success");
  await h.drain();
  assert.equal(h.reviews.length, 1);
  assert.deepEqual(h.listens[0]!.answers, ["My summary.", "WAV My pronunciation.", "My example."]);
  assert.match(h.listens[0]!.prompt.user, /含 1 条语音.*直接听音.*pronunciation.*三项均值/);
  assert.match(h.listens[0]!.prompt.user, /本集抽查旧卡.*error-agree-with/);
  const graded = h.course()[1]!;
  assert.deepEqual([graded.reviewScore, graded.reviewRating], [1.67, 2]);
  assert.deepEqual(getEnglishReviewSchema(true).parse(JSON.parse(graded.feedbackJson!)).dimensions, audioDimensions);
  assert.match(h.lastCard(), /综合分 1\.67 \/ 4 · 理解 2 \/ 4 · 语法 1 \/ 4 · 发音 2 \/ 4/);
  for (const id of [errorCard.id, chunk.id]) {
    const scheduled = h.memory().find((card) => card.id === id)!;
    assert.equal(scheduled.reps, 1);
    assert.equal(scheduled.lastReviewAt, now);
    assert.ok(scheduled.dueAt > now);
  }
  assert.deepEqual(h.memory().slice(1, 3), initialCards.slice(1, 3));

  assert.equal(h.track().easeMode, 0);
  await h.message("/now");
  assert.match(h.episodes[2]!.user, /前 2 集摘要.*\n场景摘要 2\n场景摘要 1/);
  await h.textReview({ dimensions: low });
  assert.equal(h.track().easeMode, 1);
  await h.message("/topic 旅行沟通");
  assert.deepEqual([h.track().level, h.track().easeMode, h.track().levelStartedAt], ["L1", 1, firstTrack.levelStartedAt]);
  await h.message("/now");
  assert.match(h.episodes[3]!.user, /降压开启[\s\S]*96–128 词.*0\.80x[\s\S]*复用近期薄弱词块/);
  assert.deepEqual(h.voices.map(({ speedRatio }) => speedRatio), [0.85, 0.85, 0.85, 0.8]);
  await h.textReview({ dimensions: { ...low, comprehension: 3 } });
  assert.equal(h.track().easeMode, 1);
  await h.message("/now");
  await h.textReview({ dimensions: { comprehension: 3, grammar: 3, pronunciation: null } });
  assert.equal(h.track().easeMode, 0);
  await h.message("/now");
  assert.equal(h.voices.at(-1)!.speedRatio, 0.85);
});

function assertReset(episode: LearningEpisode) {
  assert.equal(episode.status, "planned");
  for (const field of ["scriptText", "displayTranscript", "summary", "questionsJson", "newKnowledgeItemsJson",
    "dueCardIdsJson", "generatedLevel", "audioFileKey", "audioDurationMs", "cardMessageId"] as const) {
    assert.equal(episode[field], null, field);
  }
}

test("english advancement inherits the seven-score window, reconfirms 14-day samples and resets ready on each level change", async (t) => {
  const h = harness(t, now - 15 * day);
  await h.message("/start");
  const original = h.track();
  const gradeCurrent = async (ratings: readonly (1 | 4)[] = []) => {
    await h.message("/now");
    const pushed = h.course().find(({ status }) => status === "pushed")!;
    const ids = JSON.parse(pushed.dueCardIdsJson!) as number[];
    assert.ok(ids.length >= ratings.length);
    await h.textReview({ reviewedCardRatings: ratings.map((rating, i) => ({ cardId: ids[i]!, rating })) });
  };
  await h.message("/now");
  await h.textReview({ dimensions: { comprehension: 1, grammar: 1, pronunciation: null } });
  t.mock.timers.setTime(now - 14 * day - 1);
  await gradeCurrent([1]);
  t.mock.timers.setTime(now - 14 * day);
  await gradeCurrent([4, 4]);
  t.mock.timers.setTime(now);
  for (let index = 0; index < 4; index++) {
    await gradeCurrent();
    assert.doesNotMatch(h.lastCard(), /确认升至/);
  }

  await h.message("/topic 职场口语");
  const active = h.track();
  assert.deepEqual([active.level, active.levelStartedAt], ["L1", original.levelStartedAt]);
  const value = { action: "confirm_level_up", trackId: active.id, targetLevel: "L2" } as const;
  await gradeCurrent([4]);
  const button = h.cardBody().find(({ tag }) => tag === "button");
  assert.deepEqual(button?.behaviors, [{ type: "callback", value }]);
  const confirm = () => h.action(value, "level-up-card");

  t.mock.timers.setTime(now + 1);
  assert.match((await confirm()).toast?.content ?? "", /未满足升档条件/);
  assert.equal(h.track().level, "L1");
  await gradeCurrent([4, 4]);
  assert.match(h.lastCard(), /确认升至 L2/);

  h.controls.failCard = true;
  await assert.rejects(h.message("/now"), /Feishu delivery interrupted/);
  const ready = h.course()[2]!;
  assert.deepEqual([ready.status, ready.generatedLevel], ["ready", "L1"]);
  assert.ok(ready.audioFileKey);
  t.mock.timers.setTime(now + 2);
  assert.equal((await confirm()).toast?.type, "success");
  assert.deepEqual([h.track().level, h.track().levelStartedAt, h.track().easeMode], ["L2", now + 2, 0]);
  assertReset(h.course()[2]!);
  assert.match((await confirm()).toast?.content ?? "", /已失效/);

  await assert.rejects(h.message("/now"), /Feishu delivery interrupted/);
  const regenerated = h.course()[2]!;
  assert.deepEqual([regenerated.id, regenerated.status, regenerated.generatedLevel], [ready.id, "ready", "L2"]);
  assert.notEqual(regenerated.audioFileKey, ready.audioFileKey);
  assert.match(h.episodes.at(-1)!.user, /L2（CEFR A2–B1）[\s\S]*180–240 词.*0\.95x.*4 个/);
  t.mock.timers.setTime(now + 3);
  await h.message("/level L1");
  assert.deepEqual([h.track().level, h.track().levelStartedAt, h.track().easeMode], ["L1", now + 3, 0]);
  assertReset(h.course()[2]!);
  h.controls.failCard = false;
  await gradeCurrent();
  assert.equal(h.course()[2]!.generatedLevel, "L1");
  assert.notEqual(h.course()[2]!.audioFileKey, regenerated.audioFileKey);
  assert.doesNotMatch(h.lastCard(), /确认升至/);
  assert.match((await confirm()).toast?.content ?? "", /未满足升档条件/);
});
