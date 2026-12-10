import { z } from "zod";
import type { LevelUpTarget } from "./commands.js";
import type { LearningEpisode, LearningTrack } from "./schema.js";
import type { GeneratedEpisodePayload, ReviewGradeResult } from "./strategy.js";

export const LearningCardActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit_review"), episodeId: z.number().int().positive() }),
  z.object({ action: z.literal("skip_episode"), episodeId: z.number().int().positive() }),
  z.object({
    action: z.literal("confirm_level_up"),
    trackId: z.number().int().positive(),
    targetLevel: z.enum(["L2", "L3", "L4"]),
  }),
]);

export type LearningCardAction = z.infer<typeof LearningCardActionSchema>;

function plainText(content: string) {
  return { tag: "plain_text", content };
}

function paragraph(content: string) {
  return { tag: "div", text: plainText(content) };
}

function card(title: string, elements: readonly Record<string, unknown>[]) {
  return {
    schema: "2.0",
    config: { update_multi: true, enable_forward: false },
    header: { title: plainText(title) },
    body: { elements },
  };
}

function button(label: string, value: LearningCardAction, type: "primary" | "default") {
  return { tag: "button", text: plainText(label), type, behaviors: [{ type: "callback", value }] };
}

function reviewButtons(episodeId: number) {
  return [
    button("提交批改", { action: "submit_review", episodeId }, "primary"),
    button("跳过本集", { action: "skip_episode", episodeId }, "default"),
  ];
}

export function buildEpisodeCard(input: {
  episode: Pick<LearningEpisode, "id" | "title" | "orderIndex" | "generatedLevel">;
  fileKey: string;
  durationMs: number;
  transcript: string;
  questions: GeneratedEpisodePayload["questions"];
  hideTranscriptByDefault: boolean;
}) {
  const { episode, fileKey, durationMs, transcript, questions, hideTranscriptByDefault } = input;
  const transcriptBlock = paragraph(transcript);
  return card(`第 ${episode.orderIndex} 集 · ${episode.title}`, [
    { tag: "audio", audio_id: `ep_audio_${episode.id}`, file_key: fileKey, duration: durationMs, show_time: true },
    ...(episode.generatedLevel ? [paragraph(`当前内容档位 ${episode.generatedLevel}`)] : []),
    paragraph(questions.map((question, index) => `${index + 1}. ${question}`).join("\n")),
    hideTranscriptByDefault ? {
      tag: "collapsible_panel",
      expanded: false,
      header: { title: plainText("展开原文与词块") },
      elements: [transcriptBlock],
    } : transcriptBlock,
    paragraph("可以分条发送语音或文字。答完后点「提交批改」。"),
    ...reviewButtons(episode.id),
  ]);
}

export function buildReminderCard(episode: Pick<LearningEpisode, "id" | "title" | "orderIndex">) {
  return card("复习提醒", [
    paragraph(`第 ${episode.orderIndex} 集《${episode.title}》待复盘。可以继续发送作答，或跳过本集进入下一集。`),
    ...reviewButtons(episode.id),
  ]);
}

export function buildFeedbackCard(
  episode: Pick<LearningEpisode, "title">,
  feedback: ReviewGradeResult,
  levelUp?: { trackId: number; targetLevel: LevelUpTarget },
) {
  const { dimensions, highlights, gapsAndCorrections, needsRemediation, remediationNote } = feedback;
  const scores = [`综合分 ${feedback.overallScore.toFixed(2)} / 4`];
  if (dimensions) {
    scores.push(`理解 ${dimensions.comprehension} / 4`, `语法 ${dimensions.grammar} / 4`);
    if (dimensions.pronunciation !== null) scores.push(`发音 ${dimensions.pronunciation} / 4`);
  }
  return card(`复盘反馈 · ${episode.title}`, [
    paragraph(scores.join(" · ")),
    ...(highlights.length ? [paragraph(`亮点\n${highlights.join("\n")}`)] : []),
    ...(gapsAndCorrections.length ? [paragraph(`改进建议\n${gapsAndCorrections.join("\n")}`)] : []),
    ...(needsRemediation && remediationNote ? [paragraph(`下集补讲\n${remediationNote}`)] : []),
    ...(levelUp ? [button(`确认升至 ${levelUp.targetLevel}`, { action: "confirm_level_up", ...levelUp }, "primary")] : []),
  ]);
}

export function buildCompleteCard(track: Pick<LearningTrack, "topic">, completed: number, cards: number) {
  return card("🎉 专题完结", [
    paragraph(`《${track.topic}》已完结，完成复盘 ${completed} 集，收录 ${cards} 张记忆卡片。`),
    paragraph("发送 /topic <新主题> 开启下一段学习。"),
  ]);
}

export function buildStatsCard(
  track: Pick<LearningTrack, "topic" | "level">,
  stats: { completed: number; total: number; due: number; average: number | null },
) {
  return card(`学习统计 · ${track.topic}`, [
    paragraph(`已复盘 ${stats.completed} / ${stats.total} 集`),
    ...(track.level ? [paragraph(`当前档位 ${track.level}`)] : []),
    paragraph(`到期记忆卡 ${stats.due} 张`),
    paragraph(stats.average === null ? "近 7 次平均分 · 暂无复盘记录" : `近 7 次平均分 ${stats.average.toFixed(2)} / 4`),
  ]);
}
