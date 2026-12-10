import { z } from "zod";

const nonBlank = z.string().trim().min(1);
const rating = z.literal([1, 2, 3, 4]);
const knowledgeCard = z.object({ key: nonBlank, prompt: nonBlank, reference: nonBlank });

export const englishOutlineSchema = z.object({
  items: z.array(z.object({
    orderIndex: z.number().int().positive(),
    title: nonBlank,
    focusSummary: nonBlank,
  })).min(10).max(15).refine(
    (items) => items.every(({ orderIndex }, index) => orderIndex === index + 1),
    "orderIndex 必须从 1 开始连续递增",
  ),
});

export const englishEpisodeSchema = z.object({
  title: nonBlank,
  scriptText: nonBlank,
  displayTranscript: nonBlank,
  summary: nonBlank,
  questions: z.tuple([nonBlank, nonBlank, nonBlank]),
  newKnowledgeItems: z.array(knowledgeCard).min(3).max(5),
});

export function getEnglishReviewSchema(hasAudio: boolean) {
  return z.object({
    rating,
    overallScore: z.number().min(1).max(4),
    dimensions: z.object({
      comprehension: rating,
      grammar: rating,
      pronunciation: hasAudio ? rating : z.null(),
    }),
    highlights: z.array(nonBlank),
    gapsAndCorrections: z.array(nonBlank),
    needsRemediation: z.boolean(),
    remediationNote: nonBlank.max(100).nullable(),
    reviewedCardRatings: z.array(z.object({
      cardId: z.number().int().positive(),
      rating,
    })),
    extraCardsToCreate: z.array(knowledgeCard).max(2),
  }).refine(({ needsRemediation, remediationNote }) => needsRemediation === (remediationNote !== null), {
    path: ["remediationNote"],
    message: "需要补讲时填写补讲说明，无需补讲时返回 null",
  });
}
