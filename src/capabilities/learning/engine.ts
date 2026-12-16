import type { AudioReviewPart } from "../../platform/ai/types.js";
import type {
  CardActionResponse, FeishuBotPlugin, InboundMessage, PlatformContext,
} from "../../platform/plugin.js";
import {
  buildCatalogEpisodesCard, buildCatalogTopicsCard, buildCompleteCard, buildEpisodeCard, buildFeedbackCard,
  buildHelpCard, buildReminderCard, buildSettingsCard, buildStatsCard,
  LearningCardActionSchema, libraryTopicHint, pushTimeLabel, TOPICS_PER_PAGE, type LearningCardAction,
} from "./cards.js";
import { parseLearningCommand, type LevelUpTarget } from "./commands.js";
import { LearningRepository } from "./repository.js";
import type { LearningEpisode, LearningTrack } from "./schema.js";
import type {
  GeneratedEpisodePayload, LearningStrategy, LevelProgressDecision, ReviewGradeResult,
} from "./strategy.js";

interface LearningPluginOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly cronPush: string;
}

const shanghaiClock = new Intl.DateTimeFormat("en", {
  timeZone: "Asia/Shanghai",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const feedbackWaitMs = 2_500;
const busyDelivery = "正在准备或发送课程，请稍后再试。";
const busyGrading = "正在批改中，请等待反馈返回";
const busySubmit = "正在批改中，请勿重复提交";
const busySkip = "正在批改中，无法跳过";
const wrongOwner = "请在本人已绑定的单聊中操作。";
const staleEpisode = "这张卡片已失效，请使用当前剧集的卡片。";
const libraryNotImported = "历史分集库尚未导入，请联系管理员运行 pnpm history:import。";
const legacyHistoryTrack = `当前为旧版历史轨道，请发送 /topic <卷名> 切换至新书目。${libraryTopicHint}`;

function shanghaiTime(now: number) {
  const parts = shanghaiClock.formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value;
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    minuteOfDay: Number(value("hour")) * 60 + Number(value("minute")),
  };
}

function owns(track: LearningTrack, sender: { chatId: string; openId: string }) {
  return track.chatId === sender.chatId && track.openId === sender.openId;
}

function toast(type: NonNullable<CardActionResponse["toast"]>["type"], content: string) {
  return { toast: { type, content } };
}

function normalizeGrade(grade: ReviewGradeResult, hasAudio: boolean): ReviewGradeResult {
  const { dimensions } = grade;
  let overallScore = grade.overallScore;
  if (dimensions) {
    const { comprehension, grammar, pronunciation } = dimensions;
    const mean = hasAudio ? (comprehension + grammar + (pronunciation as number)) / 3 : (comprehension + grammar) / 2;
    overallScore = Number(mean.toFixed(2));
  }
  const rating = Math.min(4, Math.max(1, Math.round(overallScore))) as ReviewGradeResult["rating"];
  return {
    ...grade, overallScore, rating,
    ...(dimensions && !hasAudio ? { dimensions: { ...dimensions, pronunciation: null } } : {}),
  };
}

function nextLevel(current: string | null): LevelUpTarget | undefined {
  switch (current) {
    case "L1": return "L2";
    case "L2": return "L3";
    case "L3": return "L4";
  }
}

function levelUpFor(
  track: LearningTrack, episode: LearningEpisode, progress: LevelProgressDecision | undefined,
) {
  const targetLevel = nextLevel(track.level);
  if (targetLevel && progress?.suggestLevelUp && progress.targetLevel === targetLevel
    && track.status === "active" && episode.trackId === track.id && episode.generatedLevel === track.level
    && (episode.pushedAt as number) >= (track.levelStartedAt as number)) {
    return { trackId: track.id, targetLevel };
  }
}

export function createLearningPlugin(
  strategy: LearningStrategy<"generated" | "library">, { appId, appSecret, cronPush }: LearningPluginOptions,
): FeishuBotPlugin<LearningCardAction> {
  const [minute, hour] = cronPush.split(/\s+/).map(Number);
  const defaultDailyMinute = Number(hour) * 60 + Number(minute);
  const evaluateLevelProgress = strategy.evaluateLevelProgress?.bind(strategy);
  const gradingByUser = new Map<string, number>();
  const transitions = new Map<string, "topic" | "delivery">();
  // Before selection, only the catalog needs a binding. A saved track takes over once created.
  const catalogBindings = new Map<string, string>();
  let dailySweepRunning = false;
  const isEnglish = strategy.botId === "english";
  const isLibrary = strategy.contentMode === "library";
  const libraryIsEmpty = isLibrary && strategy.topics.length === 0;
  const dueCardKeyPrefix = isLibrary ? strategy.dueCardKeyPrefix : undefined;

  function busyReason(openId: string) {
    if (gradingByUser.has(openId)) return busyGrading;
    if (transitions.has(openId)) return busyDelivery;
  }

  function settings(track: LearningTrack) {
    return buildSettingsCard({
      dailyPushMinute: track.dailyPushMinute, defaultMinute: defaultDailyMinute, level: isEnglish ? track.level : null,
    });
  }

  async function withDeliveryLock<T>(openId: string, kind: "topic" | "delivery", work: () => Promise<T>): Promise<T> {
    transitions.set(openId, kind);
    try {
      return await work();
    } finally {
      transitions.delete(openId);
    }
  }

  async function createTrack(
    ctx: PlatformContext, repo: LearningRepository, msg: InboundMessage, previous: LearningTrack | undefined, query?: string,
  ) {
    return withDeliveryLock(msg.openId, "topic", async () => {
      if (strategy.contentMode === "library") {
        const topic = strategy.resolveTopic(query);
        if (!topic) {
          await ctx.feishu.sendText(msg.chatId, `未找到该卷。${libraryTopicHint}`);
          return;
        }
        const track = repo.createTrack(msg, topic.title, strategy.defaultLevel, topic.episodes, Date.now(), msg.messageId);
        catalogBindings.delete(msg.openId);
        return track;
      }
      const topic = query ?? strategy.defaultTopic;
      const level = previous ? previous.level : strategy.defaultLevel;
      const { items } = await ctx.ai.generateStructured(strategy.buildOutlinePrompt(topic, level), strategy.outlineSchema);
      return repo.createTrack(msg, topic, strategy.defaultLevel, items, Date.now(), msg.messageId);
    });
  }

  async function pushNext(
    ctx: PlatformContext, repo: LearningRepository, track: LearningTrack, date?: string, messageId?: string,
  ) {
    const uuid = (kind: "episode" | "complete", id: number) =>
      date === undefined ? undefined : `${ctx.botId}-daily-${date}-${kind}-${id}`;
    const next = repo.nextEpisode(track.id);
    if (!next) {
      const { completed, cards } = repo.trackProgress(track.id);
      await ctx.feishu.sendCard(track.chatId, buildCompleteCard(track, completed, cards, isLibrary), uuid("complete", track.id));
      repo.completeTrack(track.id, Date.now(), date, messageId);
      return;
    }

    let ready;
    if (next.status === "ready") {
      ready = next;
    } else {
      const dueCards = repo.dueCards(track.openId, Date.now(), strategy.dueCardLimit, dueCardKeyPrefix);
      let payload: GeneratedEpisodePayload;
      let speechText: string;
      if (strategy.contentMode === "library") {
        const snapshot = repo.librarySnapshot(next);
        if (!snapshot) {
          await ctx.feishu.sendText(track.chatId, legacyHistoryTrack);
          if (date !== undefined) repo.markReminderSent(track.id, date, Date.now());
          return;
        }
        const delivery = strategy.assembleEpisode({
          snapshot, dueCards, previousRemediationNote: repo.previousRemediationNote(next),
        });
        payload = { ...snapshot, displayTranscript: delivery.displayTranscript, questions: delivery.questions };
        speechText = delivery.speechText;
      } else {
        const prompt = strategy.buildEpisodePrompt({
          track, episode: next, ...repo.generationContext(next), dueCards,
        });
        payload = await ctx.ai.generateStructured(prompt, strategy.episodeSchema);
        speechText = payload.scriptText;
      }
      const audio = await ctx.ai.withTempWorkDir(async (workDir) => {
        const { opusPath, durationMs } = await ctx.ai.synthesizeFeishuOpus(
          speechText, strategy.getVoiceConfig(track), workDir,
        );
        const fileKey = await ctx.feishu.uploadOpus(opusPath, `ep_audio_${next.id}.opus`, durationMs);
        return { fileKey, durationMs };
      });
      ready = repo.saveReady(next, payload, dueCards.map(({ id }) => id), track.level, audio, Date.now(), messageId);
    }

    const card = buildEpisodeCard({
      episode: ready, fileKey: ready.audioFileKey,
      transcript: ready.displayTranscript,
      questions: JSON.parse(ready.questionsJson) as GeneratedEpisodePayload["questions"],
      hideTranscriptByDefault: strategy.hideTranscriptByDefault,
    });
    const cardMessageId = await ctx.feishu.sendCard(track.chatId, card, uuid("episode", ready.id));
    repo.markPushed(ready, cardMessageId, Date.now(), date, messageId);
  }

  async function dailyPush(ctx: PlatformContext) {
    if (libraryIsEmpty || dailySweepRunning) return;
    dailySweepRunning = true;
    try {
      const repo = new LearningRepository(ctx.db, ctx.botId);
      for (const { openId } of repo.listActiveTracks()) {
        if (transitions.has(openId) || gradingByUser.has(openId)) continue;
        const track = repo.activeTrack(openId);
        if (!track) continue;
        const { date, minuteOfDay } = shanghaiTime(Date.now());
        const effectiveMinute = track.dailyPushMinute ?? defaultDailyMinute;
        if (effectiveMinute < 0 || minuteOfDay < effectiveMinute || repo.hasDailyPush(openId, date)) continue;

        await withDeliveryLock(openId, "delivery", () => ctx.runInBackground("daily_push_user", async () => {
          const blocking = repo.blockingEpisode(track.id);
          if (blocking) {
            const uuid = `${ctx.botId}-daily-${date}-reminder-${blocking.id}`;
            await ctx.feishu.sendCard(track.chatId, buildReminderCard(blocking), uuid);
            repo.markReminderSent(track.id, date, Date.now());
          } else {
            await pushNext(ctx, repo, track, date);
          }
        }));
      }
    } finally {
      dailySweepRunning = false;
    }
  }

  async function grade(
    ctx: PlatformContext, repo: LearningRepository, track: LearningTrack, episode: LearningEpisode,
    snapshot: readonly number[], messageId?: string,
  ) {
    try {
      const submissions = repo.submissions(episode.id, snapshot);
      const audioCount = submissions.filter(({ kind }) => kind === "audio").length;
      const prompt = strategy.buildReviewPrompt({
        track, episode, audioCount, dueCardsUsed: repo.dueCardsUsed(track.openId, episode),
      });
      const hasAudio = audioCount > 0;
      const schema = strategy.getReviewSchema(hasAudio);
      let result: ReviewGradeResult;
      if (hasAudio) {
        result = await ctx.ai.withTempWorkDir(async (workDir) => {
          const parts: AudioReviewPart[] = [];
          for (const submission of submissions) {
            if (submission.kind === "text") {
              parts.push({ kind: "text", text: submission.contentText as string });
            } else {
              const opus = await ctx.feishu.downloadMessageAudio(
                submission.sourceMessageId, submission.audioFileKey as string, workDir,
              );
              parts.push({ kind: "audio", wavPath: await ctx.ai.convertOpusToWav(opus, workDir) });
            }
          }
          return ctx.ai.evaluateAudio(prompt, parts, schema);
        });
      } else {
        const answers = submissions.map(({ contentText }, i) => `${i + 1}. ${contentText}`).join("\n");
        result = await ctx.ai.generateStructured({ ...prompt, user: `${prompt.user}\n\n用户作答：\n${answers}` }, schema);
      }

      const { feedback, progress } = repo.completeReview(
        track, episode, normalizeGrade(result, hasAudio), new Date(), evaluateLevelProgress, messageId,
      );
      await ctx.feishu.sendCard(track.chatId, buildFeedbackCard(episode, feedback, levelUpFor(track, episode, progress)));
    } finally {
      gradingByUser.delete(track.openId);
    }
  }

  async function resendFeedback(
    ctx: PlatformContext, repo: LearningRepository, track: LearningTrack, episode: LearningEpisode,
  ) {
    const feedback = JSON.parse(episode.feedbackJson as string) as ReviewGradeResult;
    const progress = episode.trackId === track.id
      ? repo.levelProgress(track, Date.now(), evaluateLevelProgress)
      : undefined;
    const card = buildFeedbackCard(episode, feedback, levelUpFor(track, episode, progress));
    let resolveDone!: (status: "sent" | "failed") => void;
    const done = new Promise<"sent" | "failed">((resolve) => { resolveDone = resolve; });
    ctx.runInBackground("resend_feedback", async () => {
      let sent = false;
      try {
        await ctx.feishu.sendCard(track.chatId, card);
        sent = true;
      } finally {
        resolveDone(sent ? "sent" : "failed");
      }
    }, track.chatId);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const status = await Promise.race([
        done, new Promise<"waiting">((resolve) => { timer = setTimeout(resolve, feedbackWaitMs, "waiting"); }),
      ]);
      if (status === "sent") return toast("success", "批改已完成，已重新发送反馈卡片");
      if (status === "waiting") return toast("info", "批改已完成，正在重新发送反馈卡片");
      return toast("error", "批改已完成，反馈卡片重发失败，请重试。");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function submit(
    ctx: PlatformContext, repo: LearningRepository, track: LearningTrack, blocking: LearningEpisode | undefined,
    episodeId?: number, messageId?: string,
  ) {
    if (blocking && episodeId !== undefined && episodeId !== blocking.id) return toast("warning", staleEpisode);
    if (blocking) {
      if (transitions.get(track.openId) === "topic") return toast("warning", busyDelivery);
      if (gradingByUser.has(track.openId)) return toast("warning", busySubmit);
      const snapshot = repo.submissionSnapshot(blocking.id);
      if (snapshot.length === 0) return toast("info", "请先发送语音或文字作答，再提交批改。");
      gradingByUser.set(track.openId, blocking.id);
      ctx.runInBackground("grade_episode", () => grade(ctx, repo, track, blocking, snapshot, messageId), track.chatId);
      return toast("success", "已提交批改，稍后会收到反馈卡片。");
    }

    if (gradingByUser.has(track.openId)) {
      return toast("warning", busySubmit);
    }
    const reviewed = repo.feedbackEpisode(track.openId, episodeId);
    if (reviewed) return resendFeedback(ctx, repo, track, reviewed);
    return episodeId === undefined
      ? toast("info", "当前没有待复盘的剧集，也没有可重发的反馈。")
      : toast("warning", staleEpisode);
  }

  async function skip(
    ctx: PlatformContext, repo: LearningRepository, track: LearningTrack, blocking: LearningEpisode | undefined,
    origin: { episodeId: number } | { messageId: string },
  ) {
    const callback = "episodeId" in origin;
    if (callback && origin.episodeId !== blocking?.id) return toast("warning", staleEpisode);
    if (gradingByUser.has(track.openId)) return toast("warning", busySkip);
    if (transitions.has(track.openId)) return toast("warning", busyDelivery);
    if (!blocking) return toast("info", "当前没有待复盘的剧集。");

    const messageId = callback ? undefined : origin.messageId;
    const work = withDeliveryLock(track.openId, "delivery", async () => {
      repo.skipEpisode(blocking, Date.now(), messageId);
      await pushNext(ctx, repo, track, undefined, messageId);
    });
    if (callback) ctx.runInBackground("advance_after_skip", () => work, track.chatId);
    else await work;
    return toast("success", "已跳过本集。");
  }

  function welcome(track: LearningTrack) {
    const commands = track.level === null ? "" : "，或用 /level <L1|L2|L3|L4> 切换档位";
    const next = isLibrary
      ? `发送 /now 开始收听。${libraryTopicHint}发送 /stats 查看进度。`
      : `发送 /now 开始收听，/topic <主题> 换专题，/stats 查看进度${commands}。`;
    return `欢迎使用${strategy.displayName}。当前专题为《${track.topic}》。\n`
      + `${next}\n`
      + "收听后可分条作答，再发 /submit；用 /skip 跳过本集，或用 /ask <问题> 追问。发送 /settings 调整设置，/help 查看全部命令。";
  }

  return {
    id: strategy.botId,
    appId,
    appSecret,
    cardActionSchema: LearningCardActionSchema,
    schedules: [{ name: "daily_push", cron: "* * * * *", run: dailyPush }],
    onReady: dailyPush,
    async onMessage(ctx, msg) {
      const reply = (text: string) => ctx.feishu.sendText(msg.chatId, text);
      const repo = new LearningRepository(ctx.db, ctx.botId);
      if (repo.hasProcessedMessage(msg.messageId)) return;

      const command = msg.kind === "text" ? parseLearningCommand(msg.text, isLibrary) : null;
      let track = repo.activeTrack(msg.openId) ?? repo.latestTrack(msg.openId);
      const busy = busyReason(msg.openId);
      const boundChatId = track?.chatId ?? catalogBindings.get(msg.openId);
      if (boundChatId !== undefined && boundChatId !== msg.chatId) {
        if (command?.kind !== "start" || busy) {
          ctx.logger.warn({ openId: msg.openId, chatId: msg.chatId, messageId: msg.messageId }, "Ignored message from unbound chat");
          return;
        }
        if (track) {
          if (libraryIsEmpty) {
            await reply(libraryNotImported);
            return;
          }
          repo.updateTrackChat(track.id, msg.chatId, Date.now(), msg.messageId);
          await reply(welcome(track));
          return;
        }
      }
      if (command?.kind === "invalid") {
        await reply(command.reason);
        return;
      }
      if (command?.kind === "help") {
        await ctx.feishu.sendCard(msg.chatId, buildHelpCard(isEnglish, isLibrary));
        return;
      }
      if (command?.kind === "settings" || command?.kind === "time") {
        if (!track) {
          await reply(isLibrary
            ? `请先发送 /start 开启目录首卷。${libraryTopicHint}`
            : "请先发送 /start 开启默认专题，或发送 /topic <主题> 开启指定专题。");
        } else if (command.kind === "settings") {
          await ctx.feishu.sendCard(msg.chatId, settings(track));
        } else {
          const minute = command.action === "set" ? command.minute : track.dailyPushMinute;
          if (command.action === "set") repo.updateDailyPushMinute(track.id, command.minute, Date.now(), msg.messageId);
          await reply(`每日推送（上海时间） ${pushTimeLabel(minute, defaultDailyMinute)}`);
        }
        return;
      }
      if (command?.kind === "level" && !isEnglish) {
        await reply("此课程不支持 /level。");
        return;
      }
      if (libraryIsEmpty && (!track || command?.kind === "start" || command?.kind === "now"
        || command?.kind === "topic" || command?.kind === "catalog")) {
        await reply(libraryNotImported);
        return;
      }
      if (isLibrary && command?.kind === "catalog") {
        if (!track) catalogBindings.set(msg.openId, msg.chatId);
        await ctx.feishu.sendCard(msg.chatId, buildCatalogTopicsCard(
          strategy.topics, 1, track?.status === "active" ? track.topic : undefined,
        ));
        return;
      }
      if (!track || command?.kind === "topic") {
        if (busy) {
          await reply(busy);
          return;
        }
        track = await createTrack(ctx, repo, msg, track, command?.kind === "topic" ? command.topic : undefined);
        if (!track) return;
        if (command?.kind === "topic") {
          await reply(`已开启专题《${track.topic}》。发送 /now 收听首集。`);
          return;
        }
      }

      const blocking = track.status === "active" ? repo.blockingEpisode(track.id) : undefined;
      switch (command?.kind) {
        case "start":
          await reply(welcome(track));
          return;
        case "now":
          if (blocking) await reply("请先完成复盘，或发送 /skip 跳过本集。");
          else if (busy) await reply(busy);
          else if (track.status !== "active") await reply(isLibrary
            ? `当前专题已结束。${libraryTopicHint}` : "当前专题已结束，请发送 /topic <新主题>。");
          else await withDeliveryLock(track.openId, "delivery", () => pushNext(ctx, repo, track, undefined, msg.messageId));
          return;
        case "skip": {
          const result = await skip(ctx, repo, track, blocking, { messageId: msg.messageId });
          await reply(result.toast.content);
          return;
        }
        case "submit": {
          const result = await submit(ctx, repo, track, blocking, undefined, msg.messageId);
          await reply(result.toast.content);
          return;
        }
        case "stats":
          await ctx.feishu.sendCard(track.chatId, buildStatsCard(track, repo.stats(track, Date.now(), dueCardKeyPrefix)));
          return;
        case "level":
          if (busy) await reply(busy);
          else if (track.level === command.level) await reply(`当前已是 ${command.level}。`);
          else {
            repo.changeLevel(track.id, command.level, Date.now(), msg.messageId);
            await reply(`已切换至 ${command.level}，后续剧集将使用新档位。`);
          }
          return;
      }

      if (blocking && command?.kind !== "ask") {
        if (gradingByUser.has(track.openId)) await reply(busyGrading);
        else if (transitions.get(track.openId) === "topic") await reply(busyDelivery);
        else {
          repo.appendSubmission(blocking, msg);
          if (blocking.status === "pushed") await reply("已收到作答。可以继续补充，答完后提交批改。");
        }
      } else if (msg.kind === "text") {
        const currentEpisode = blocking ?? repo.lastPushedEpisode(track.id) ?? null;
        const prompt = strategy.buildAskPrompt({
          track, currentEpisode, audioScript: currentEpisode?.scriptText ?? null,
          question: command?.kind === "ask" ? command.question : msg.text,
        });
        await reply(await ctx.ai.generateText(prompt));
      } else {
        await reply("自由追问请发送文字（或 /ask <问题>）；如需开启新课程请发 /now");
      }
    },
    async onCardAction(ctx, action) {
      const repo = new LearningRepository(ctx.db, ctx.botId);
      const track = repo.activeTrack(action.openId) ?? repo.latestTrack(action.openId);
      const rejectUnbound = () => {
        ctx.logger.warn(
          { openId: action.openId, chatId: action.chatId, messageId: action.messageId },
          "Rejected card action from unbound user or chat",
        );
        return toast("error", wrongOwner);
      };
      if (track && !owns(track, action)) return rejectUnbound();

      const value = action.value;
      if (value.action === "catalog_topics" || value.action === "catalog_episodes" || value.action === "select_topic") {
        if (!track && catalogBindings.get(action.openId) !== action.chatId) return rejectUnbound();
        if (!isLibrary) return toast("error", "当前课程不支持本地目录。");
        if (libraryIsEmpty) return toast("error", libraryNotImported);

        const activeTitle = track?.status === "active" ? track.topic : undefined;
        if (value.action === "catalog_topics") {
          return { card: buildCatalogTopicsCard(strategy.topics, value.page, activeTitle) };
        }
        const index = strategy.topics.findIndex(({ id }) => id === value.topicId);
        if (index === -1) return toast("error", `未找到该卷。${libraryTopicHint}`);
        const topicsPage = Math.floor(index / TOPICS_PER_PAGE) + 1;
        if (value.action === "catalog_episodes") {
          const topic = strategy.getTopicOverview(value.topicId);
          if (!topic) return toast("error", `未找到该卷。${libraryTopicHint}`);
          const progress = track?.status === "active" && track.topic === topic.title
            ? repo.episodeStatuses(track.id) : undefined;
          return { card: buildCatalogEpisodesCard(topic, value.page, topicsPage, progress) };
        }

        const busy = busyReason(action.openId);
        if (busy) return toast("warning", busy);
        const topic = strategy.resolveTopic(value.topicId);
        if (!topic) return toast("error", `未找到该卷。${libraryTopicHint}`);
        if (topic.title === activeTitle) {
          return {
            ...toast("info", `当前已在学习《${topic.title}》`),
            card: buildCatalogTopicsCard(strategy.topics, topicsPage, activeTitle),
          };
        }
        return withDeliveryLock(action.openId, "topic", async () => {
          repo.createTrack(action, topic.title, strategy.defaultLevel, topic.episodes, Date.now());
          catalogBindings.delete(action.openId);
          return {
            ...toast("success", `已切换到《${topic.title}》，发送 /now 或点击「听今日课程」开始收听`),
            card: buildCatalogTopicsCard(strategy.topics, topicsPage, topic.title),
          };
        });
      }

      if (!track) return rejectUnbound();
      if (value.action === "set_push_time") {
        repo.updateDailyPushMinute(track.id, value.minute, Date.now());
        return { ...toast("success", "推送设置已保存。"), card: settings({ ...track, dailyPushMinute: value.minute }) };
      }
      const busy = busyReason(track.openId);
      if (value.action === "set_level") {
        if (!isEnglish) return toast("error", "此课程不支持英语档位。");
        if (busy) return toast("warning", busy);
        if (value.level === track.level) return toast("info", `当前已是 ${value.level}。`);
        repo.changeLevel(track.id, value.level, Date.now());
        return { ...toast("success", `已切换至 ${value.level}。`), card: settings({ ...track, level: value.level }) };
      }
      if (value.action === "confirm_level_up") {
        if (track.status !== "active" || track.id !== value.trackId || nextLevel(track.level) !== value.targetLevel) {
          return toast("warning", "这张升档卡片已失效，请查看当前档位。");
        }
        if (busy) return toast("warning", busy);
        const progress = repo.levelProgress(track, Date.now(), evaluateLevelProgress);
        if (!progress?.suggestLevelUp || progress.targetLevel !== value.targetLevel) {
          return toast("warning", "当前未满足升档条件，请继续练习。");
        }
        repo.changeLevel(track.id, value.targetLevel, Date.now());
        return toast("success", `已升至 ${value.targetLevel}。`);
      }

      const blocking = track.status === "active" ? repo.blockingEpisode(track.id) : undefined;
      if (value.action === "skip_episode") return skip(ctx, repo, track, blocking, value);
      return submit(ctx, repo, track, blocking, value.episodeId);
    },
  };
}
