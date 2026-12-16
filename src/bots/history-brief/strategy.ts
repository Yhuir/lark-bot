import type { LearningStrategy } from "../../capabilities/learning/strategy.js";
import { buildHistoryBriefAskPrompt, buildHistoryBriefEpisodePrompt, buildHistoryBriefOutlinePrompt, buildHistoryBriefReviewPrompt } from "./prompts.js";
import { historyBriefEpisodeSchema, historyBriefOutlineSchema, historyBriefReviewSchema } from "./schemas.js";

export function createHistoryBriefStrategy(voiceType: string): LearningStrategy {
  return {
    contentMode: "generated",
    botId: "history-brief",
    displayName: "历史 3 分钟",
    defaultTopic: "安史之乱",
    defaultLevel: null,
    dueCardLimit: 1,
    hideTranscriptByDefault: false,
    getVoiceConfig: () => ({ voiceType, speedRatio: 1.0 }),
    buildOutlinePrompt: buildHistoryBriefOutlinePrompt,
    outlineSchema: historyBriefOutlineSchema,
    buildEpisodePrompt: buildHistoryBriefEpisodePrompt,
    episodeSchema: historyBriefEpisodeSchema,
    buildReviewPrompt: buildHistoryBriefReviewPrompt,
    getReviewSchema: () => historyBriefReviewSchema,
    buildAskPrompt: buildHistoryBriefAskPrompt,
  };
}
