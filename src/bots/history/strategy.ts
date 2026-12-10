import type { LearningStrategy } from "../../capabilities/learning/strategy.js";
import { buildHistoryAskPrompt, buildHistoryEpisodePrompt, buildHistoryOutlinePrompt, buildHistoryReviewPrompt } from "./prompts.js";
import { historyEpisodeSchema, historyOutlineSchema, historyReviewSchema } from "./schemas.js";

export function createHistoryStrategy(voiceType: string): LearningStrategy {
  return {
    botId: "history",
    displayName: "历史随身听",
    defaultTopic: "安史之乱",
    defaultLevel: null,
    dueCardLimit: 1,
    hideTranscriptByDefault: false,
    getVoiceConfig: () => ({ voiceType, speedRatio: 1.0 }),
    buildOutlinePrompt: buildHistoryOutlinePrompt,
    outlineSchema: historyOutlineSchema,
    buildEpisodePrompt: buildHistoryEpisodePrompt,
    episodeSchema: historyEpisodeSchema,
    buildReviewPrompt: buildHistoryReviewPrompt,
    getReviewSchema: () => historyReviewSchema,
    buildAskPrompt: buildHistoryAskPrompt,
  };
}
