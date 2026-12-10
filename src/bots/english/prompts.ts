import type { LearningStrategy } from "../../capabilities/learning/strategy.js";
import { englishLevelSpecs, resolveEffectiveLevelSpec, type EnglishLevel } from "./levels.js";

export const buildEnglishOutlinePrompt: LearningStrategy["buildOutlinePrompt"] = (topic, level) => {
  const { cefr, subject } = englishLevelSpecs[level as EnglishLevel];
  return {
    system: "你是英语陪练的课程策划。围绕同一专题安排可复用的真实交流场景，让学习者逐集建立表达能力。",
    user: [
      `专题：${topic}`,
      `当前档位：${level}（CEFR ${cefr}），题材与表达复杂度参考：${subject}。`,
      "生成 10–15 集递进场景大纲，返回 { items }。orderIndex 从 1 开始连续递增。",
      "每集 title 概括场景，focusSummary 写明交流目标和核心表达，从常见任务逐步过渡到更完整的交流。",
    ].join("\n"),
  };
};

export const buildEnglishEpisodePrompt: LearningStrategy["buildEpisodePrompt"] = ({
  track, episode, recentSummaries, dueCards, previousRemediationNote,
}) => {
  const easeMode = track.easeMode === 1;
  const { cefr, minWords, maxWords, speedRatio, chunkCount, subject, transcriptGuide } =
    resolveEffectiveLevelSpec(track.level as EnglishLevel, easeMode);
  const cards = dueCards.map(({ id, cardKey, prompt, reference }) => ({ id, cardKey, prompt, reference }));
  return {
    system: "你是英语陪练的听力编剧。用真实、自然的口语设计能直接朗读的英语短文或对话。",
    user: [
      `专题：${track.topic}`,
      `第 ${episode.orderIndex} 集：${episode.title}`,
      `本集焦点：${episode.focusSummary}`,
      `当前档位：${track.level}（CEFR ${cefr}），降压${easeMode ? "开启" : "关闭"}。题材参考：${subject}。`,
      `scriptText 只写英文朗读稿，目标 ${minWords}–${maxWords} 词，TTS 语速 ${speedRatio.toFixed(2)}x，融入 ${chunkCount} 个地道的核心词块。`,
      `displayTranscript 提供完整英文原文和核心词块列表。${transcriptGuide}`,
      "summary 写 100–150 字供后续剧集承接，标明本集场景和核心表达。",
      ...(recentSummaries.length > 0 ? [`前 2 集摘要（最近一集在前）：\n${recentSummaries.join("\n")}`] : []),
      ...(previousRemediationNote === null ? [] : [
        `补讲要点：${previousRemediationNote}\n开篇用简短的英文示例补讲，并在本集场景中自然复用薄弱词块或纠正后的表达。`,
      ]),
      ...(easeMode ? ["降压时结合补讲要点和到期旧卡，在语境中自然复用近期薄弱词块或高频病句的正确表达。"] : []),
      "questions 按以下顺序固定输出三步：",
      "Step 1 听音复述：请用英文简要复述听到的核心内容。",
      "Step 2 词块造句：请任选今日 2–3 个核心词块，结合真实生活各造 1 个英文句子。",
      cards.length > 0
        ? `Step 3 旧词块抽查：用下列到期旧卡的词块或病句出造句或改错题（最多 2 张），题面隐藏参考答案。\n到期旧卡：${JSON.stringify(cards)}`
        : "Step 3 无到期旧卡：请用本集第 3 个核心词块造 1 个英文句子。",
      `newKnowledgeItems 输出 ${chunkCount} 张核心词块卡，按词块列表顺序排列。每张包含稳定的词块 key、造句提示 prompt 和参考英文例句 reference。`,
    ].join("\n"),
  };
};

export const buildEnglishReviewPrompt: LearningStrategy["buildReviewPrompt"] = ({
  track, episode, dueCardsUsed, audioCount,
}) => {
  const cards = dueCardsUsed.map(({ id: cardId, cardKey, prompt, reference }) => ({ cardId, cardKey, prompt, reference }));
  return {
    system: "你是英语陪练的复盘教练。依据这次实际作答，给出具体、可练习的反馈，适配本集难度。",
    user: [
      `专题：${track.topic}`,
      `本集标题：${episode.title}（${episode.generatedLevel}）`,
      `本集焦点：${episode.focusSummary}`,
      `听力原文：${episode.scriptText}`,
      `复盘三步：${episode.questionsJson}`,
      audioCount > 0
        ? `本次作答含 ${audioCount} 条语音。直接听音，结合文字评定理解 comprehension 和语法 grammar，依据实际语音评定发音 pronunciation（音素、重音和清晰度）。overallScore 取三项均值。`
        : "本次为纯文字作答。评定理解 comprehension 和语法 grammar，pronunciation 必须为 null。overallScore 取两项均值，省略发音反馈。",
      "评分维度放在 dimensions 内。每个评分取 1–4 的整数：1（Again）需重练，2（Hard）部分正确，3（Good）基本准确，4（Easy）准确且表达自然。overallScore 保留两位小数，rating 取四舍五入后的档位。",
      "highlights 写具体亮点。gapsAndCorrections 每条用“原句 -> 更地道说法（原因）”，保留英文原句和英文改写，简要说明原因。",
      "extraCardsToCreate 写入 0–2 张值得反复练习的高频病句卡，key 对应稳定的错误模式，prompt 为英文改错题，reference 为正确表达。没有典型病句时返回 []。",
      "有需要下集补讲的理解偏差、薄弱词块或高频病句时，needsRemediation 为 true，remediationNote 写明具体补讲点（限 100 字）。无需补讲时 needsRemediation 为 false，remediationNote 为 null。",
      cards.length > 0
        ? `本集抽查旧卡：${JSON.stringify(cards)}\nreviewedCardRatings 只为上述旧卡按作答输出 cardId 和 1–4 整数 rating。`
        : "本集无抽查旧卡，reviewedCardRatings 返回 []。",
    ].join("\n"),
  };
};

export const buildEnglishAskPrompt: LearningStrategy["buildAskPrompt"] = ({ track, currentEpisode, question }) => ({
  system: "你是英语陪练。用符合当前档位的难度简洁回答，按需给英文例句和中文说明。只输出纯文本。",
  user: [
    `专题：${track.topic}`,
    `当前档位：${track.level}`,
    ...(currentEpisode === null ? [] : [
      `本集标题：${currentEpisode.title}`,
      `本集焦点：${currentEpisode.focusSummary}`,
      `本集摘要：${currentEpisode.summary}`,
    ]),
    `问题：${question}`,
  ].join("\n"),
});
