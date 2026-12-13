import { z } from "zod";

const nonBlank = z.string().trim().min(1);
const rating = z.literal([1, 2, 3, 4]);

export const historyReviewSchema = z.object({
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
