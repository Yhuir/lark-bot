import { and, asc, count, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, lt, lte, sql } from "drizzle-orm";
import { hasProcessedEvent, recordProcessedEvent, type AppDb } from "../../platform/db.js";
import type { InboundMessage } from "../../platform/plugin.js";
import { createInitialCard, scheduleReview, toFsrsCard, toMemoryState } from "./fsrs.js";
import {
  learningEpisodes, learningFsrsCards, learningSubmissions, learningTracks,
  type LearningEpisode, type LearningTrack,
} from "./schema.js";
import type {
  GeneratedEpisodePayload, GeneratedOutlineItem, LearningStrategy, LibraryEpisodeSnapshot, ReviewGradeResult,
} from "./strategy.js";

type Transaction = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type EpisodeStatus = LearningEpisode["status"];
type ReadyEpisode = LearningEpisode & {
  status: "ready";
  audioFileKey: string;
  audioDurationMs: number;
  displayTranscript: string;
  questionsJson: string;
};
type PlannedEpisode = LearningEpisode & { status: "planned" };

const blockingStatuses = ["pushed", "collecting"] as const;
const submissionOrder = [asc(learningSubmissions.createdAt), asc(learningSubmissions.id)] as const;
const reviewWindow = 7;
const lapseWindowMs = 14 * 86_400_000;

export class LearningRepository {
  constructor(private readonly db: AppDb, private readonly botId: string) {}

  private userTracks(openId: string) {
    return and(eq(learningTracks.botId, this.botId), eq(learningTracks.openId, openId));
  }

  private userCards(openId: string) {
    return and(eq(learningFsrsCards.botId, this.botId), eq(learningFsrsCards.openId, openId));
  }

  listActiveTracks() {
    return this.db.select().from(learningTracks)
      .where(and(eq(learningTracks.botId, this.botId), eq(learningTracks.status, "active")))
      .orderBy(asc(learningTracks.id)).all();
  }

  activeTrack(openId: string) {
    return this.db.select().from(learningTracks)
      .where(and(this.userTracks(openId), eq(learningTracks.status, "active"))).get();
  }

  latestTrack(openId: string) {
    return this.db.select().from(learningTracks).where(this.userTracks(openId))
      .orderBy(desc(learningTracks.id)).get();
  }

  hasProcessedMessage(messageId: string): boolean {
    return hasProcessedEvent(this.db, this.botId, messageId);
  }

  private write<T>(now: number, messageId: string | undefined, change: (tx: Transaction) => T): T {
    return this.db.transaction((tx) => {
      const result = change(tx);
      if (messageId !== undefined) recordProcessedEvent(tx, this.botId, messageId, now);
      return result;
    });
  }

  createTrack(
    owner: Pick<InboundMessage, "chatId" | "openId">,
    topic: string,
    defaultLevel: string | null,
    episodes: readonly (GeneratedOutlineItem | LibraryEpisodeSnapshot)[],
    now: number,
    messageId?: string,
  ) {
    return this.write(now, messageId, (tx) => {
      const previousTrack = this.latestTrack(owner.openId);
      tx.update(learningTracks).set({ status: "archived", updatedAt: now })
        .where(and(this.userTracks(owner.openId), eq(learningTracks.status, "active"))).run();
      const level = previousTrack ? previousTrack.level : defaultLevel;
      const track = tx.insert(learningTracks).values({
        botId: this.botId,
        chatId: owner.chatId,
        openId: owner.openId,
        topic,
        level,
        levelStartedAt: previousTrack ? previousTrack.levelStartedAt : level === null ? null : now,
        dailyPushMinute: previousTrack?.dailyPushMinute,
        easeMode: previousTrack?.easeMode ?? 0,
        createdAt: now,
        updatedAt: now,
      }).returning().get();
      tx.insert(learningEpisodes).values(episodes.map((episode) => ({
        trackId: track.id, botId: this.botId, status: "planned" as const,
        orderIndex: episode.orderIndex, title: episode.title, focusSummary: episode.focusSummary,
        ...("scriptText" in episode ? {
          scriptText: episode.scriptText, displayTranscript: episode.displayTranscript, summary: episode.summary,
          questionsJson: JSON.stringify(episode.questions),
          newKnowledgeItemsJson: JSON.stringify(episode.newKnowledgeItems),
        } : {}),
      }))).run();
      return track;
    });
  }

