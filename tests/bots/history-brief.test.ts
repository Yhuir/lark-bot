import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { asc, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { createHistoryBriefBotPlugin, createHistoryBriefStrategy } from "../../src/bots/history-brief/index.js";
import { historyBriefEpisodeSchema, historyBriefOutlineSchema, historyBriefReviewSchema } from "../../src/bots/history-brief/schemas.js";
import { createHistoryBotPlugin } from "../../src/bots/history/index.js";
import { loadHistoryLibraryFromEntries } from "../../src/bots/history/library.js";
import { historyReviewSchema } from "../../src/bots/history/schemas.js";
import {
  learningEpisodes, learningFsrsCards, learningSubmissions, learningTracks,
  type LearningEpisode, type LearningFsrsCard, type LearningTrack,
} from "../../src/capabilities/learning/schema.js";
import { withTempWorkDir } from "../../src/platform/ai/audio.js";
import { createAiClient } from "../../src/platform/ai/llm.js";
import type { AiClient, PromptSpec } from "../../src/platform/ai/types.js";
import { openDb, runMigrations } from "../../src/platform/db.js";
import type { PlatformContext } from "../../src/platform/plugin.js";

const owner = { chatId: "chat-owner", openId: "user-owner" };
const now = Date.parse("2030-01-02T00:00:00Z");
const options = { appId: "history-app", appSecret: "history-secret", voiceType: "history-voice", cronPush: "15 8 * * *" };
const strategy = createHistoryBriefStrategy(options.voiceType);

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
  id: 1, botId: "history-brief", ...owner, topic: "楚汉争霸", level: null, levelStartedAt: null, easeMode: 0,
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

test("history-brief strategy declares its defaults, injected voice and serializable output schemas", () => {
  assert.equal(strategy.contentMode, "generated");
  const { botId, displayName, defaultTopic, defaultLevel, dueCardLimit, hideTranscriptByDefault } = strategy;
  assert.deepEqual({ botId, displayName, defaultTopic, defaultLevel, dueCardLimit, hideTranscriptByDefault }, {
    botId: "history-brief", displayName: "历史 3 分钟", defaultTopic: "安史之乱", defaultLevel: null,
    dueCardLimit: 1, hideTranscriptByDefault: false,
  });
  assert.deepEqual(strategy.getVoiceConfig(track), { voiceType: options.voiceType, speedRatio: 1 });
  assert.equal(strategy.evaluateLevelProgress, undefined);
  assert.equal(strategy.outlineSchema, historyBriefOutlineSchema);
  assert.equal(strategy.episodeSchema, historyBriefEpisodeSchema);
  assert.equal(strategy.getReviewSchema(false), historyBriefReviewSchema);
  assert.equal(strategy.getReviewSchema(true), historyBriefReviewSchema);
  for (const schema of [strategy.outlineSchema, strategy.episodeSchema, strategy.getReviewSchema(false), strategy.getReviewSchema(true)]) {
    assert.equal(z.toJSONSchema(schema).type, "object");
  }
});

test("history-brief outline enforces 10–20 nonblank, consecutively numbered entries", () => {
  for (const count of [10, 20]) {
    const items = outline(count);
    assert.deepEqual(historyBriefOutlineSchema.parse({ items }), { items });
  }
  for (const count of [9, 21]) {
    assert.throws(() => historyBriefOutlineSchema.parse({ items: outline(count) }), z.ZodError);
  }
  const items = outline(10);
  assert.throws(() => historyBriefOutlineSchema.parse({ items: items.map((item) => ({
    ...item, orderIndex: item.orderIndex + 1,
  })) }), z.ZodError);
  for (const override of [{ orderIndex: 1 }, { orderIndex: 3.5 }, { title: "  " }, { focusSummary: "\t" }]) {
    const [first, second, ...rest] = items;
    assert.throws(() => historyBriefOutlineSchema.parse({ items: [first, { ...second, ...override }, ...rest] }), z.ZodError);
  }
});

test("history-brief episode enforces script length, three nonblank questions, and one or two knowledge cards", () => {
  const payload = episodePayload(1);
  const card = payload.newKnowledgeItems[0]!;
  const twoCards = [card, { ...card, key: "another-event" }];
  for (const scriptText of ["局".repeat(700), "局".repeat(1400)]) {
    for (const newKnowledgeItems of [payload.newKnowledgeItems, twoCards]) {
      const valid = { ...payload, scriptText, newKnowledgeItems };
      assert.deepEqual(historyBriefEpisodeSchema.parse(valid), valid);
    }
  }
  for (const invalid of [
    { scriptText: "局".repeat(699) }, { scriptText: "局".repeat(1401) },
    { questions: payload.questions.slice(1) }, { questions: [...payload.questions, "第四问"] },
    { questions: ["第一问", " ", "第三问"] }, { newKnowledgeItems: [] }, { newKnowledgeItems: [...twoCards, card] },
    { newKnowledgeItems: [{ ...card, key: " " }] }, { newKnowledgeItems: [{ ...card, prompt: " " }] },
    { newKnowledgeItems: [{ ...card, reference: " " }] }, { title: " " }, { displayTranscript: " " }, { summary: " " },
  ]) {
    assert.throws(() => historyBriefEpisodeSchema.parse({ ...payload, ...invalid }), z.ZodError);
  }
});

test("history-brief corrects a short script and missing knowledge fields together, then joins the narration", async () => {
  const prompt = strategy.buildEpisodePrompt({
    track, episode, isLastEpisodeInTrack: false, previousOutlineFocus: "先入关",
    recentSummaries: [], dueCards: [], previousRemediationNote: null,
  });
  const payload = episodePayload(2);
  const paragraphs = Array.from({ length: 10 }, (_, i) => `第${i + 1}段${"事".repeat(90)}`);
  const broken = { ...payload, scriptText: "事".repeat(699), newKnowledgeItems: [{}] };
  const model = { baseURL: "https://model.test", apiKey: "test", model: "test" };
  const requests: { messages: { content: string }[] }[] = [];
  const ai = createAiClient({ llm: model, omni: model, volcTts: { apiKey: "test", resourceId: "test" } }, {
    fetch: async (input, init) => {
      requests.push(await new Request(input, init).json() as typeof requests[number]);
      const data = requests.length === 1 ? broken : { ...payload, scriptText: paragraphs };
      return Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] });
    },
  });
  const result = await ai.generateStructured(prompt, strategy.episodeSchema);
  assert.deepEqual(result, { ...payload, scriptText: paragraphs.join("\n") });
  assert.equal(requests.length, 2);
  assert.match(requests[0]!.messages[0]!.content, /"scriptText".*"minItems":10/);
  const correction = requests[1]!.messages[3]!.content;
  assert.match(correction, /699 字符/);
  assert.match(correction, /newKnowledgeItems[\s\S]*"key"[\s\S]*"prompt"[\s\S]*"reference"/);
  assert.ok(correction.includes(prompt.correctionHint!));
  for (const scriptText of [
    paragraphs.slice(1), [...paragraphs, "多余"], [" ", ...paragraphs.slice(1)],
    Array(10).fill("短"), Array(10).fill("长".repeat(141)),
  ]) {
    assert.throws(() => historyBriefEpisodeSchema.parse({ ...payload, scriptText }), z.ZodError);
  }
});

