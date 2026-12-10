import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmptyCard, fsrs, generatorParameters, Rating, State, type Card } from "ts-fsrs";
import { createInitialCard, scheduleReview, toFsrsCard, toMemoryState } from "../../src/capabilities/learning/fsrs.js";

const createdAt = new Date("2030-01-02T00:00:00Z");
const reviewAt = new Date("2030-02-01T00:00:00Z");

test("initializes the complete v5 memory state, including absent last_review", () => {
  const card = createInitialCard(createdAt);
  assert.deepEqual(card, createEmptyCard(createdAt));
  const row = toMemoryState(card);
  assert.equal(row.dueAt, createdAt.getTime());
  assert.equal(row.state, State.New);
  assert.equal(row.learningSteps, 0);
  assert.equal(row.lastReviewAt, null);
  const restored = toFsrsCard(row);
  // ts-fsrs emits an own last_review: undefined on new cards. SQLite stores that as NULL.
  assert.equal(restored.last_review, card.last_review);
  assert.deepEqual(toMemoryState(restored), row);
  assert.notStrictEqual(restored.due, card.due);
});

test("round-trips every FSRS v5 field, including nonzero learning_steps and epoch timestamps", () => {
  const card: Card = {
    due: new Date("2030-01-03T12:00:00.321Z"),
    stability: 23.8201,
    difficulty: 5.235,
    elapsed_days: 7,
    scheduled_days: 9,
    learning_steps: 3,
    reps: 12,
    lapses: 2,
    state: State.Relearning,
    last_review: new Date(0),
  };
  const row = toMemoryState(card);
  assert.deepEqual(row, {
    dueAt: card.due.getTime(), stability: 23.8201, difficulty: 5.235, elapsedDays: 7,
    scheduledDays: 9, learningSteps: 3, reps: 12, lapses: 2, state: State.Relearning, lastReviewAt: 0,
  });
  assert.deepEqual(toFsrsCard(row), card);
});

test("uses all four ratings with fuzz enabled without mutating the input", () => {
  const card = scheduleReview(createInitialCard(createdAt), 4, createdAt);
  const snapshot = structuredClone(card);
  const expected = fsrs(generatorParameters({ enable_fuzz: true })).repeat(card, reviewAt);
  for (const rating of [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy] as const) {
    const next = scheduleReview(card, rating, reviewAt);
    assert.deepEqual(next, expected[rating].card);
    assert.deepEqual(scheduleReview(card, rating, reviewAt), next);
    assert.equal(next.reps, card.reps + 1);
  }
  assert.deepEqual(card, snapshot);
});
