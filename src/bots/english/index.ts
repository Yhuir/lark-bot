import type { LearningCardAction } from "../../capabilities/learning/cards.js";
import { createLearningPlugin } from "../../capabilities/learning/engine.js";
import type { FeishuBotPlugin } from "../../platform/plugin.js";
import { createEnglishStrategy } from "./strategy.js";

export { createEnglishStrategy } from "./strategy.js";

interface EnglishBotOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly voiceType: string;
  readonly cronPush: string;
}

export function createEnglishBotPlugin({ voiceType, ...options }: EnglishBotOptions): FeishuBotPlugin<LearningCardAction> {
  return createLearningPlugin(createEnglishStrategy(voiceType), options);
}
