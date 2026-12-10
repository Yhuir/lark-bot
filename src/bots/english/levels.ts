import type { LearningStrategy } from "../../capabilities/learning/strategy.js";

export type EnglishLevel = "L1" | "L2" | "L3" | "L4";

interface EnglishLevelSpec {
  readonly cefr: string;
  readonly minWords: number;
  readonly maxWords: number;
  readonly speedRatio: number;
  readonly chunkCount: number;
  readonly nextLevel: EnglishLevel | undefined;
  readonly subject: string;
  readonly transcriptGuide: string;
}

export const englishLevelSpecs: Readonly<Record<EnglishLevel, EnglishLevelSpec>> = {
  L1: {
    cefr: "A1–A2", minWords: 120, maxWords: 160, speedRatio: 0.85, chunkCount: 3, nextLevel: "L2",
    subject: "高频日常生活短情景",
    transcriptGuide: "附完整中文翻译，并为每个核心词块标注音标和英文例句。",
  },
  L2: {
    cefr: "A2–B1", minWords: 180, maxWords: 240, speedRatio: 0.95, chunkCount: 4, nextLevel: "L3",
    subject: "生活与出行短对话",
    transcriptGuide: "附中文要点和核心词块的常用搭配。",
  },
  L3: {
    cefr: "B1–B2", minWords: 250, maxWords: 320, speedRatio: 1, chunkCount: 4, nextLevel: "L4",
    subject: "职场沟通、效率与观点讨论",
    transcriptGuide: "附中文要点，为核心词块提供英英释义和地道替换。",
  },
  L4: {
    cefr: "B2–C1", minWords: 350, maxWords: 420, speedRatio: 1, chunkCount: 5, nextLevel: undefined,
    subject: "深度观点、地道习语与抽象表达",
    transcriptGuide: "附中文要点和核心词块，说明习语及抽象表达的语气和修辞效果。",
  },
};

export function resolveEffectiveLevelSpec(level: EnglishLevel, easeMode: boolean): EnglishLevelSpec {
  const base = englishLevelSpecs[level];
  if (!easeMode) return base;
  return {
    ...base,
    minWords: Math.round(base.minWords * 0.8),
    maxWords: Math.round(base.maxWords * 0.8),
    speedRatio: Number(Math.max(0.8, base.speedRatio - 0.1).toFixed(2)),
  };
}

export const evaluateEnglishLevelProgress: NonNullable<LearningStrategy["evaluateLevelProgress"]> = ({
  currentLevel, currentEaseMode, recentScores, lapseRate14d,
}) => {
  let enableEaseMode = currentEaseMode;
  if (currentEaseMode) {
    const [latest] = recentScores;
    if (latest !== undefined && latest >= 3) enableEaseMode = false;
  } else if (recentScores.length >= 3 && recentScores.slice(0, 3).every((score) => score <= 2)) {
    enableEaseMode = true;
  }

  const { nextLevel } = englishLevelSpecs[currentLevel as EnglishLevel];
  if (nextLevel && recentScores.length >= 7 && lapseRate14d !== null && lapseRate14d < 0.15) {
    // 引擎将综合分保留两位小数，以百分位整数求和可精确比较 3.3 的门槛。
    const scoreSum = recentScores.slice(0, 7).reduce((sum, score) => sum + Math.round(score * 100), 0);
    if (scoreSum >= 7 * 330) return { enableEaseMode, suggestLevelUp: true, targetLevel: nextLevel };
  }
  return { enableEaseMode, suggestLevelUp: false };
};
