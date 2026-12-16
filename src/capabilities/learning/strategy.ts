import type { z } from 'zod';
import type { PromptSpec, VoiceConfig } from '../../platform/ai/types.js';
import type { LearningEpisode, LearningFsrsCard, LearningTrack } from './schema.js';

export interface GeneratedOutlineItem {
  readonly orderIndex: number;
  readonly title: string;
  readonly focusSummary: string;
}

export interface GeneratedEpisodePayload {
  readonly title: string;
  readonly scriptText: string;            // 用于 TTS 朗读的口语化稿件
  readonly displayTranscript: string;     // 用于展示/折叠区的精读原文（含翻译或核心词块）
  readonly summary: string;               // 100~150 字摘要，供后续剧集承接上下文
  readonly questions: readonly [string, string, string]; // 固定三问
  readonly newKnowledgeItems: readonly {  // 暂存于 ready，复盘完成后入 FSRS
    readonly key: string;
    readonly prompt: string;
    readonly reference: string;
  }[];
}

export interface ReviewGradeResult {
  readonly rating: 1 | 2 | 3 | 4;         // 映射 ts-fsrs Rating: Again/Hard/Good/Easy
  readonly overallScore: number;          // 1.0 ~ 4.0（用于统计与英语滑动窗口）
  readonly dimensions?: {                 // 英语必有维度，历史可省略
    readonly comprehension: 1 | 2 | 3 | 4;
    readonly grammar: 1 | 2 | 3 | 4;
    readonly pronunciation: 1 | 2 | 3 | 4 | null;
  };
  readonly highlights: readonly string[];
  readonly gapsAndCorrections: readonly string[]; // 英语格式："原句 -> 更地道说法（原因）"
  readonly needsRemediation: boolean;
  readonly remediationNote: string | null;
  readonly reviewedCardRatings: readonly {
    readonly cardId: number;
    readonly rating: 1 | 2 | 3 | 4;
  }[];
  readonly extraCardsToCreate?: readonly { // 英语高频病句自动写入 FSRS
    readonly key: string;
    readonly prompt: string;
    readonly reference: string;
  }[];
}

export interface LevelProgressDecision {
  readonly suggestLevelUp: boolean;
  readonly targetLevel?: string;
  readonly enableEaseMode: boolean;
}

interface GeneratedContent {
  readonly defaultTopic: string;

  buildOutlinePrompt(topic: string, level: string | null): PromptSpec;
  readonly outlineSchema: z.ZodType<{ readonly items: readonly GeneratedOutlineItem[] }>;

  buildEpisodePrompt(input: {
    track: LearningTrack;
    episode: LearningEpisode;
    isLastEpisodeInTrack: boolean;
    previousOutlineFocus: string | null;     // 上一大纲项核心事件，首集为 null
    recentSummaries: readonly string[];       // 前 2 集摘要
    dueCards: readonly LearningFsrsCard[];
    previousRemediationNote: string | null;
  }): PromptSpec;
  readonly episodeSchema: z.ZodType<GeneratedEpisodePayload>;
}

export interface LibraryEpisodeSnapshot extends GeneratedOutlineItem, GeneratedEpisodePayload {}

export interface LibraryTopicListItem {
  readonly id: string;
  readonly title: string;
  readonly episodeCount: number;
}

export interface LibraryTopicOverview {
  readonly id: string;
  readonly title: string;
  readonly episodes: ReadonlyArray<{ orderIndex: number; title: string; charCount: number }>;
}

interface LibraryContent {
  readonly topics: readonly LibraryTopicListItem[];
  readonly dueCardKeyPrefix?: string;
  getTopicOverview(topicId: string): LibraryTopicOverview | undefined;
  resolveTopic(query?: string): { title: string; episodes: readonly LibraryEpisodeSnapshot[] } | undefined;
  assembleEpisode(input: {
    snapshot: GeneratedEpisodePayload;
    dueCards: readonly LearningFsrsCard[];
    previousRemediationNote: string | null;
  }): { speechText: string; displayTranscript: string; questions: GeneratedEpisodePayload["questions"] };
}

interface LearningBehavior {
  readonly botId: string;
  readonly displayName: string;
  readonly defaultLevel: string | null;       // 历史为 null，英语为 "L1"
  readonly dueCardLimit: number;
  readonly hideTranscriptByDefault: boolean;  // 历史 false，英语 true（Card 2.0 collapsible_panel）

  getVoiceConfig(track: LearningTrack): VoiceConfig;

  buildReviewPrompt(input: {
    track: LearningTrack;
    episode: LearningEpisode;
    dueCardsUsed: readonly LearningFsrsCard[];
    audioCount: number;
  }): PromptSpec;
  getReviewSchema(hasAudio: boolean): z.ZodType<ReviewGradeResult>;

  buildAskPrompt(input: {
    track: LearningTrack;
    currentEpisode: LearningEpisode | null;
    audioScript: string | null;
    question: string;
  }): PromptSpec;

  /** 可选：仅需要自适应难度进阶的策略实现（如英语 L1~L4） */
  evaluateLevelProgress?(input: {
    currentLevel: string;
    currentEaseMode: boolean;                 // 必须传入当前降压态以实现迟滞退出
    recentScores: readonly number[];          // 最近最多 7 次有效复盘 overallScore（最新在前）
    lapseRate14d: number | null;              // 旧卡样本不足 3 条时为 null
  }): LevelProgressDecision;
}

export type GeneratedLearningStrategy = LearningBehavior & GeneratedContent & { readonly contentMode: "generated" };
export type LibraryLearningStrategy = LearningBehavior & LibraryContent & { readonly contentMode: "library" };
export type LearningStrategy<Mode extends "generated" | "library" = "generated"> =
  Mode extends "generated" ? GeneratedLearningStrategy : LibraryLearningStrategy;
