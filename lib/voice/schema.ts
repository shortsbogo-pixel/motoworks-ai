import * as z from 'zod';

export const VOICE_DRAFT_SCHEMA_VERSION = '1.0' as const;

const ConfidenceSchema = z.number().min(0).max(1);
const SpokenQuantitySchema = z.number().positive().max(999);

export const VoiceUncertainFieldSchema = z
  .object({
    path: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(300),
    heardAs: z.string().trim().max(300).nullable(),
    confidence: ConfidenceSchema.nullable(),
  })
  .strict();

export const VoiceWorkOrderDraftSchema = z
  .object({
    schemaVersion: z.literal(VOICE_DRAFT_SCHEMA_VERSION),
    complaint: z.string().trim().max(1000).nullable(),
    mileageKmSpoken: z.number().int().min(0).max(2_000_000).nullable(),
    workItems: z
      .array(
        z
          .object({
            nameSpoken: z.string().trim().min(1).max(200),
            quantity: SpokenQuantitySchema,
            confidence: ConfidenceSchema,
          })
          .strict(),
      )
      .max(30),
    parts: z
      .array(
        z
          .object({
            nameSpoken: z.string().trim().min(1).max(200),
            quantity: SpokenQuantitySchema,
            unit: z.string().trim().min(1).max(30).nullable(),
            confidence: ConfidenceSchema,
          })
          .strict(),
      )
      .max(50),
    inspectionNotes: z.array(z.string().trim().min(1).max(500)).max(30),
    recommendedActions: z.array(z.string().trim().min(1).max(500)).max(30),
    uncertainFields: z.array(VoiceUncertainFieldSchema).max(50),
  })
  .strict();

export type VoiceWorkOrderDraft = z.infer<typeof VoiceWorkOrderDraftSchema>;

export const VoiceWorkOrderDraftJsonSchema = z.toJSONSchema(
  VoiceWorkOrderDraftSchema,
  { target: 'draft-7' },
);
