import type { LearningStrategy } from "../../capabilities/learning/strategy.js";
import { scriptParagraphCount } from "./schemas.js";

export function buildHistoryBriefOutlinePrompt(topic: string): ReturnType<LearningStrategy["buildOutlinePrompt"]> {
  return {
    system: "你是历史 3 分钟的策划。用事件串起因果，讲透人物动机，省去无关年份和官职名录。",
    user: [
      `专题：${topic}`,
      "生成 10–20 集连续的因果大纲，返回 { items }。orderIndex 从 1 开始连续递增。",
      "每集聚焦 1 个核心事件，title 概括该事件，focusSummary 写明核心事件及其前置因果锚点。",
    ].join("\n"),
  };
}

const cardFormat = '每张卡的格式为 {"key":"本集知识点的稳定标识","prompt":"因果问题","reference":"因果参考答案"}，三个字段都要填入实际内容。';

export const buildHistoryBriefEpisodePrompt: LearningStrategy["buildEpisodePrompt"] = ({
  track, episode, isLastEpisodeInTrack, previousOutlineFocus, recentSummaries, dueCards, previousRemediationNote,
}) => {
  let connection: string;
  if (dueCards.length > 0) {
    const cards = dueCards.map(({ id, cardKey, prompt, reference }) => ({ id, cardKey, prompt, reference }));
    connection = `Q3 连接：从到期旧卡提取历史事件，提问本集事件与该旧事件的因果联系。\n到期旧卡：${JSON.stringify(cards)}`;
  } else if (previousOutlineFocus !== null) {
    connection = `Q3 连接：提问本集事件与上一集核心事件的因果联系。\n上一集核心事件：${previousOutlineFocus}`;
  } else {
    connection = "Q3 连接：首集没有旧事件可回顾，请针对本集关键决策做反事实追问，问如果当时作出另一选择，结果可能怎样变化。";
  }

  const opening = previousRemediationNote
    ? `开篇用 2–3 句话针对性补讲以下遗漏点，再进入本集正题：${previousRemediationNote}`
    : "开篇直接进入本集正题。";
  const ending = isLastEpisodeInTrack
    ? "这是最后一集。结尾回顾专题的主要因果链，做完整的专题收束总结，禁止预告下一集。"
    : "结尾以「明天我们讲……」承接下集，留下与本集因果相连的悬念。";

  return {
    system: "你是历史 3 分钟的说书人。用口语讲清人物动机与事件因果，省去无关年份和官职名录。",
    correctionHint: [
      `返回一个 scriptText 数组，包含完整的 ${scriptParagraphCount} 段朗读稿。若太短，逐段补充具体决策的来龙去脉和后果，每段写足 100 字，避免重复凑字。`,
      `保留已正确的字段，返回完整 JSON。检查 newKnowledgeItems，${cardFormat}`,
    ].join("\n"),
    user: [
      `专题：${track.topic}`,
      `第 ${episode.orderIndex} 集：${episode.title}`,
      `本集焦点：${episode.focusSummary}`,
      ...(recentSummaries.length > 0 ? [`前 2 集摘要（最近一集在前）：\n${recentSummaries.join("\n")}`] : []),
      "scriptText 是用于朗读的说书稿，严格聚焦 1 个核心事件，交代历史场景、关键人物动机、关键决策和因果转折。目标 800–1200 字，Schema 接受 700–1400 字符。",
      `scriptText 请用一个含 ${scriptParagraphCount} 个字符串的 JSON 数组，每项一个自然段，约 100–120 字。只计正文，不加小标题或编号。`,
      "前两段讲现场和前因，中间依次展开各方诉求、可选方案、决策过程和转折，最后两段讲直接后果和后续影响。以史实为据，不虚构对话。",
      opening,
      ending,
      "displayTranscript 提供卡片可直接展示的精读原文或要点，summary 写 100–150 字供后续剧集承接。",
      "questions 按以下顺序固定输出三问：",
      "Q1 复述：用一句话说出今天故事的主线与核心因果。",
      "Q2 追问：针对本集关键决策提出一个细节问题。",
      connection,
      `newKnowledgeItems 输出 1–2 张本集核心因果记忆卡，使用 JSON 对象数组。${cardFormat}`,
    ].join("\n"),
  };
};

export const buildHistoryBriefReviewPrompt: LearningStrategy["buildReviewPrompt"] = ({
  track, episode, dueCardsUsed, audioCount,
}) => {
  const cards = dueCardsUsed.map(({ id: cardId, cardKey, prompt, reference }) => ({ cardId, cardKey, prompt, reference }));
  return {
    system: "你是历史 3 分钟的复盘教练。按用户对历史主线、关键决策和因果关系的掌握程度评分，指出具体亮点和遗漏。",
    user: [
      `专题：${track.topic}`,
      `本集标题：${episode.title}`,
      `本集焦点：${episode.focusSummary}`,
      `本集摘要：${episode.summary}`,
      `复盘三问：${episode.questionsJson}`,
      audioCount > 0
        ? `本次作答含 ${audioCount} 条语音。结合听到的内容和文字作答判断因果把握。`
        : "本次为纯文字作答，根据文字内容判断因果把握。",
      "overallScore 给 1–4 分，rating 取四舍五入后的档位。1（Again）主线或关键因果有误，2（Hard）部分正确但有重要缺漏，3（Good）基本讲清因果，4（Easy）准确完整且能解释决策与联系。",
      "highlights 写已抓住的亮点，gapsAndCorrections 写遗漏或偏差及相应纠正。",
      "有关键遗漏或偏差需要下集开篇补讲时，needsRemediation 为 true，remediationNote 写明具体补讲点，限 100 字。无需补讲时 needsRemediation 为 false，remediationNote 为 null。",
      cards.length > 0
        ? `本集抽查旧卡：${JSON.stringify(cards)}\nreviewedCardRatings 仅为上述抽查旧卡按同样的 1–4 档评分，每张卡输出 cardId 和 rating。`
        : "本集无抽查旧卡，reviewedCardRatings 返回 []。",
    ].join("\n"),
  };
};

export const buildHistoryBriefAskPrompt: LearningStrategy["buildAskPrompt"] = ({ track, currentEpisode, question }) => ({
  system: "你是历史 3 分钟的讲解员。用口语简洁直接地回答，讲清人物动机与事件因果。只输出纯文本，不要输出 JSON。",
  user: [
    `专题：${track.topic}`,
    ...(currentEpisode === null ? [] : [
      `本集标题：${currentEpisode.title}`,
      `本集焦点：${currentEpisode.focusSummary}`,
      `本集摘要：${currentEpisode.summary}`,
    ]),
    `问题：${question}`,
  ].join("\n"),
});
