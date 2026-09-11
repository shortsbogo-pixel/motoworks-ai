import { describe, expect, it } from 'vitest';
import {
  VoiceWorkOrderDraftJsonSchema,
  VoiceWorkOrderDraftSchema,
} from '../lib/voice/schema';
import { validateVoiceWorkOrderDraft } from '../lib/voice/validation';

const validDraft = {
  schemaVersion: '1.0',
  complaint: '주행 중 뒤쪽에서 소리가 남',
  mileageKmSpoken: 38_420,
  workItems: [
    { nameSpoken: '뒤 브레이크 점검', quantity: 1, confidence: 0.96 },
  ],
  parts: [],
  inspectionNotes: ['패드 마모 상태 확인 필요'],
  recommendedActions: ['브레이크 패드 점검 후 교환 여부 결정'],
  uncertainFields: [],
};

describe('VoiceWorkOrderDraft canonical schema', () => {
  it('정상 한국어 정비 초안을 strict runtime schema로 검증한다', () => {
    const result = validateVoiceWorkOrderDraft(validDraft);
    expect(result.success).toBe(true);
    expect(VoiceWorkOrderDraftSchema.parse(validDraft).schemaVersion).toBe('1.0');
  });

  it.each([
    'vehicleId',
    'customerId',
    'organizationId',
    'shopId',
    'userId',
    'partId',
    'catalogItemId',
    'unitPrice',
    'amount',
    'laborPrice',
    'discount',
    'tax',
    'total',
    'approvalStatus',
  ])('AI 금지 필드 %s가 있으면 전체 결과를 거절한다', (field) => {
    const result = VoiceWorkOrderDraftSchema.safeParse({
      ...validDraft,
      [field]: field === 'approvalStatus' ? 'approved' : 1,
    });
    expect(result.success).toBe(false);
  });

  it('낮은 confidence 항목은 uncertainFields 대응 경로를 요구한다', () => {
    const missingUncertainty = validateVoiceWorkOrderDraft({
      ...validDraft,
      workItems: [
        { nameSpoken: '구동계 무언가', quantity: 1, confidence: 0.55 },
      ],
    });
    expect(missingUncertainty.success).toBe(false);

    const documentedUncertainty = validateVoiceWorkOrderDraft({
      ...validDraft,
      workItems: [
        { nameSpoken: '구동계 무언가', quantity: 1, confidence: 0.55 },
      ],
      uncertainFields: [
        {
          path: 'workItems.0',
          reason: '현장 소음으로 작업명이 불명확함',
          heardAs: '구동계 무언가',
          confidence: 0.55,
        },
      ],
    });
    expect(documentedUncertainty.success).toBe(true);
  });

  it('작업과 부품이 모두 비어 있으면 workItems 불확실 사유가 필요하다', () => {
    const result = validateVoiceWorkOrderDraft({
      ...validDraft,
      workItems: [],
      parts: [],
    });
    expect(result.success).toBe(false);
  });

  it('JSON Schema도 canonical schema에서 생성한다', () => {
    expect(VoiceWorkOrderDraftJsonSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
    });
  });
});
