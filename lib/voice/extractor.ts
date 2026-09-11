import type { VoiceWorkOrderDraft } from './schema';

export type VoiceExtractionInput = {
  maskedTranscript: string;
  vehicle: {
    modelName: string | null;
    manufacturer: string | null;
    modelYear: number | null;
  };
};

export type VoiceExtractorErrorCode =
  | 'TRANSCRIPT_EMPTY'
  | 'TRANSCRIPT_TOO_LARGE'
  | 'EXTRACTOR_NOT_CONFIGURED'
  | 'EXTRACTOR_TIMEOUT'
  | 'EXTRACTOR_UPSTREAM_ERROR'
  | 'EXTRACTOR_INVALID_JSON'
  | 'EXTRACTOR_SCHEMA_INVALID'
  | 'EXTRACTOR_BUSINESS_INVALID';

const SAFE_MESSAGES: Record<VoiceExtractorErrorCode, string> = {
  TRANSCRIPT_EMPTY: '음성 전사 내용이 비어 있습니다.',
  TRANSCRIPT_TOO_LARGE: '음성 전사 내용이 허용 길이를 초과했습니다.',
  EXTRACTOR_NOT_CONFIGURED: '음성 초안 추출기가 설정되지 않았습니다.',
  EXTRACTOR_TIMEOUT: '음성 초안 추출 시간이 초과되었습니다.',
  EXTRACTOR_UPSTREAM_ERROR: '음성 초안 추출 공급자 호출에 실패했습니다.',
  EXTRACTOR_INVALID_JSON: '음성 초안 추출 결과 형식이 올바르지 않습니다.',
  EXTRACTOR_SCHEMA_INVALID: '음성 초안 추출 결과가 스키마와 일치하지 않습니다.',
  EXTRACTOR_BUSINESS_INVALID:
    '음성 초안 추출 결과가 업무 규칙을 충족하지 않습니다.',
};

const HTTP_STATUS: Record<VoiceExtractorErrorCode, number> = {
  TRANSCRIPT_EMPTY: 400,
  TRANSCRIPT_TOO_LARGE: 413,
  EXTRACTOR_NOT_CONFIGURED: 503,
  EXTRACTOR_TIMEOUT: 504,
  EXTRACTOR_UPSTREAM_ERROR: 502,
  EXTRACTOR_INVALID_JSON: 502,
  EXTRACTOR_SCHEMA_INVALID: 502,
  EXTRACTOR_BUSINESS_INVALID: 502,
};

export class VoiceExtractorError extends Error {
  readonly code: VoiceExtractorErrorCode;
  readonly httpStatus: number;

  constructor(code: VoiceExtractorErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = 'VoiceExtractorError';
    this.code = code;
    this.httpStatus = HTTP_STATUS[code];
  }
}

export interface VoiceExtractorProvider {
  extract(input: VoiceExtractionInput): Promise<VoiceWorkOrderDraft>;
}