  hasDailyPush(openId: string, date: string): boolean {
    return this.db.select({ id: learningTracks.id }).from(learningTracks).where(and(
      this.userTracks(openId), eq(learningTracks.lastDailyPushDate, date),
    )).get() !== undefined;
  }

  private trackEpisodes(trackId: number) {
    return and(eq(learningEpisodes.botId, this.botId), eq(learningEpisodes.trackId, trackId));
  }

  episodeStatuses(trackId: number) {
    return this.db.select({ orderIndex: learningEpisodes.orderIndex, status: learningEpisodes.status })
      .from(learningEpisodes).where(this.trackEpisodes(trackId)).all();
  }

  private episodeInState(episode: LearningEpisode, statuses: readonly EpisodeStatus[]) {
    return and(
      this.trackEpisodes(episode.trackId), eq(learningEpisodes.id, episode.id),
      inArray(learningEpisodes.status, statuses),
    );
  }

  blockingEpisode(trackId: number) {
    return this.db.select().from(learningEpisodes)
      .where(and(this.trackEpisodes(trackId), inArray(learningEpisodes.status, blockingStatuses)))
      .orderBy(asc(learningEpisodes.orderIndex)).get();
  }

  nextEpisode(trackId: number): ReadyEpisode | PlannedEpisode | undefined {
    return this.db.select().from(learningEpisodes)
      .where(and(this.trackEpisodes(trackId), inArray(learningEpisodes.status, ["ready", "planned"])))
      .orderBy(desc(eq(learningEpisodes.status, "ready")), asc(learningEpisodes.orderIndex)).get() as
      ReadyEpisode | PlannedEpisode | undefined;
  }

  lastPushedEpisode(trackId: number) {
    return this.db.select().from(learningEpisodes)
      .where(and(this.trackEpisodes(trackId), isNotNull(learningEpisodes.pushedAt)))
      .orderBy(desc(learningEpisodes.orderIndex)).get();
  }

  librarySnapshot(episode: PlannedEpisode): GeneratedEpisodePayload | undefined {
    // Legacy history outlines have no script. The other snapshot fields were written with the script.
    if (episode.scriptText === null) return undefined;
    return {
      title: episode.title, scriptText: episode.scriptText,
      displayTranscript: episode.displayTranscript as string, summary: episode.summary as string,
      questions: JSON.parse(episode.questionsJson as string) as GeneratedEpisodePayload["questions"],
      newKnowledgeItems: JSON.parse(episode.newKnowledgeItemsJson as string) as GeneratedEpisodePayload["newKnowledgeItems"],
    };
  }

  previousRemediationNote(episode: PlannedEpisode) {
    const lastReview = this.db.select({
      needsRemediation: learningEpisodes.needsRemediation, note: learningEpisodes.remediationNote,
    }).from(learningEpisodes).where(and(
      this.trackEpisodes(episode.trackId), lt(learningEpisodes.orderIndex, episode.orderIndex),
      eq(learningEpisodes.status, "completed"),
    )).orderBy(desc(learningEpisodes.orderIndex)).get();
    return lastReview?.needsRemediation && lastReview.note?.trim() ? lastReview.note : null;
  }

  generationContext(episode: PlannedEpisode) {
    const earlier = and(this.trackEpisodes(episode.trackId), lt(learningEpisodes.orderIndex, episode.orderIndex));
    const previous = this.db.select({ focus: learningEpisodes.focusSummary }).from(learningEpisodes)
      .where(earlier).orderBy(desc(learningEpisodes.orderIndex)).get();
    const summaries = this.db.select({ summary: learningEpisodes.summary }).from(learningEpisodes)
      .where(and(earlier, isNotNull(learningEpisodes.summary))).orderBy(desc(learningEpisodes.orderIndex)).limit(2).all();
    const later = this.db.select({ id: learningEpisodes.id }).from(learningEpisodes)
      .where(and(this.trackEpisodes(episode.trackId), gt(learningEpisodes.orderIndex, episode.orderIndex))).get();

    return {
      isLastEpisodeInTrack: later === undefined,
      previousOutlineFocus: previous?.focus ?? null,
      recentSummaries: summaries.map(({ summary }) => summary as string),
      previousRemediationNote: this.previousRemediationNote(episode),
    };
  }

  private dueCardFilter(openId: string, now: number, prefix?: string) {
    return and(this.userCards(openId), lte(learningFsrsCards.dueAt, now),
      prefix === undefined ? undefined : sql`substr(${learningFsrsCards.cardKey}, 1, length(${prefix})) = ${prefix}`);
  }

