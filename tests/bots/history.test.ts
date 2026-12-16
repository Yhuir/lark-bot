import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { z } from "zod";
import { createHistoryStrategy } from "../../src/bots/history/index.js";
import { loadHistoryLibraryFromEntries, resolveHistoryTopic } from "../../src/bots/history/library.js";
import { historyReviewSchema } from "../../src/bots/history/schemas.js";

const fileName = "01-shiji-sample.json";
const rawText = await readFile(new URL(`../fixtures/history-library/${fileName}`, import.meta.url), "utf8");
const library = loadHistoryLibraryFromEntries([{ fileName, rawText }]);
const shiji = library.topics[0]!;

const review = {
  rating: 3,
  overallScore: 3.25,
  highlights: ["抓住了决策动机"],
  gapsAndCorrections: [],
  needsRemediation: false,
  remediationNote: null,
  reviewedCardRatings: [],
};

test("history review enforces score bounds, discrete ratings and consistent remediation", () => {
  const properties = z.toJSONSchema(historyReviewSchema).properties!;
  assert.equal("dimensions" in properties, false);
  assert.equal("extraCardsToCreate" in properties, false);
  assert.deepEqual(historyReviewSchema.parse(review), review);
  for (const rating of [1, 2, 3, 4]) {
    const valid = {
      ...review, rating, overallScore: rating, needsRemediation: true, remediationNote: "因".repeat(100),
      reviewedCardRatings: [{ cardId: 13, rating }],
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

test("loads a public-domain sample and resolves it by default, title, id and normalized aliases", () => {
  assert.equal(library.topics.length, 1);
  assert.deepEqual(shiji.episodes.map(({ orderIndex }) => orderIndex), [1, 2]);
  for (const query of [undefined, "  史记  ", " SHIJI ", " 太史公书 ", " records OF the grand historian "]) {
    assert.equal(resolveHistoryTopic(library, query), shiji);
  }
  assert.equal(resolveHistoryTopic(library, "未知卷"), undefined);
  assert.equal(resolveHistoryTopic(library, " "), undefined);
  const empty = loadHistoryLibraryFromEntries([]);
  assert.deepEqual(empty, { topics: [] });
  assert.equal(resolveHistoryTopic(empty), undefined);

  const strategy = createHistoryStrategy("history-voice", library);
  assert.equal(strategy.contentMode, "library");
  assert.equal(strategy.dueCardKeyPrefix, "lib:");
  assert.deepEqual(strategy.topics, [{ id: "shiji", title: "史记", episodeCount: 2 }]);
  assert.deepEqual(strategy.getTopicOverview("shiji"), {
    id: "shiji", title: "史记",
    episodes: shiji.episodes.map(({ orderIndex, title, audioScript }) => ({ orderIndex, title, charCount: audioScript.length })),
  });
  assert.equal(strategy.getTopicOverview("太史公书"), undefined);
  assert.ok(!("buildOutlinePrompt" in strategy));
  assert.ok(!("buildEpisodePrompt" in strategy));
});

test("validates snapshot fields and rejects malformed JSON with file and field context", () => {
  const mutate = (edit: (volume: typeof shiji) => void) => {
    const volume = structuredClone(shiji);
    edit(volume);
    return () => loadHistoryLibraryFromEntries([{ fileName, rawText: JSON.stringify(volume) }]);
  };
  assert.throws(() => loadHistoryLibraryFromEntries([{ fileName, rawText: "{" }]), /01-shiji-sample\.json JSON/);
  assert.throws(mutate((volume) => { volume.id = " "; }), /01-shiji-sample\.json id/);
  assert.throws(mutate((volume) => { volume.episodes = []; }), /01-shiji-sample\.json episodes/);
  assert.throws(mutate((volume) => { volume.episodes[1]!.orderIndex = 3; }), /episodes\[1\]\.orderIndex/);
  assert.throws(mutate((volume) => { volume.episodes[0]!.audioScript = "史".repeat(2001); }), /audioScript.*2000/);
  assert.throws(mutate((volume) => { volume.episodes[0]!.displayTranscript = "史".repeat(801); }), /displayTranscript.*800/);
  assert.throws(mutate((volume) => { volume.episodes[0]!.defaultQ3 = " "; }), /defaultQ3/);
  assert.throws(mutate((volume) => { volume.episodes[0]!.newCards = []; }), /episodes\[0\]\.newCards/);
  assert.throws(mutate((volume) => { volume.episodes[0]!.newCards[0]!.cardKey = "legacy-key"; }), /cardKey.*lib:/);
  assert.throws(mutate((volume) => {
    volume.episodes[1]!.newCards[0]!.cardKey = volume.episodes[0]!.newCards[0]!.cardKey;
  }), /episodes\[1\]\.newCards\[0\]\.cardKey.*重复/);
  assert.doesNotThrow(mutate((volume) => {
    volume.episodes[0]!.audioScript = "史".repeat(2000);
    volume.episodes[0]!.displayTranscript = "史".repeat(800);
  }));
});

test("rejects title, id and alias collisions and duplicated card keys across volumes", () => {
  const second = {
    id: "second", title: "第二卷", aliases: ["other"],
    episodes: shiji.episodes.map((episode) => ({
      ...episode, newCards: episode.newCards.map((card) => ({ ...card, cardKey: `${card.cardKey}-second` })),
    })),
  };
  const loadBoth = (other: typeof second) => loadHistoryLibraryFromEntries([
    { fileName, rawText }, { fileName: "02-second.json", rawText: JSON.stringify(other) },
  ]);
  const both = loadBoth(second);
  assert.deepEqual(both.topics.map(({ title }) => title), ["史记", "第二卷"]);
  assert.throws(() => loadBoth({ ...second, id: " SHIJI " }), /02-second\.json id.*01-shiji-sample\.json id/);
  assert.throws(() => loadBoth({ ...second, title: "史记" }), /02-second\.json title.*01-shiji-sample\.json title/);
  assert.throws(() => loadBoth({ ...second, aliases: [" RECORDS OF THE GRAND HISTORIAN "] }),
    /02-second\.json aliases\[0\].*01-shiji-sample\.json aliases\[1\]/);
  assert.throws(() => loadBoth({ ...second, aliases: [" shiji "] }), /02-second\.json aliases\[0\].*01-shiji-sample\.json id/);
  assert.throws(() => loadBoth({ ...second, episodes: shiji.episodes }), /02-second\.json.*cardKey.*01-shiji-sample\.json/);
});
