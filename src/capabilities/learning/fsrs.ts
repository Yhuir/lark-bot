import { createEmptyCard, fsrs, generatorParameters, Rating, type Card } from "ts-fsrs";
import type { LearningFsrsCard } from "./schema.js";
import type { ReviewGradeResult } from "./strategy.js";

type MemoryState = Omit<LearningFsrsCard, "id" | "botId" | "openId" | "trackId" | "episodeId" | "cardKey" | "prompt" | "reference">;

const scheduler = fsrs(generatorParameters({ enable_fuzz: true }));
const ratings = { 1: Rating.Again, 2: Rating.Hard, 3: Rating.Good, 4: Rating.Easy } as const;

export function createInitialCard(now: Date): Card {
  return createEmptyCard(now);
}

export function scheduleReview(card: Card, rating: ReviewGradeResult["rating"], now: Date): Card {
  return scheduler.repeat(card, now)[ratings[rating]].card;
}

export function toFsrsCard(row: MemoryState): Card {
  return {
    due: new Date(row.dueAt),
    stability: row.stability,
    difficulty: row.difficulty,
    elapsed_days: row.elapsedDays,
    scheduled_days: row.scheduledDays,
    learning_steps: row.learningSteps,
    reps: row.reps,
    lapses: row.lapses,
    state: row.state,
    ...(row.lastReviewAt === null ? {} : { last_review: new Date(row.lastReviewAt) }),
  };
}

export function toMemoryState(card: Card): MemoryState {
  return {
    dueAt: card.due.getTime(),
    stability: card.stability,
    difficulty: card.difficulty,
    elapsedDays: card.elapsed_days,
    scheduledDays: card.scheduled_days,
    learningSteps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    lastReviewAt: card.last_review?.getTime() ?? null,
  };
}