test("history-brief review enforces score bounds, discrete ratings and consistent remediation", () => {
  const properties = z.toJSONSchema(historyBriefReviewSchema).properties!;
  assert.equal("dimensions" in properties, false);
  assert.equal("extraCardsToCreate" in properties, false);
  assert.deepEqual(historyBriefReviewSchema.parse(review), review);
  for (const rating of [1, 2, 3, 4]) {
    const valid = {
      ...review, rating, overallScore: rating, needsRemediation: true, remediationNote: "因".repeat(100),
      reviewedCardRatings: [{ cardId: dueCard.id, rating }],
    };
    assert.deepEqual(historyBriefReviewSchema.parse(valid), valid);
  }
  for (const invalid of [
    { rating: 5 }, { rating: 2.5 }, { overallScore: 0.99 }, { overallScore: 4.01 },
    { highlights: [" "] }, { gapsAndCorrections: [" "] },
    { needsRemediation: true, remediationNote: null }, { needsRemediation: true, remediationNote: " " },
    { needsRemediation: false, remediationNote: "不该填写" }, { needsRemediation: true, remediationNote: "因".repeat(101) },
    { reviewedCardRatings: [{ cardId: 1, rating: 5 }] },
    { reviewedCardRatings: [{ cardId: 0, rating: 3 }] }, { reviewedCardRatings: [{ cardId: 1.5, rating: 3 }] },
  ]) {
    assert.throws(() => historyBriefReviewSchema.parse({ ...review, ...invalid }), z.ZodError);
  }
});

