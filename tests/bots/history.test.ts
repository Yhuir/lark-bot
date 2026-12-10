import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { asc, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { createHistoryBotPlugin, createHistoryStrategy } from "../../src/bots/history/index.js";
import { historyEpisodeSchema, historyOutlineSchema, historyReviewSchema } from "../../src/bots/history/schemas.js";
import type { LearningCardAction } from "../../src/capabilities/learning/cards.js";
import {
  learningEpisodes, learningFsrsCards, learningSubmissions, learningTracks,
  type LearningEpisode, type LearningFsrsCard, type LearningTrack,
} from "../../src/capabilities/learning/schema.js";
import { withTempWorkDir } from "../../src/platform/ai/audio.js";
import type { AudioReviewPart, PromptSpec, VoiceConfig } from "../../src/platform/ai/types.js";
import { openDb, runMigrations } from "../../src/platform/db.js";
import type { InboundMessage, PlatformContext } from "../../src/platform/plugin.js";

const owner = { chatId: "chat-owner", openId: "user-owner" };
const now = Date.parse("2030-01-02T00:00:00Z");
const options = { appId: "history-app", appSecret: "history-secret", voiceType: "history-voice", cronPush: "15 8 * * *" };
const strategy = createHistoryStrategy(options.voiceType);

function outline(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    orderIndex: i + 1, title: `大纲标题 ${i + 1}`, focusSummary: `大纲焦点 ${i + 1}及其前因`,
  }));
}

function episodePayload(order: number) {
  return {
    title: `剧集标题 ${order}`,
    scriptText: "局".repeat(800),
    displayTranscript: `剧集原文 ${order}`,
    summary: `剧情摘要 ${order}`,
    questions: ["故事主线是什么？", "为何作出这一决策？", "这两个结果为何有关？"],
    newKnowledgeItems: [{ key: `event-${order}`, prompt: `事件 ${order} 为何转折？`, reference: `事件 ${order} 的核心因果` }],
  };
}

const review = {
  rating: 3,
  overallScore: 3.25,
  highlights: ["抓住了决策动机"],
  gapsAndCorrections: [],
  needsRemediation: false,
  remediationNote: null,
  reviewedCardRatings: [],
};

const track: LearningTrack = {
  id: 1, botId: "history", ...owner, topic: "楚汉争霸", level: null, levelStartedAt: null, easeMode: 0,
  status: "active", dailyPushMinute: null, lastDailyPushDate: null, createdAt: now, updatedAt: now,
};
const episode: LearningEpisode = {
  id: 2, trackId: track.id, botId: track.botId, orderIndex: 2, title: "鸿门宴", focusSummary: "双方选择与力量对比",
  status: "pushed", scriptText: null, displayTranscript: null, summary: "宴会让双方的选择逐渐明朗。",
  questionsJson: JSON.stringify(["主线是什么？", "为什么退让？", "如何联系此前的事件？"]),
  dueCardIdsJson: "[]", newKnowledgeItemsJson: null, generatedLevel: null, audioFileKey: null, audioDurationMs: null,
  cardMessageId: null, reviewRating: null, reviewScore: null, feedbackJson: null, needsRemediation: 0, remediationNote: null,
  pushedAt: now, completedAt: null,
};
const dueCard: LearningFsrsCard = {
  id: 13, trackId: track.id, botId: track.botId, openId: owner.openId, episodeId: 1, cardKey: "enter-guanzhong",
  prompt: "先入关产生了什么影响？", reference: "先入关改变了谈判形势。",
  dueAt: now, stability: 0, difficulty: 0, elapsedDays: 0, scheduledDays: 0,
  reps: 0, lapses: 0, state: 0, lastReviewAt: null, learningSteps: 0,
};

test("history strategy declares its defaults, injected voice and serializable output schemas", () => {
  const { botId, displayName, defaultTopic, defaultLevel, dueCardLimit, hideTranscriptByDefault } = strategy;
  assert.deepEqual({ botId, displayName, defaultTopic, defaultLevel, dueCardLimit, hideTranscriptByDefault }, {
    botId: "history", displayName: "历史随身听", defaultTopic: "安史之乱", defaultLevel: null,
    dueCardLimit: 1, hideTranscriptByDefault: false,
  });
  assert.deepEqual(strategy.getVoiceConfig(track), { voiceType: options.voiceType, speedRatio: 1 });
  assert.equal(strategy.evaluateLevelProgress, undefined);
  assert.equal(strategy.outlineSchema, historyOutlineSchema);
  assert.equal(strategy.episodeSchema, historyEpisodeSchema);
  assert.equal(strategy.getReviewSchema(false), historyReviewSchema);
  assert.equal(strategy.getReviewSchema(true), historyReviewSchema);
  for (const schema of [strategy.outlineSchema, strategy.episodeSchema, strategy.getReviewSchema(false), strategy.getReviewSchema(true)]) {
    assert.equal(z.toJSONSchema(schema).type, "object");
  }
});

