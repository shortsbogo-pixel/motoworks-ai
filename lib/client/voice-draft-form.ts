import * as z from 'zod';
import {
  VoiceWorkOrderDraftSchema,
  type VoiceWorkOrderDraft,
} from '@/lib/voice/schema';

export interface AppliedVoiceDraftMeta {
  draftId: string;
  draftVersion: number;
  schemaVersion: string;
  shopId: string;
  vehicleId: string;
}

export interface VoiceDraftPreview {
  meta: AppliedVoiceDraftMeta;
  draft: VoiceWorkOrderDraft;
}

export function voiceDraftOrderReference(meta: AppliedVoiceDraftMeta | null):
  | Record<string, never>
  | { voiceDraftId: string; voiceDraftVersion: number } {
  return meta
    ? { voiceDraftId: meta.draftId, voiceDraftVersion: meta.draftVersion }
    : {};
}

export interface VoiceFormItem {
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

const VoiceDraftResponseSchema = z.object({
  draftId: z.string().min(1),
  draftVersion: z.number().int().positive(),
  schemaVersion: z.string().min(1),
  status: z.literal('review'),
  shopId: z.string().min(1),
  vehicleId: z.string().min(1),
  draft: VoiceWorkOrderDraftSchema,
});

export function normalizeVoiceDraftResponse(value: unknown): VoiceDraftPreview {
  const response = VoiceDraftResponseSchema.parse(value);
  return {
    meta: {
      draftId: response.draftId,
      draftVersion: response.draftVersion,
      schemaVersion: response.schemaVersion,
      shopId: response.shopId,
      vehicleId: response.vehicleId,
    },
    draft: response.draft,
  };
}

export function voiceDraftToForm(
  preview: VoiceDraftPreview,
  createId: () => string = () => crypto.randomUUID(),
): { items: VoiceFormItem[]; notes: string } {
  const items = [...preview.draft.workItems, ...preview.draft.parts].map(
    (item) => ({
      id: createId(),
      name: item.nameSpoken,
      quantity: item.quantity,
      unitPrice: 0,
      amount: 0,
    }),
  );

  const sections: string[] = [];
  if (preview.draft.complaint) {
    sections.push(`[고객 불편사항]\n${preview.draft.complaint}`);
  }
  if (preview.draft.mileageKmSpoken !== null) {
    sections.push(`[음성 주행거리]\n${preview.draft.mileageKmSpoken} km`);
  }
  if (preview.draft.inspectionNotes.length) {
    sections.push(
      `[점검 메모]\n${preview.draft.inspectionNotes.map((note) => `- ${note}`).join('\n')}`,
    );
  }
  if (preview.draft.recommendedActions.length) {
    sections.push(
      `[권장 작업]\n${preview.draft.recommendedActions.map((action) => `- ${action}`).join('\n')}`,
    );
  }
  return { items, notes: sections.join('\n\n') };
}

export function mergeVoiceNotes(existingNotes: string, voiceNotes: string): string {
  return [existingNotes.trim(), voiceNotes.trim()].filter(Boolean).join('\n\n');
}

export function isVoiceFieldUncertain(
  path: string,
  confidence: number | null,
  uncertainFields: VoiceWorkOrderDraft['uncertainFields'],
): boolean {
  return (
    (confidence !== null && confidence < 0.8) ||
    uncertainFields.some(
      (field) => field.path === path || field.path.startsWith(`${path}.`),
    )
  );
}

export function canRecordVoice(input: {
  vehicleId?: string | null;
  vehicleShopId?: string | null;
  shopId: string;
  isNewVehicle: boolean;
  isBusy: boolean;
}): boolean {
  return Boolean(
    input.vehicleId &&
      !input.isNewVehicle &&
      input.vehicleShopId === input.shopId &&
      !input.isBusy,
  );
}

/**
 * canRecordVoice가 거짓인 원인을 사용자 문구로 되돌린다.
 * canRecordVoice와 같은 입력을 받아 조건 순서가 어긋나지 않게 한다.
 */
export function resolveVoiceDisabledReason(input: {
  vehicleId?: string | null;
  vehicleShopId?: string | null;
  vehicleShopName?: string | null;
  shopId: string;
  isNewVehicle: boolean;
  isBusy: boolean;
}): string | null {
  if (canRecordVoice(input)) return null;
  if (input.isBusy) return '음성 처리가 끝난 뒤에 다시 녹음할 수 있습니다.';
  if (input.isNewVehicle) {
    return '신규 등록 차량은 음성 입력을 쓸 수 없습니다. 번호판을 조회해 기존 차량을 선택하세요.';
  }
  if (!input.vehicleId) {
    return '번호판 조회 후 차량을 직접 선택해야 음성 입력을 사용할 수 있습니다.';
  }
  return `선택한 차량은 ${input.vehicleShopName || '다른 지점'} 소속입니다. 아래 [정비 지점]을 해당 지점으로 바꾸면 음성 입력이 열립니다.`;
}

export function isCurrentVoiceRequest(input: {
  requestGeneration: number;
  currentGeneration: number;
  requestShopId: string;
  currentShopId: string;
  requestVehicleId: string;
  currentVehicleId?: string | null;
}): boolean {
  return (
    input.requestGeneration === input.currentGeneration &&
    input.requestShopId === input.currentShopId &&
    input.requestVehicleId === input.currentVehicleId
  );
}

export function safeVoiceErrorMessage(
  value: unknown,
  fallback = '음성 초안을 만들지 못했습니다. 기존 수기 입력을 이용해 주세요.',
): string {
  if (!value || typeof value !== 'object') return fallback;
  const error = Reflect.get(value, 'error');
  if (typeof error === 'string' && error.length <= 200) return error;
  if (error && typeof error === 'object') {
    const message = Reflect.get(error, 'message');
    if (typeof message === 'string' && message.length <= 200) return message;
  }
  return fallback;
}

export function createVoiceDraftFormData(input: {
  shopId: string;
  vehicleId: string;
  audio: Blob;
  durationSeconds: number;
}): FormData {
  const formData = new FormData();
  const extension = input.audio.type.toLowerCase().includes('mp4') ? 'mp4' : 'webm';
  formData.set('shopId', input.shopId);
  formData.set('vehicleId', input.vehicleId);
  formData.set(
    'audio',
    new File([input.audio], `voice-recording.${extension}`, {
      type: input.audio.type,
    }),
  );
  formData.set('durationSeconds', String(input.durationSeconds));
  return formData;
}