test("history-brief outline and episode prompts define causal scope, length and the three questions", () => {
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

test("history-brief review and ask prompts use the appropriate audio, card and episode context", () => {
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
  const ask = strategy.buildAskPrompt({ track, currentEpisode: episode, audioScript: null, question });
  assert.match(ask.system, /口语简洁直接.*因果.*纯文本.*不要输出 JSON/);
  assert.match(ask.user, /专题：楚汉争霸\n本集标题：鸿门宴\n本集焦点：双方选择与力量对比\n本集摘要：宴会让双方的选择逐渐明朗/);
  assert.ok(ask.user.endsWith(`问题：${question}`));
  assert.equal(strategy.buildAskPrompt({ track, currentEpisode: null, audioScript: null, question }).user, `专题：楚汉争霸\n问题：${question}`);
});

test("runs both history plugins on one DB with independent tracks, delivery, reviews and FSRS", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const db = openDb(":memory:");
  t.after(() => db.$client.close());
  runMigrations(db);

  const fileName = "01-shiji-sample.json";
  const rawText = await readFile(new URL(`../fixtures/history-library/${fileName}`, import.meta.url), "utf8");
  const library = loadHistoryLibraryFromEntries([{ fileName, rawText }]);
  const volume = library.topics[0]!;
  const localEpisode = volume.episodes[0]!;
  const localCardKey = localEpisode.newCards[0]!.cardKey;
  const local = createHistoryBotPlugin({ ...options, appId: "local-app", voiceType: "local-voice", library });
  const brief = createHistoryBriefBotPlugin(options);
  assert.deepEqual([brief.id, brief.appId, brief.appSecret], ["history-brief", options.appId, options.appSecret]);

  const outlinePrompts: PromptSpec[] = [];
  const episodePrompts: PromptSpec[] = [];
  const textReviews: PromptSpec[] = [];
  const askPrompts: PromptSpec[] = [];
  const listens: { prompt: PromptSpec; answers: string[] }[] = [];
  const background: Promise<void>[] = [];
  const remediationNote = "补讲最初的决定如何影响后续结盟。";
  const opening = "先补上昨天遗漏的结盟动机。各方都因这项决定改变了选择。";
  let reviewedCardId = 0;
  const ai: AiClient = {
    withTempWorkDir,
    async generateStructured(prompt, schema) {
      if (Object.is(schema, historyReviewSchema)) return schema.parse(review);
      if (Object.is(schema, historyBriefOutlineSchema)) {
        outlinePrompts.push(prompt);
        return schema.parse({ items: outline(10) });
      }
      if (Object.is(schema, historyBriefEpisodeSchema)) {
        const order = episodePrompts.push(prompt);
        const payload = episodePayload(order);
        if (order === 1) {
          payload.newKnowledgeItems.push({ key: localCardKey, prompt: "短课补充题", reference: "短课补充因果" });
        } else {
          payload.scriptText = opening + payload.scriptText;
        }
        return schema.parse(payload);
      }
      assert.equal(schema, historyBriefReviewSchema);
      textReviews.push(prompt);
      return schema.parse({ ...review, reviewedCardRatings: [{ cardId: reviewedCardId, rating: 4 }] });
    },
    async evaluateAudio(prompt, parts, schema) {
      assert.equal(schema, historyBriefReviewSchema);
      listens.push({ prompt, answers: await Promise.all(parts.map((part) =>
        part.kind === "audio" ? readFile(part.wavPath, "utf8") : part.text)) });
      return schema.parse({ ...review, needsRemediation: true, remediationNote });
    },
    async generateText(prompt) {
      askPrompts.push(prompt);
      return "这一决定改变了各方结盟的代价。";
    },
    async synthesizeFeishuOpus(script, voice, workDir) {
      assert.equal(voice.speedRatio, 1);
      const opusPath = join(workDir, "episode.opus");
      await writeFile(opusPath, script);
      return { opusPath, durationMs: 180_000 };
    },
    async convertOpusToWav(opusPath, workDir) {
      const wavPath = join(workDir, "answer.wav");
      await writeFile(wavPath, `WAV ${await readFile(opusPath, "utf8")}`);
      return wavPath;
    },
  };

  function connect(plugin: typeof brief, chatId: string) {
    const cards: Record<string, unknown>[] = [];
    const texts: string[] = [];
    const speeches: string[] = [];
    const ctx: PlatformContext = {
      botId: plugin.id, db, ai, logger: pino({ level: "silent" }),
      runInBackground(_name, work) {
        const task = Promise.resolve().then(work);
        background.push(task);
        return task;
      },
      feishu: {
        async sendText(to, text) { assert.equal(to, chatId); return `text-${texts.push(text)}`; },
        async sendCard(to, card) { assert.equal(to, chatId); return `card-${plugin.id}-${cards.push(card)}`; },
        async patchCard() { assert.fail("Unexpected card patch"); },
        async uploadOpus(path) { return `audio-${plugin.id}-${speeches.push(await readFile(path, "utf8"))}`; },
        async downloadMessageAudio(_messageId, fileKey, workDir) {
          const opusPath = join(workDir, "answer.opus");
          await writeFile(opusPath, fileKey);
          return opusPath;
        },
      },
    };
    let sequence = 0;
    const envelope = () => ({
      openId: owner.openId, chatId, eventId: `event-${++sequence}`, messageId: `message-${sequence}`, receivedAt: new Date(),
    });
    return {
      texts, cards, speeches,
      message: (text: string) => plugin.onMessage(ctx, { ...envelope(), kind: "text", text }),
      audio: (fileKey: string) => plugin.onMessage(ctx, { ...envelope(), kind: "audio", fileKey, durationMs: 1500 }),
      submit: (ep: LearningEpisode) => {
        assert.ok(ep.cardMessageId);
        return plugin.onCardAction!(ctx, {
          ...envelope(), messageId: ep.cardMessageId, value: { action: "submit_review", episodeId: ep.id },
        });
      },
      dailyPush: () => plugin.schedules!.find(({ name }) => name === "daily_push")!.run(ctx),
    };
  }

  const localChat = connect(local, "local-chat");
  const briefChat = connect(brief, "brief-chat");
  const drain = async () => {
    assert.equal(background.length, 1);
    await background.shift();
  };
  const tracks = (botId: string) => db.select().from(learningTracks).where(eq(learningTracks.botId, botId)).orderBy(asc(learningTracks.id)).all();
  const course = (trackId: number) => db.select().from(learningEpisodes).where(eq(learningEpisodes.trackId, trackId))
    .orderBy(asc(learningEpisodes.orderIndex)).all();
  const memory = (botId: string) => db.select().from(learningFsrsCards).where(eq(learningFsrsCards.botId, botId))
    .orderBy(asc(learningFsrsCards.id)).all();

  await localChat.message("/start");
  await localChat.message("/now");
  await localChat.message("先定关中者为王。");
  await localChat.message("/submit");
  await drain();
  const [localTrack] = tracks(local.id);
  const localBefore = course(localTrack!.id);
  const [localCard] = memory(local.id);
  assert.equal(localTrack!.topic, volume.title);
  assert.equal(localBefore[0]!.status, "completed");
  assert.deepEqual(localChat.speeches, [localEpisode.audioScript]);
  assert.equal(localCard!.cardKey, localCardKey);
  assert.equal(outlinePrompts.length, 0);

  await briefChat.message("/start");
  const [bound] = tracks(brief.id);
  assert.deepEqual([bound!.chatId, bound!.openId, bound!.topic, bound!.level], ["brief-chat", owner.openId, "安史之乱", null]);
  assert.match(briefChat.texts.at(-1)!, /欢迎使用历史 3 分钟/);
  await briefChat.message("/topic 楚汉争霸");
  const [archived, active] = tracks(brief.id);
  assert.equal(archived!.status, "archived");
  assert.equal(active!.topic, "楚汉争霸");
  assert.deepEqual(course(active!.id).map(({ orderIndex, title, focusSummary }) => ({ orderIndex, title, focusSummary })), outline(10));
  assert.deepEqual(outlinePrompts.map(({ user }) => user.split("\n")[0]), ["专题：安史之乱", "专题：楚汉争霸"]);

  await briefChat.message("/now");
  const first = course(active!.id)[0]!;
  assert.equal(first.status, "pushed");
  assert.equal(first.dueCardIdsJson, "[]");
  assert.equal(first.scriptText?.length, 800);
  assert.deepEqual(briefChat.speeches, [first.scriptText]);
  assert.match(JSON.stringify(briefChat.cards.at(-1)), /"tag":"audio".*"file_key":"audio-history-brief-1".*剧集原文 1/);
  assert.doesNotMatch(JSON.stringify(briefChat.cards.at(-1)), /collapsible_panel/);
  assert.deepEqual(memory(brief.id), []);

  await briefChat.message("/ask 这项决定有什么后果？");
  assert.match(askPrompts[0]!.user, /本集标题：剧集标题 1[\s\S]*问题：这项决定有什么后果？/);
  assert.equal(briefChat.texts.at(-1), "这一决定改变了各方结盟的代价。");
  assert.deepEqual(db.select().from(learningSubmissions).where(eq(learningSubmissions.botId, brief.id)).all(), []);

  await briefChat.message("我来复述故事主线。");
  await briefChat.audio("口述决策");
  assert.equal((await briefChat.submit(first)).toast?.type, "success");
  await drain();
  assert.deepEqual(listens[0]!.answers, ["我来复述故事主线。", "WAV 口述决策"]);
  assert.match(listens[0]!.prompt.user, /含 1 条语音.*结合听到的内容和文字作答/);
  assert.equal(course(active!.id)[0]!.remediationNote, remediationNote);
  assert.match(JSON.stringify(briefChat.cards.at(-1)), /下集补讲/);
  const [briefCard, duplicateKeyCard] = memory(brief.id);
  assert.equal(briefCard!.cardKey, "event-1");
  assert.equal(duplicateKeyCard!.cardKey, localCardKey);
  assert.notEqual(duplicateKeyCard!.id, localCard!.id);

  t.mock.timers.setTime(now + 86_400_000 + 15 * 60_000);
  await briefChat.dailyPush();
  await drain();
  const second = course(active!.id)[1]!;
  assert.equal(second.status, "pushed");
  assert.equal(second.dueCardIdsJson, JSON.stringify([briefCard!.id]));
  assert.match(episodePrompts[1]!.user, /开篇用 2–3 句话.*补讲最初的决定如何影响后续结盟/);
  assert.ok(briefChat.speeches[1]!.startsWith(opening));
  assert.ok(episodePrompts[1]!.user.includes(briefCard!.cardKey));
  assert.ok(!episodePrompts[1]!.user.includes(localCardKey));
  assert.equal(tracks(brief.id)[1]!.lastDailyPushDate, "2030-01-03");

  reviewedCardId = briefCard!.id;
  await briefChat.message("这一选择改变了后续结盟。");
  await briefChat.message("/submit");
  await drain();
  assert.match(textReviews[0]!.user, /纯文字作答[\s\S]*本集抽查旧卡[\s\S]*1\. 这一选择改变了后续结盟。/);
  assert.equal(course(active!.id)[1]!.status, "completed");
  const briefMemory = memory(brief.id);
  assert.equal(briefMemory[0]!.reps, briefCard!.reps + 1);
  assert.ok(briefMemory[0]!.dueAt > Date.now());
  assert.deepEqual(briefMemory[1], duplicateKeyCard);
  assert.deepEqual(tracks(local.id), [localTrack]);
  assert.deepEqual(course(localTrack!.id), localBefore);
  assert.deepEqual(memory(local.id), [localCard]);

  const briefBefore = course(active!.id);
  await localChat.message("/now");
  assert.equal(course(localTrack!.id)[1]!.dueCardIdsJson, JSON.stringify([localCard!.id]));
  assert.deepEqual(course(active!.id), briefBefore);
  assert.deepEqual(memory(brief.id), briefMemory);
});