  dueCards(openId: string, now: number, limit: number, prefix?: string) {
    return this.db.select().from(learningFsrsCards)
      .where(this.dueCardFilter(openId, now, prefix))
      .orderBy(asc(learningFsrsCards.dueAt), asc(learningFsrsCards.id)).limit(limit).all();
  }

  dueCardsUsed(openId: string, episode: LearningEpisode, reader: Pick<AppDb, "select"> = this.db) {
    const ids = JSON.parse(episode.dueCardIdsJson as string) as number[];
    if (ids.length === 0) return [];
    const cards = reader.select().from(learningFsrsCards)
      .where(and(this.userCards(openId), inArray(learningFsrsCards.id, ids))).all();
    const cardsById = new Map(cards.map((card) => [card.id, card]));
    return [...new Set(ids)].flatMap((id) => cardsById.get(id) ?? []);
  }

  saveReady(
    episode: PlannedEpisode, payload: GeneratedEpisodePayload, dueCardIds: readonly number[],
    level: string | null, audio: { fileKey: string; durationMs: number }, now: number, messageId?: string,
  ): ReadyEpisode {
    return this.write(now, messageId, (tx) => {
      const ready = tx.update(learningEpisodes).set({
        status: "ready", title: payload.title, scriptText: payload.scriptText, summary: payload.summary,
        displayTranscript: payload.displayTranscript, questionsJson: JSON.stringify(payload.questions),
        dueCardIdsJson: JSON.stringify(dueCardIds), newKnowledgeItemsJson: JSON.stringify(payload.newKnowledgeItems),
        generatedLevel: level, audioFileKey: audio.fileKey, audioDurationMs: audio.durationMs,
      }).where(this.episodeInState(episode, ["planned"])).returning().get();
      if (!ready) throw new Error(`Episode ${episode.id} was no longer planned`);
      return ready as ReadyEpisode;
    });
  }

  markPushed(episode: ReadyEpisode, cardMessageId: string, now: number, date?: string, messageId?: string) {
    this.write(now, messageId, (tx) => {
      const update = tx.update(learningEpisodes).set({ status: "pushed", cardMessageId, pushedAt: now })
        .where(this.episodeInState(episode, ["ready"])).run();
      if (update.changes !== 1) throw new Error(`Episode ${episode.id} was no longer ready`);
      if (date !== undefined) this.updateTrack(tx, episode.trackId, now, { lastDailyPushDate: date });
    });
  }

  private updateTrack(
    tx: Transaction, trackId: number, now: number, values: Partial<typeof learningTracks.$inferInsert>,
  ) {
    tx.update(learningTracks).set({ ...values, updatedAt: now })
      .where(and(eq(learningTracks.id, trackId), eq(learningTracks.botId, this.botId))).run();
  }

  updateDailyPushMinute(trackId: number, minute: number, now: number, messageId?: string) {
    this.write(now, messageId, (tx) => this.updateTrack(tx, trackId, now, { dailyPushMinute: minute }));
  }

  updateTrackChat(trackId: number, chatId: string, now: number, messageId?: string) {
    this.write(now, messageId, (tx) => this.updateTrack(tx, trackId, now, { chatId }));
  }

  markReminderSent(trackId: number, date: string, now: number) {
    this.write(now, undefined, (tx) => this.updateTrack(tx, trackId, now, { lastDailyPushDate: date }));
  }

  completeTrack(trackId: number, now: number, date?: string, messageId?: string) {
    this.write(now, messageId, (tx) => this.updateTrack(tx, trackId, now, {
      status: "completed", ...(date === undefined ? {} : { lastDailyPushDate: date }),
    }));
  }

  skipEpisode(episode: LearningEpisode, now: number, messageId?: string) {
    this.write(now, messageId, (tx) => {
      const update = tx.update(learningEpisodes).set({ status: "skipped" })
        .where(this.episodeInState(episode, blockingStatuses)).run();
      if (update.changes !== 1) throw new Error(`Episode ${episode.id} could no longer be skipped`);
    });
  }

