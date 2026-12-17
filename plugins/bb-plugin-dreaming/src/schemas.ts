import { z } from "zod";

const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const dreamThemeSchema = z
  .object({
    themeId: z.string().regex(THEME_ID_RE),
    title: z.string().min(1).max(120),
    meaningSummary: z.string().min(1).max(2000),
    sourceThreadIds: z.array(z.string()).max(20),
    sourceDocPaths: z.array(z.string()).max(20),
  })
  .strict();

export type DreamTheme = z.infer<typeof dreamThemeSchema>;

export const evidenceRefSchema = z
  .object({
    type: z.enum(["thread", "memory", "file", "signal"]),
    ref: z.string().min(1),
    quote: z.string().max(500).optional(),
  })
  .strict();

export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
