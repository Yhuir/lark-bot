import type { LearningStrategy } from "../../capabilities/learning/strategy.js";

export const buildHistoryReviewPrompt: LearningStrategy["buildReviewPrompt"] = ({
  track, episode, dueCardsUsed, audioCount,
}) => {
  const cards = dueCardsUsed.map(({ id: cardId, cardKey, prompt, reference }) => ({ cardId, cardKey, prompt, reference }));
  return {
    system: "你是历史随身听的复盘教练。按用户对历史主线、关键决策和因果关系的掌握程度评分，指出具体亮点和遗漏。",
    user: [
      `专题：${track.topic}`,
      `本集标题：${episode.title}`,
      `本集焦点：${episode.focusSummary}`,
      `本集摘要：${episode.summary}`,
      `本集原稿：\n${episode.scriptText}`,
      `复盘三问：${episode.questionsJson}`,
      audioCount > 0
        ? `本次作答含 ${audioCount} 条语音。结合听到的内容和文字作答判断因果把握。`
        : "本次为纯文字作答，根据文字内容判断因果把握。",
      "overallScore 给 1–4 分，rating 取四舍五入后的档位。1（Again）主线或关键因果有误，2（Hard）部分正确但有重要缺漏，3（Good）基本讲清因果，4（Easy）准确完整且能解释决策与联系。",
      "highlights 写已抓住的亮点，gapsAndCorrections 写遗漏或偏差及相应纠正。",
      "有关键遗漏或偏差需要下集开篇补讲时，needsRemediation 为 true，remediationNote 写明具体补讲点，限 100 字。无需补讲时 needsRemediation 为 false，remediationNote 为 null。",
      cards.length > 0
        ? `本集第 3 问为独立的到期复习题，按旧卡参考答案评分。\n本集抽查旧卡：${JSON.stringify(cards)}\nreviewedCardRatings 仅为上述抽查旧卡按同样的 1–4 档评分，每张卡输出 cardId 和 rating。`
        : "本集无抽查旧卡，reviewedCardRatings 返回 []。",
    ].join("\n"),
  };
};

export const buildHistoryAskPrompt: LearningStrategy["buildAskPrompt"] = ({ track, currentEpisode, audioScript, question }) => ({
  system: "你是历史随身听的讲解员。用口语简洁直接地回答，讲清人物动机与事件因果。优先根据本集原稿所载的史实回答。若问题超出原稿范围，或没有本集原稿，明确说明原稿未涵盖，再依据可靠史实补充；不确定之处直接说明。只输出纯文本。",
  user: [
    `专题：${track.topic}`,
    ...(currentEpisode === null ? [] : [
      `本集标题：${currentEpisode.title}`,
      `本集焦点：${currentEpisode.focusSummary}`,
      `本集摘要：${currentEpisode.summary}`,
    ]),
    ...(audioScript === null ? [] : [`本集原稿：\n${audioScript}`]),
    `问题：${question}`,
  ].join("\n"),
});