  appendSubmission(episode: LearningEpisode, message: InboundMessage) {
    const now = message.receivedAt.getTime();
    this.write(now, message.messageId, (tx) => {
      const update = tx.update(learningEpisodes).set({ status: "collecting" })
        .where(this.episodeInState(episode, blockingStatuses)).run();
      if (update.changes !== 1) throw new Error(`Episode ${episode.id} was no longer accepting submissions`);
      tx.insert(learningSubmissions).values({
        episodeId: episode.id,
        botId: this.botId,
        kind: message.kind,
        sourceMessageId: message.messageId,
        createdAt: now,
        ...(message.kind === "text" ? { contentText: message.text } : {
          audioFileKey: message.fileKey, durationMs: message.durationMs,
        }),
      }).run();
    });
  }

  submissionSnapshot(episodeId: number): number[] {
    return this.db.select({ id: learningSubmissions.id }).from(learningSubmissions)
      .where(and(eq(learningSubmissions.botId, this.botId), eq(learningSubmissions.episodeId, episodeId)))
      .orderBy(...submissionOrder).limit(10).all().map(({ id }) => id);
  }

  submissions(episodeId: number, ids: readonly number[]) {
    return this.db.select().from(learningSubmissions).where(and(
      eq(learningSubmissions.botId, this.botId), eq(learningSubmissions.episodeId, episodeId),
      inArray(learningSubmissions.id, ids),
    )).orderBy(...submissionOrder).all();
  }

  feedbackEpisode(openId: string, episodeId?: number) {
    return this.db.select(getTableColumns(learningEpisodes)).from(learningEpisodes)
      .innerJoin(learningTracks, eq(learningTracks.id, learningEpisodes.trackId)).where(and(
      eq(learningEpisodes.botId, this.botId), eq(learningEpisodes.status, "completed"),
      this.userTracks(openId),
      isNotNull(learningEpisodes.feedbackJson),
      episodeId === undefined ? undefined : eq(learningEpisodes.id, episodeId),
    )).orderBy(desc(learningEpisodes.completedAt), desc(learningEpisodes.id)).get();
  }

  completeReview(
    track: LearningTrack, episode: LearningEpisode, grade: ReviewGradeResult, now: Date,
    evaluateLevelProgress: LearningStrategy["evaluateLevelProgress"], messageId?: string,
  ) {
    const timestamp = now.getTime();
    return this.write(timestamp, messageId, (tx) => {
      const dueCards = new Map(this.dueCardsUsed(track.openId, episode, tx).map((card) => [card.id, card]));
      const ratings: ReviewGradeResult["reviewedCardRatings"][number][] = [];

      for (const rating of grade.reviewedCardRatings) {
        const card = dueCards.get(rating.cardId);
        if (!card) continue;
        dueCards.delete(card.id);
        ratings.push(rating);
        const next = scheduleReview(toFsrsCard(card), rating.rating, now);
        tx.update(learningFsrsCards).set(toMemoryState(next))
          .where(and(this.userCards(track.openId), eq(learningFsrsCards.id, card.id))).run();
      }

      const feedback: ReviewGradeResult = { ...grade, reviewedCardRatings: ratings };
      const update = tx.update(learningEpisodes).set({
        status: "completed", completedAt: timestamp, reviewRating: feedback.rating, reviewScore: feedback.overallScore,
        feedbackJson: JSON.stringify(feedback), needsRemediation: feedback.needsRemediation ? 1 : 0,
        remediationNote: feedback.remediationNote,
      }).where(this.episodeInState(episode, ["collecting"])).run();
      if (update.changes !== 1) throw new Error(`Episode ${episode.id} was no longer accepting a review`);

      const knowledge = JSON.parse(episode.newKnowledgeItemsJson as string) as GeneratedEpisodePayload["newKnowledgeItems"];
      const initial = toMemoryState(createInitialCard(now));
      for (const item of [...knowledge, ...(feedback.extraCardsToCreate ?? [])]) {
        tx.insert(learningFsrsCards).values({
          botId: this.botId, openId: track.openId, trackId: track.id, episodeId: episode.id, cardKey: item.key,
          prompt: item.prompt, reference: item.reference, ...initial,
        }).onConflictDoUpdate({
          target: [learningFsrsCards.botId, learningFsrsCards.openId, learningFsrsCards.cardKey],
          set: { prompt: item.prompt, reference: item.reference },
        }).run();
      }

      const progress = this.levelProgress(track, timestamp, evaluateLevelProgress, tx);
      if (progress && progress.enableEaseMode !== (track.easeMode === 1)) {
        this.updateTrack(tx, track.id, timestamp, { easeMode: progress.enableEaseMode ? 1 : 0 });
      }
      return { feedback, progress };
    });
  }