test("history outline enforces 10–20 nonblank, consecutively numbered entries", () => {
  for (const count of [10, 20]) {
    const items = outline(count);
    assert.deepEqual(historyOutlineSchema.parse({ items }), { items });
  }
  for (const count of [9, 21]) {
    assert.throws(() => historyOutlineSchema.parse({ items: outline(count) }), z.ZodError);
  }
  const items = outline(10);
  assert.throws(() => historyOutlineSchema.parse({ items: items.map((item) => ({
    ...item, orderIndex: item.orderIndex + 1,
  })) }), z.ZodError);
  for (const override of [{ orderIndex: 1 }, { orderIndex: 3.5 }, { title: "  " }, { focusSummary: "\t" }]) {
    const [first, second, ...rest] = items;
    assert.throws(() => historyOutlineSchema.parse({ items: [first, { ...second, ...override }, ...rest] }), z.ZodError);
  }
});

test("history episode enforces script length, three nonblank questions, and one or two knowledge cards", () => {
  const payload = episodePayload(1);
  const card = payload.newKnowledgeItems[0]!;
  const twoCards = [card, { ...card, key: "another-event" }];
  for (const scriptText of ["局".repeat(700), "局".repeat(1400)]) {
    for (const newKnowledgeItems of [payload.newKnowledgeItems, twoCards]) {
      const valid = { ...payload, scriptText, newKnowledgeItems };
      assert.deepEqual(historyEpisodeSchema.parse(valid), valid);
    }
  }
  for (const invalid of [
    { scriptText: "局".repeat(699) }, { scriptText: "局".repeat(1401) },
    { questions: payload.questions.slice(1) }, { questions: [...payload.questions, "第四问"] },
    { questions: ["第一问", " ", "第三问"] }, { newKnowledgeItems: [] }, { newKnowledgeItems: [...twoCards, card] },
    { newKnowledgeItems: [{ ...card, key: " " }] }, { newKnowledgeItems: [{ ...card, prompt: " " }] },
    { newKnowledgeItems: [{ ...card, reference: " " }] }, { title: " " }, { displayTranscript: " " }, { summary: " " },
  ]) {
    assert.throws(() => historyEpisodeSchema.parse({ ...payload, ...invalid }), z.ZodError);
  }
});

test("history review enforces score bounds, discrete ratings and consistent remediation", () => {
  const properties = z.toJSONSchema(historyReviewSchema).properties!;
  assert.equal("dimensions" in properties, false);
  assert.equal("extraCardsToCreate" in properties, false);
  assert.deepEqual(historyReviewSchema.parse(review), review);
  for (const rating of [1, 2, 3, 4]) {
    const valid = {
      ...review, rating, overallScore: rating, needsRemediation: true, remediationNote: "因".repeat(100),
      reviewedCardRatings: [{ cardId: dueCard.id, rating }],
    };
    assert.deepEqual(historyReviewSchema.parse(valid), valid);
  }
  for (const invalid of [
    { rating: 5 }, { rating: 2.5 }, { overallScore: 0.99 }, { overallScore: 4.01 },
    { highlights: [" "] }, { gapsAndCorrections: [" "] },
    { needsRemediation: true, remediationNote: null }, { needsRemediation: true, remediationNote: " " },
    { needsRemediation: false, remediationNote: "不该填写" }, { needsRemediation: true, remediationNote: "因".repeat(101) },
    { reviewedCardRatings: [{ cardId: 1, rating: 5 }] },
    { reviewedCardRatings: [{ cardId: 0, rating: 3 }] }, { reviewedCardRatings: [{ cardId: 1.5, rating: 3 }] },
  ]) {
    assert.throws(() => historyReviewSchema.parse({ ...review, ...invalid }), z.ZodError);
  }
});

