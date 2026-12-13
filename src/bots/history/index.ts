import type { LearningCardAction } from "../../capabilities/learning/cards.js";
import { createLearningPlugin } from "../../capabilities/learning/engine.js";
import type { FeishuBotPlugin } from "../../platform/plugin.js";
import type { HistoryLibrary } from "./library.js";
import { createHistoryStrategy } from "./strategy.js";

export { createHistoryStrategy } from "./strategy.js";

interface HistoryBotOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly voiceType: string;
  readonly cronPush: string;
  readonly library: HistoryLibrary;
}

export function createHistoryBotPlugin({ voiceType, library, ...options }: HistoryBotOptions): FeishuBotPlugin<LearningCardAction> {
  return createLearningPlugin(createHistoryStrategy(voiceType, library), options);
}
