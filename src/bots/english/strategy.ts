import type { LearningStrategy } from "../../capabilities/learning/strategy.js";
import { evaluateEnglishLevelProgress, resolveEffectiveLevelSpec, type EnglishLevel } from "./levels.js";
import { buildEnglishAskPrompt, buildEnglishEpisodePrompt, buildEnglishOutlinePrompt, buildEnglishReviewPrompt } from "./prompts.js";
import { englishEpisodeSchema, englishOutlineSchema, getEnglishReviewSchema } from "./schemas.js";

export function createEnglishStrategy(voiceType: string): LearningStrategy {
  return {
    contentMode: "generated",
    botId: "english",
    displayName: "英语陪练",
    defaultTopic: "日常生活恢复",
    defaultLevel: "L1",
    dueCardLimit: 2,
    hideTranscriptByDefault: true,
    getVoiceConfig: (track) => ({
      voiceType,
      speedRatio: resolveEffectiveLevelSpec(track.level as EnglishLevel, track.easeMode === 1).speedRatio,
    }),
    buildOutlinePrompt: buildEnglishOutlinePrompt,
    outlineSchema: englishOutlineSchema,
    buildEpisodePrompt: buildEnglishEpisodePrompt,
    episodeSchema: englishEpisodeSchema,
    buildReviewPrompt: buildEnglishReviewPrompt,
    getReviewSchema: getEnglishReviewSchema,
    buildAskPrompt: buildEnglishAskPrompt,
    evaluateLevelProgress: evaluateEnglishLevelProgress,
  };
}