test("history outline and episode prompts define causal scope, length and the three questions", () => {
  const outlinePrompt = strategy.buildOutlinePrompt(track.topic, null);
  assert.match(outlinePrompt.system, /人物动机.*无关年份和官职名录/);
  assert.match(outlinePrompt.user, /专题：楚汉争霸[\s\S]*10–20 集[\s\S]*orderIndex 从 1 开始连续递增[\s\S]*1 个核心事件[\s\S]*前置因果锚点/);

  const input = {
    track, episode: { ...episode, orderIndex: 1 }, isLastEpisodeInTrack: false, previousOutlineFocus: null,
    recentSummaries: [], dueCards: [], previousRemediationNote: null,
  };
  const first = strategy.buildEpisodePrompt(input);
  assert.match(first.system, /口语.*人物动机.*事件因果/);
  assert.match(first.user, /第 1 集：鸿门宴\n本集焦点：双方选择与力量对比/);
  assert.match(first.user, /scriptText.*1 个核心事件.*历史场景.*关键人物动机.*关键决策.*因果转折.*800–1200 字.*700–1400 字符/);
  assert.match(first.user, /displayTranscript.*精读原文或要点.*summary.*100–150 字/);
  assert.match(first.user, /固定输出三问[\s\S]*Q1 复述：用一句话.*核心因果[\s\S]*Q2 追问：针对本集关键决策.*细节问题/);
  assert.match(first.user, /newKnowledgeItems.*1–2 张本集核心因果记忆卡.*key.*prompt.*reference/);
  assert.match(first.user, /开篇直接进入本集正题/);
  assert.doesNotMatch(first.user, /补讲|前 2 集摘要/);
  assert.match(first.user, /结尾以「明天我们讲……」承接下集/);
  assert.match(first.user, /Q3 连接：.*本集关键决策做反事实追问/);
  assert.doesNotMatch(first.user, /到期旧卡|上一集核心事件/);

  const previous = strategy.buildEpisodePrompt({
    ...input, episode, isLastEpisodeInTrack: true, previousOutlineFocus: "先入关",
    recentSummaries: ["入关后的对峙", "关中局势"], previousRemediationNote: "补足结盟动机",
  }).user;
  assert.match(previous, /前 2 集摘要.*\n入关后的对峙\n关中局势/);
  assert.match(previous, /开篇用 2–3 句话.*补讲.*补足结盟动机/);
  assert.match(previous, /最后一集.*专题收束总结.*禁止预告下一集/);
  assert.doesNotMatch(previous, /明天我们讲|反事实|到期旧卡/);
  assert.match(previous, /Q3 连接：.*上一集核心事件的因果联系。\n上一集核心事件：先入关/);

  const withCard = strategy.buildEpisodePrompt({ ...input, episode, previousOutlineFocus: "未抽查焦点", dueCards: [dueCard] }).user;
  const { id, cardKey, prompt, reference } = dueCard;
  assert.ok(withCard.includes(`到期旧卡：${JSON.stringify([{ id, cardKey, prompt, reference }])}`));
  assert.match(withCard, /Q3 连接：.*与该旧事件的因果联系/);
  assert.doesNotMatch(withCard, /未抽查焦点|上一集核心事件|反事实/);
});

test("history review and ask prompts use the appropriate audio, card and episode context", () => {
  const withoutAudio = strategy.buildReviewPrompt({ track, episode, dueCardsUsed: [], audioCount: 0 }).user;
  assert.match(withoutAudio, /专题：楚汉争霸\n本集标题：鸿门宴\n本集焦点：双方选择与力量对比\n本集摘要：宴会让双方的选择逐渐明朗/);
  assert.ok(withoutAudio.includes(`复盘三问：${episode.questionsJson}`));
  assert.match(withoutAudio, /纯文字作答/);
  assert.match(withoutAudio, /1（Again）.*2（Hard）.*3（Good）.*4（Easy）/);
  assert.match(withoutAudio, /needsRemediation 为 true.*remediationNote.*限 100 字.*needsRemediation 为 false.*remediationNote 为 null/);
  assert.match(withoutAudio, /无抽查旧卡，reviewedCardRatings 返回 \[\]/);

  const withAudio = strategy.buildReviewPrompt({ track, episode, dueCardsUsed: [dueCard], audioCount: 2 }).user;
  const { id: cardId, cardKey, prompt, reference } = dueCard;
  assert.ok(withAudio.includes(`本集抽查旧卡：${JSON.stringify([{ cardId, cardKey, prompt, reference }])}`));
  assert.match(withAudio, /含 2 条语音.*结合听到的内容和文字作答/);
  assert.match(withAudio, /reviewedCardRatings 仅为上述抽查旧卡.*1–4 档评分/);
  assert.doesNotMatch(withAudio, /纯文字作答|返回 \[\]/);

  const question = "这一决定带来了什么？";
  const ask = strategy.buildAskPrompt({ track, currentEpisode: episode, question });
  assert.match(ask.system, /口语简洁直接.*因果.*纯文本.*不要输出 JSON/);
  assert.match(ask.user, /专题：楚汉争霸\n本集标题：鸿门宴\n本集焦点：双方选择与力量对比\n本集摘要：宴会让双方的选择逐渐明朗/);
  assert.ok(ask.user.endsWith(`问题：${question}`));
  assert.equal(strategy.buildAskPrompt({ track, currentEpisode: null, question }).user, `专题：楚汉争霸\n问题：${question}`);
});

