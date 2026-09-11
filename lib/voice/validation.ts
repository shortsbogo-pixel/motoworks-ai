import {
  VoiceWorkOrderDraftSchema,
  type VoiceWorkOrderDraft,
} from './schema';

export type VoiceDraftValidationResult =
  | { success: true; data: VoiceWorkOrderDraft }
  | { success: false; errors: string[] };

function normalizePath(path: PropertyKey[]): string {
  return path.map(String).join('.');
}

export function validateVoiceWorkOrderDraft(
  value: unknown,
): VoiceDraftValidationResult {
  const parsed = VoiceWorkOrderDraftSchema.safeParse(value);
  if (!parsed.success) {
    return {
      success: false,
      errors: parsed.error.issues.map(
        (issue) => `${normalizePath(issue.path)}: ${issue.message}`,
      ),
    };
  }

  const draft = parsed.data;
  const uncertainPaths = new Set(
    draft.uncertainFields.map((field) => field.path),
  );
  const errors: string[] = [];

  if (
    draft.workItems.length === 0 &&
    draft.parts.length === 0 &&
    !uncertainPaths.has('workItems')
  ) {
    errors.push(
      'workItems: 작업 또는 부품이 비어 있으면 uncertainFields에 workItems 사유가 필요합니다.',
    );
  }

  draft.workItems.forEach((item, index) => {
    if (item.confidence < 0.8 && !uncertainPaths.has(`workItems.${index}`)) {
      errors.push(
        `workItems.${index}: confidence 0.8 미만 항목은 uncertainFields에 표시해야 합니다.`,
      );
    }
  });

  draft.parts.forEach((part, index) => {
    if (part.confidence < 0.8 && !uncertainPaths.has(`parts.${index}`)) {
      errors.push(
        `parts.${index}: confidence 0.8 미만 항목은 uncertainFields에 표시해야 합니다.`,
      );
    }
  });

  return errors.length > 0
    ? { success: false, errors }
    : { success: true, data: draft };
}
