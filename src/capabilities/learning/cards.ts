import { z } from "zod";
import type { LevelUpTarget } from "./commands.js";
import type { LearningEpisode, LearningTrack } from "./schema.js";
import type { GeneratedEpisodePayload, LibraryTopicListItem, LibraryTopicOverview, ReviewGradeResult } from "./strategy.js";

export const LearningCardActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set_push_time"), minute: z.number().int().min(-1).max(1439) }),
  z.object({ action: z.literal("set_level"), level: z.enum(["L1", "L2", "L3", "L4"]) }),
  z.object({ action: z.literal("submit_review"), episodeId: z.number().int().positive() }),
  z.object({ action: z.literal("skip_episode"), episodeId: z.number().int().positive() }),
  z.object({ action: z.literal("catalog_topics"), page: z.number().int().min(1) }),
  z.object({ action: z.literal("catalog_episodes"), topicId: z.string().trim().min(1), page: z.number().int().min(1) }),
  z.object({ action: z.literal("select_topic"), topicId: z.string().trim().min(1) }),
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
  transcript: string;
  questions: GeneratedEpisodePayload["questions"];
  hideTranscriptByDefault: boolean;
}) {
  const { episode, fileKey, transcript, questions, hideTranscriptByDefault } = input;
  const transcriptBlock = paragraph(transcript);
  return card(`第 ${episode.orderIndex} 集 · ${episode.title}`, [
    { tag: "audio", audio_id: `ep_audio_${episode.id}`, file_key: fileKey, show_time: true },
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

export const libraryTopicHint = "发送 /catalog 或 /topic，也可点「切换专题」或「课程目录」打开目录，或发送 /topic <卷名> 选卷。";

export function buildCompleteCard(track: Pick<LearningTrack, "topic">, completed: number, cards: number, isLibrary: boolean) {
  return card("🎉 专题完结", [
    paragraph(`《${track.topic}》已完结，完成复盘 ${completed} 集，收录 ${cards} 张记忆卡片。`),
    paragraph(isLibrary ? libraryTopicHint : "发送 /topic <新主题> 开启下一段学习。"),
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

export function buildHelpCard(isEnglish: boolean, isLibrary: boolean) {
  return card("学习命令说明", [
    paragraph([
      isLibrary ? "/start  开启目录首卷或绑定当前会话" : "/start  开启默认专题或绑定当前会话",
      isLibrary ? libraryTopicHint : "/topic <主题>  开启指定专题",
      "/now  收听下一集",
      "/skip  跳过本集并继续",
      "/submit  提交批改或重发最近反馈",
      "/ask <问题>  自由追问",
      "/stats  查看学习进度",
      "/time  查看推送时间，发送 /time HH:MM 修改或 /time off 暂停",
      ...(isEnglish ? ["/level <L1|L2|L3|L4>  调整英语档位"] : []),
      "/settings  打开学习设置",
      "/help  查看命令说明",
    ].join("\n")),
    paragraph("待复盘时可分条发送语音或文字作答，再点「提交批改」。没有待复盘剧集时可直接发文字追问。"),
  ]);
}

function clockLabel(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map((part) => String(part).padStart(2, "0")).join(":");
}

export function pushTimeLabel(minute: number | null, defaultMinute: number) {
  if (minute === -1) return "已暂停";
  return clockLabel(minute ?? defaultMinute) + (minute === null ? "（默认）" : "");
}

function buttonRow(buttons: ReturnType<typeof button>[]) {
  return {
    tag: "column_set", flex_mode: "flow",
    columns: buttons.map((item) => ({ tag: "column", width: "auto", elements: [item] })),
  };
}

export const TOPICS_PER_PAGE = 6;
const EPISODES_PER_PAGE = 10;
const CHARS_PER_MINUTE = 230;
const episodeStatusIcon: Record<LearningEpisode["status"], string> = {
  completed: "✅", pushed: "🎧", collecting: "🎧", ready: "🎧", skipped: "⏭", planned: "⬜",
};

function paginate<T>(items: readonly T[], requestedPage: number, pageSize: number) {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(totalPages, Math.max(1, requestedPage));
  const start = (page - 1) * pageSize;
  return { page, totalPages, start, items: items.slice(start, start + pageSize) };
}

function pageButtons(page: number, totalPages: number, action: (page: number) => LearningCardAction) {
  const buttons = [];
  if (page > 1) buttons.push(button("上一页", action(page - 1), "default"));
  if (page < totalPages) buttons.push(button("下一页", action(page + 1), "default"));
  return buttons;
}

export function buildCatalogTopicsCard(
  topics: readonly LibraryTopicListItem[], requestedPage: number, activeTitle?: string,
) {
  const { page, totalPages, start, items } = paginate(topics, requestedPage, TOPICS_PER_PAGE);
  const title = totalPages > 1 ? `📚 课程目录 · 第 ${page}/${totalPages} 页` : "📚 课程目录";
  const elements = items.flatMap(({ id, title, episodeCount }, index) => {
    const active = title === activeTitle;
    return [
      paragraph(`${start + index + 1}. 《${title}》（${episodeCount} 集）${active ? " · 当前学习中" : ""}`),
      buttonRow([
        button("看目录", { action: "catalog_episodes", topicId: id, page: 1 }, "default"),
        ...(active ? [] : [button("学习本卷", { action: "select_topic", topicId: id }, "default")]),
      ]),
    ];
  });
  const navigation = pageButtons(page, totalPages, (page) => ({ action: "catalog_topics", page }));
  return card(title, [...elements, ...(navigation.length ? [buttonRow(navigation)] : [])]);
}

export function buildCatalogEpisodesCard(
  topic: LibraryTopicOverview,
  requestedPage: number,
  topicsPage: number,
  progress?: ReadonlyArray<Pick<LearningEpisode, "orderIndex" | "status">>,
) {
  const { id, title, episodes } = topic;
  const { page, totalPages, items } = paginate(episodes, requestedPage, EPISODES_PER_PAGE);
  const statuses = new Map(progress?.map(({ orderIndex, status }) => [orderIndex, status]));
  const lines = items.map(({ orderIndex, title, charCount }) => {
    const status = statuses.get(orderIndex);
    const marker = status ? `${episodeStatusIcon[status]} ` : "";
    return `${marker}第 ${orderIndex} 集 · ${title}（约 ${(charCount / CHARS_PER_MINUTE).toFixed(1)} 分钟）`;
  });
  return card(`📖 ${title}（共 ${episodes.length} 集 · 第 ${page}/${totalPages} 页）`, [
    paragraph(lines.join("\n")),
    ...(progress ? [paragraph("✅ 已完成　🎧 待收听或复盘　⏭ 已跳过　⬜ 未开始")] : []),
    buttonRow([
      ...pageButtons(page, totalPages, (page) => ({ action: "catalog_episodes", topicId: id, page })),
      button("返回书目", { action: "catalog_topics", page: topicsPage }, "default"),
      ...(progress ? [] : [button("学习本卷", { action: "select_topic", topicId: id }, "primary")]),
    ]),
  ]);
}

export function buildSettingsCard(input: { dailyPushMinute: number | null; defaultMinute: number; level: string | null }) {
  const { dailyPushMinute, defaultMinute, level } = input;
  const times = [420, 450, 480, 510, 1260, -1].map((minute) => button(
    minute === -1 ? "暂停自动推送" : clockLabel(minute), { action: "set_push_time", minute },
    minute === (dailyPushMinute ?? defaultMinute) ? "primary" : "default",
  ));
  return card("学习设置", [
    paragraph(`每日推送（上海时间） ${pushTimeLabel(dailyPushMinute, defaultMinute)}`),
    buttonRow(times.slice(0, 3)), buttonRow(times.slice(3)),
    { tag: "markdown", text_size: "notation", content: "其他任意时间可发送 `/time HH:MM`" },
    ...(level === null ? [] : [
      paragraph(`当前英语档位 ${level}`),
      buttonRow((["L1", "L2", "L3", "L4"] as const).map((option) =>
        button(option, { action: "set_level", level: option }, option === level ? "primary" : "default"))),
    ]),
  ]);
}
