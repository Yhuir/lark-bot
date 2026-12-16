import type { LibraryLearningStrategy } from "../../capabilities/learning/strategy.js";
import { resolveHistoryTopic, type HistoryLibrary } from "./library.js";
import { buildHistoryAskPrompt, buildHistoryReviewPrompt } from "./prompts.js";
import { historyReviewSchema } from "./schemas.js";

export function createHistoryStrategy(voiceType: string, library: HistoryLibrary): LibraryLearningStrategy {
  return {
    contentMode: "library",
    botId: "history",
    displayName: "历史随身听",
    defaultLevel: null,
    dueCardLimit: 1,
    dueCardKeyPrefix: "lib:",
    hideTranscriptByDefault: false,
    getVoiceConfig: () => ({ voiceType, speedRatio: 1.0 }),
    topics: library.topics.map(({ id, title, episodes }) => ({ id: id.trim(), title, episodeCount: episodes.length })),
    getTopicOverview(topicId) {
      const topic = library.topics.find(({ id }) => id.trim() === topicId);
      if (!topic) return undefined;
      return {
        id: topicId,
        title: topic.title,
        episodes: topic.episodes.map(({ orderIndex, title, audioScript }) => ({
          orderIndex, title, charCount: audioScript.length,
        })),
      };
    },
    resolveTopic(query) {
      const topic = resolveHistoryTopic(library, query);
      if (!topic) return undefined;
      return {
        title: topic.title,
        episodes: topic.episodes.map((episode) => ({
          orderIndex: episode.orderIndex, title: episode.title, focusSummary: episode.focus,
          scriptText: episode.audioScript, displayTranscript: episode.displayTranscript, summary: episode.summary,
          questions: [episode.q1, episode.q2, episode.defaultQ3],
          newKnowledgeItems: episode.newCards.map(({ cardKey, question, referenceAnswer }) => ({
            key: cardKey, prompt: question, reference: referenceAnswer,
          })),
        })),
      };
    },
    assembleEpisode({ snapshot, dueCards, previousRemediationNote }) {
      const [q1, q2, defaultQ3] = snapshot.questions;
      const [dueCard] = dueCards;
      return {
        speechText: previousRemediationNote
          ? `上集小复盘：${previousRemediationNote}。好了，咱们接着往下讲。\n\n${snapshot.scriptText}`
          : snapshot.scriptText,
        displayTranscript: previousRemediationNote
          ? `> 上集补漏：${previousRemediationNote}\n\n${snapshot.displayTranscript}`
          : snapshot.displayTranscript,
        questions: [q1, q2, dueCard ? dueCard.prompt : defaultQ3],
      };
    },
    buildReviewPrompt: buildHistoryReviewPrompt,
    getReviewSchema: () => historyReviewSchema,
    buildAskPrompt: buildHistoryAskPrompt,
  };
}