test("history plugin runs binding, mixed and text reviews, skipped episodes, FSRS and track completion", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const db = openDb(":memory:");
  t.after(() => db.$client.close());
  runMigrations(db);

  const plugin = createHistoryBotPlugin(options);
  assert.equal(plugin.id, "history");
  assert.equal(plugin.appId, options.appId);
  assert.equal(plugin.appSecret, options.appSecret);
  assert.equal(plugin.schedules?.find(({ name }) => name === "daily_push")?.cron, "* * * * *");

  const outlines: PromptSpec[] = [];
  const episodes: PromptSpec[] = [];
  const reviews: PromptSpec[] = [];
  const listens: { prompt: PromptSpec; answers: string[] }[] = [];
  const asks: PromptSpec[] = [];
  const voices: VoiceConfig[] = [];
  const cards: Record<string, unknown>[] = [];
  const texts: string[] = [];
  const background: Promise<void>[] = [];
  const remediationNote = "补讲最初的决定如何影响后续结盟。";
  let ratedOldCards: { cardId: number; rating: number }[] = [];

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
        if (Object.is(schema, historyOutlineSchema)) {
          outlines.push(prompt);
          return schema.parse({ items: outline(10) });
        }
        if (Object.is(schema, historyEpisodeSchema)) {
          const order = episodes.push(prompt);
          const payload = episodePayload(order);
          if (order === 1) payload.newKnowledgeItems.push({
            key: "event-1-context", prompt: "最初的决定影响了谁？", reference: "它改变了后来结盟的选择。",
          });
          return schema.parse(payload);
        }
        assert.equal(schema, historyReviewSchema);
        reviews.push(prompt);
        return schema.parse({ ...review, reviewedCardRatings: ratedOldCards });
      },
      async evaluateAudio(prompt, parts: readonly AudioReviewPart[], schema) {
        assert.equal(schema, historyReviewSchema);
        const answers = await Promise.all(parts.map((part) =>
          part.kind === "audio" ? readFile(part.wavPath, "utf8") : part.text));
        listens.push({ prompt, answers });
        return schema.parse({ ...review, needsRemediation: true, remediationNote });
      },
      async generateText(prompt) { asks.push(prompt); return "当时各方都在重新判断结盟的代价。"; },
      async synthesizeFeishuOpus(text, voice, workDir) {
        voices.push(voice);
        const opusPath = join(workDir, "episode.opus");
        await writeFile(opusPath, text);
        return { opusPath, durationMs: 96_000 };
      },
      async convertOpusToWav(opusPath, workDir) {
        const wavPath = join(workDir, "answer.wav");
        await writeFile(wavPath, `WAV ${await readFile(opusPath, "utf8")}`);
        return wavPath;
      },
    },
    feishu: {
      async sendText(chatId, text) { assert.equal(chatId, owner.chatId); return `text-${texts.push(text)}`; },
      async sendCard(chatId, card) { assert.equal(chatId, owner.chatId); return `card-${cards.push(card)}`; },
      async patchCard() { assert.fail("Unexpected card patch"); },
      async uploadOpus(opusPath) {
        assert.equal(await readFile(opusPath, "utf8"), episodePayload(1).scriptText);
        return `audio-${voices.length}`;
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
  const receive = (message: InboundMessage) => plugin.onMessage(ctx, message);
  const message = (text: string) => receive({ ...envelope(), kind: "text", text });
  const action = (episode: LearningEpisode, kind: "submit_review" | "skip_episode") => {
    const value: LearningCardAction = { action: kind, episodeId: episode.id };
    assert.ok(episode.cardMessageId);
    return plugin.onCardAction!(ctx, { ...envelope(), messageId: episode.cardMessageId, value });
  };
  const drain = async () => {
    assert.equal(background.length, 1);
    await background.shift()!;
  };
  const tracks = () => db.select().from(learningTracks).orderBy(asc(learningTracks.id)).all();
  const course = (trackId: number) => db.select().from(learningEpisodes).where(eq(learningEpisodes.trackId, trackId))
    .orderBy(asc(learningEpisodes.orderIndex)).all();
  const memory = () => db.select().from(learningFsrsCards).orderBy(asc(learningFsrsCards.id)).all();
  const setDue = (card: LearningFsrsCard, dueAt: number) => db.update(learningFsrsCards).set({ dueAt })
    .where(eq(learningFsrsCards.id, card.id)).run();
  const lastCard = () => JSON.stringify(cards.at(-1));

  await message("/start");
  const bound = tracks()[0]!;
  assert.deepEqual([bound.botId, bound.chatId, bound.openId, bound.topic, bound.level], [
    "history", owner.chatId, owner.openId, "安史之乱", null,
  ]);
  assert.match(texts.at(-1)!, /欢迎使用历史随身听/);
  assert.equal(course(bound.id).length, 10);
  await message("/topic 楚汉争霸");
  const [archived, active] = tracks();
  assert.equal(archived!.status, "archived");
  assert.equal(active!.topic, "楚汉争霸");
  assert.equal(active!.status, "active");
  assert.deepEqual(course(active!.id).map(({ orderIndex, title, focusSummary }) => ({ orderIndex, title, focusSummary })), outline(10));
  assert.deepEqual(outlines.map(({ user }) => user.split("\n")[0]), ["专题：安史之乱", "专题：楚汉争霸"]);
  const currentCourse = () => course(active!.id);

  await message("/level L2");
  assert.equal(texts.at(-1), "此课程不支持 /level。");
  assert.equal(tracks()[1]!.level, null);
  await message("/ask 双方为何争夺关中？");
  assert.equal(asks.at(-1)?.user, "专题：楚汉争霸\n问题：双方为何争夺关中？");

  await message("/now");
  const first = currentCourse()[0]!;
  assert.equal(first.status, "pushed");
  assert.equal(first.dueCardIdsJson, "[]");
  assert.match(episodes[0]!.user, /第 1 集[\s\S]*Q3 连接：.*反事实追问/);
  assert.deepEqual(voices, [{ voiceType: options.voiceType, speedRatio: 1 }]);
  assert.match(lastCard(), /"tag":"audio".*"file_key":"audio-1"/);
  assert.match(lastCard(), /剧集原文 1/);
  assert.doesNotMatch(lastCard(), /collapsible_panel/);
  assert.deepEqual(memory(), []);

  await message("/ask 这项决定的后果呢？");
  assert.match(asks.at(-1)!.user, /本集标题：剧集标题 1\n本集焦点：大纲焦点 1及其前因\n本集摘要：剧情摘要 1\n问题：这项决定的后果呢？/);
  assert.equal(texts.at(-1), "当时各方都在重新判断结盟的代价。");
  assert.deepEqual(db.select().from(learningSubmissions).all(), []);
  await message("我先复述故事主线。");
  await receive({ ...envelope(), kind: "audio", fileKey: "口述决策", durationMs: 1_500 });
  await message("最后补充事件之间的联系。");
  assert.equal(currentCourse()[0]!.status, "collecting");
  assert.deepEqual(db.select().from(learningSubmissions).orderBy(asc(learningSubmissions.id)).all().map(({ kind }) => kind), [
    "text", "audio", "text",
  ]);
  assert.equal((await action(first, "submit_review")).toast?.type, "success");
  await drain();
  assert.equal(reviews.length, 0);
  assert.deepEqual(listens[0]!.answers, ["我先复述故事主线。", "WAV 口述决策", "最后补充事件之间的联系。"]);
  assert.match(listens[0]!.prompt.user, /含 1 条语音.*结合听到的内容和文字作答/);
  assert.match(listens[0]!.prompt.user, /无抽查旧卡，reviewedCardRatings 返回 \[\]/);
  assert.ok(listens[0]!.prompt.user.includes(`复盘三问：${first.questionsJson}`));
  const completed = currentCourse()[0]!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.needsRemediation, 1);
  assert.equal(completed.remediationNote, remediationNote);
  assert.match(lastCard(), /下集补讲/);
  assert.ok(lastCard().includes(remediationNote));
  assert.deepEqual(memory().map(({ episodeId, cardKey, state, reps, dueAt }) => [episodeId, cardKey, state, reps, dueAt]), [
    [first.id, "event-1", 0, 0, now], [first.id, "event-1-context", 0, 0, now],
  ]);

  const [old, otherOld] = memory();
  setDue(old!, now + 1_000);
  setDue(otherOld!, now + 1_000);
  await message("/now");
  const second = currentCourse()[1]!;
  assert.match(episodes[1]!.user, /开篇用 2–3 句话/);
  assert.ok(episodes[1]!.user.includes(remediationNote));
  assert.equal((await action(second, "skip_episode")).toast?.type, "success");
  await drain();
  const third = currentCourse()[2]!;
  assert.equal(currentCourse()[1]!.status, "skipped");
  assert.equal(third.status, "pushed");
  assert.equal(third.dueCardIdsJson, "[]");
  assert.match(episodes[2]!.user, /开篇用 2–3 句话.*补讲最初的决定如何影响后续结盟/);
  assert.match(episodes[2]!.user, /前 2 集摘要.*\n剧情摘要 2\n剧情摘要 1/);
  assert.match(episodes[2]!.user, /Q3 连接：.*上一集核心事件的因果联系。\n上一集核心事件：大纲焦点 2及其前因/);
  assert.equal(memory().length, 2);

  setDue(old!, now - 2);
  setDue(otherOld!, now - 1);
  const [dueBefore, otherBefore] = memory();
  await message("/skip");
  const fourth = currentCourse()[3]!;
  assert.equal(fourth.status, "pushed");
  assert.equal(fourth.dueCardIdsJson, JSON.stringify([old!.id]));
  const { id, cardKey, prompt, reference } = old!;
  assert.ok(episodes[3]!.user.includes(`到期旧卡：${JSON.stringify([{ id, cardKey, prompt, reference }])}`));
  assert.ok(!episodes[3]!.user.includes(otherOld!.cardKey));
  ratedOldCards = [{ cardId: id, rating: 4 }];
  await message("第一条文字复盘。");
  await message("第二条文字复盘。");
  await message("/submit");
  await drain();
  assert.equal(currentCourse()[3]!.status, "completed");
  assert.match(reviews[0]!.user, /纯文字作答[\s\S]*用户作答：\n1\. 第一条文字复盘。\n2\. 第二条文字复盘。/);
  assert.ok(reviews[0]!.user.includes(`本集抽查旧卡：${JSON.stringify([{ cardId: id, cardKey, prompt, reference }])}`));
  assert.ok(!reviews[0]!.user.includes(otherOld!.cardKey));
  assert.deepEqual(historyReviewSchema.parse(JSON.parse(currentCourse()[3]!.feedbackJson!)).reviewedCardRatings, ratedOldCards);
  const [scheduled, undisturbed] = memory();
  assert.equal(scheduled!.id, id);
  assert.equal(scheduled!.reps, dueBefore!.reps + 1);
  assert.equal(scheduled!.lastReviewAt, now);
  assert.ok(scheduled!.dueAt > now);
  assert.deepEqual(undisturbed, otherBefore);

  await message("/now");
  assert.match(episodes[4]!.user, /开篇直接进入本集正题/);
  for (let order = 5; order <= 9; order++) await message("/skip");
  assert.equal(episodes.length, 10);
  assert.equal(currentCourse()[9]!.status, "pushed");
  assert.match(episodes[9]!.user, /最后一集.*专题收束总结.*禁止预告下一集/);
  assert.doesNotMatch(episodes[9]!.user, /明天我们讲/);
  ratedOldCards = [{ cardId: otherOld!.id, rating: 3 }];
  await message("我来总结专题的因果链。");
  await message("/submit");
  await drain();
  assert.equal(currentCourse()[9]!.status, "completed");
  await message("/now");
  assert.equal(episodes.length, 10);
  assert.equal(tracks()[1]!.status, "completed");
  assert.match(lastCard(), /专题完结.*《楚汉争霸》已完结，完成复盘 3 集，收录 4 张记忆卡片/);
});
