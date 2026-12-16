import type { LearningCardAction } from "../../capabilities/learning/cards.js";
import { createLearningPlugin } from "../../capabilities/learning/engine.js";
import type { FeishuBotPlugin } from "../../platform/plugin.js";
import { createHistoryBriefStrategy } from "./strategy.js";

export { createHistoryBriefStrategy } from "./strategy.js";

interface HistoryBriefBotOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly voiceType: string;
  readonly cronPush: string;
}

export function createHistoryBriefBotPlugin({ voiceType, ...options }: HistoryBriefBotOptions): FeishuBotPlugin<LearningCardAction> {
  return createLearningPlugin(createHistoryBriefStrategy(voiceType), options);
}