  changeLevel(trackId: number, level: string, now: number, messageId?: string) {
    this.write(now, messageId, (tx) => {
      this.updateTrack(tx, trackId, now, { level, levelStartedAt: now, easeMode: 0 });
      tx.update(learningEpisodes).set({
        status: "planned", scriptText: null, displayTranscript: null, summary: null, questionsJson: null,
        dueCardIdsJson: null, newKnowledgeItemsJson: null, generatedLevel: null,
        audioFileKey: null, audioDurationMs: null, cardMessageId: null,
      }).where(and(this.trackEpisodes(trackId), eq(learningEpisodes.status, "ready"))).run();
    });
  }

  private recentScores(track: LearningTrack, reader: Pick<AppDb, "select">) {
    return reader.select({ score: learningEpisodes.reviewScore }).from(learningEpisodes)
      .innerJoin(learningTracks, eq(learningTracks.id, learningEpisodes.trackId)).where(and(
      this.userTracks(track.openId), eq(learningEpisodes.botId, this.botId), eq(learningEpisodes.status, "completed"),
      isNotNull(learningEpisodes.reviewScore),
      track.level === null ? undefined : and(
        eq(learningEpisodes.generatedLevel, track.level),
        gte(learningEpisodes.pushedAt, track.levelStartedAt as number),
      ),
    )).orderBy(desc(learningEpisodes.completedAt), desc(learningEpisodes.id)).limit(reviewWindow).all()
      .map(({ score }) => score as number);
  }

  private lapseRate14d(openId: string, now: number, reader: Pick<AppDb, "select">): number | null {
    const episodes = reader.select({
      feedbackJson: learningEpisodes.feedbackJson, dueCardIdsJson: learningEpisodes.dueCardIdsJson,
    }).from(learningEpisodes)
      .innerJoin(learningTracks, eq(learningTracks.id, learningEpisodes.trackId)).where(and(
      this.userTracks(openId), eq(learningEpisodes.botId, this.botId), eq(learningEpisodes.status, "completed"),
      gte(learningEpisodes.completedAt, now - lapseWindowMs),
      isNotNull(learningEpisodes.feedbackJson), isNotNull(learningEpisodes.dueCardIdsJson),
    )).all();
    let reviewCount = 0;
    let lapseCount = 0;
    for (const episode of episodes) {
      const due = new Set(JSON.parse(episode.dueCardIdsJson as string) as number[]);
      const feedback = JSON.parse(episode.feedbackJson as string) as ReviewGradeResult;
      for (const { cardId, rating } of feedback.reviewedCardRatings) {
        if (!due.delete(cardId)) continue;
        reviewCount++;
        if (rating === 1) lapseCount++;
      }
    }
    return reviewCount < 3 ? null : lapseCount / reviewCount;
  }

  levelProgress(
    track: LearningTrack, now: number,
    evaluate: LearningStrategy["evaluateLevelProgress"], reader: Pick<AppDb, "select"> = this.db,
  ) {
    if (track.level === null || !evaluate) return undefined;
    return evaluate({
      currentLevel: track.level,
      currentEaseMode: track.easeMode === 1,
      recentScores: this.recentScores(track, reader),
      lapseRate14d: this.lapseRate14d(track.openId, now, reader),
    });
  }

  trackProgress(trackId: number) {
    const { total } = this.db.select({ total: count() }).from(learningEpisodes).where(this.trackEpisodes(trackId)).get()!;
    const { completed } = this.db.select({ completed: count() }).from(learningEpisodes)
      .where(and(this.trackEpisodes(trackId), eq(learningEpisodes.status, "completed"))).get()!;
    const { cards } = this.db.select({ cards: count() }).from(learningFsrsCards)
      .where(and(eq(learningFsrsCards.botId, this.botId), eq(learningFsrsCards.trackId, trackId))).get()!;
    return { total, completed, cards };
  }

  stats(track: LearningTrack, now: number, prefix?: string) {
    const { due } = this.db.select({ due: count() }).from(learningFsrsCards)
      .where(this.dueCardFilter(track.openId, now, prefix)).get()!;
    const scores = this.recentScores(track, this.db);
    return {
      ...this.trackProgress(track.id), due,
      average: scores.length === 0 ? null : scores.reduce((sum, score) => sum + score, 0) / scores.length,
    };
  }
}
