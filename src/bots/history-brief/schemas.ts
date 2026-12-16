import { z } from "zod";

const nonBlank = z.string().trim().min(1);
const rating = z.literal([1, 2, 3, 4]);

export const historyBriefOutlineSchema = z.object({
  items: z.array(z.object({
    orderIndex: z.number().int().positive(),
    title: nonBlank,
    focusSummary: nonBlank,
  })).min(10).max(20).refine(
    (items) => items.every(({ orderIndex }, index) => orderIndex === index + 1),
    "orderIndex 必须从 1 开始连续递增",
  ),
});

export const historyBriefEpisodeSchema = z.object({
  title: nonBlank,
  scriptText: nonBlank.min(700).max(1400),
  displayTranscript: nonBlank,
  summary: nonBlank,
  questions: z.tuple([nonBlank, nonBlank, nonBlank]),
  newKnowledgeItems: z.array(z.object({
    key: nonBlank,
    prompt: nonBlank,
    reference: nonBlank,
  })).min(1).max(2),
});

export const historyBriefReviewSchema = z.object({
  rating,
  overallScore: z.number().min(1).max(4),
  highlights: z.array(nonBlank),
  gapsAndCorrections: z.array(nonBlank),
  needsRemediation: z.boolean(),
  remediationNote: nonBlank.max(100).nullable(),
  reviewedCardRatings: z.array(z.object({
    cardId: z.number().int().positive(),
    rating,
  })),
}).refine(({ needsRemediation, remediationNote }) => needsRemediation === (remediationNote !== null), {
  path: ["remediationNote"],
  message: "需要补讲时填写补讲说明，无需补讲时返回 null",
});
