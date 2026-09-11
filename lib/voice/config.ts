export const VOICE_STT_DEFAULTS = {
  provider: 'openai',
  model: 'gpt-4o-mini-transcribe',
  maxDurationSeconds: 60,
  maxFileSizeBytes: 8 * 1024 * 1024,
  timeoutMs: 25_000,
} as const;

export const VOICE_EXTRACTOR_DEFAULTS = {
  provider: 'gemini',
  model: 'gemini-3.6-flash',
  timeoutMs: 25_000,
  maxTranscriptChars: 6_000,
} as const;

export const VOICE_DRAFT_DEFAULT_TTL_SECONDS = 86_400;

export type VoiceSttConfig = {
  provider: 'openai';
  model: string;
  maxDurationSeconds: number;
  maxFileSizeBytes: number;
  timeoutMs: number;
};

type VoiceSttEnv = {
  VOICE_STT_PROVIDER?: string;
  VOICE_STT_MODEL?: string;
  VOICE_STT_MAX_DURATION_SECONDS?: string;
  VOICE_STT_MAX_FILE_SIZE_BYTES?: string;
  VOICE_STT_TIMEOUT_MS?: string;
};

export type VoiceExtractorConfig = {
  provider: 'gemini';
  model: string;
  timeoutMs: number;
  maxTranscriptChars: number;
};

type VoiceExtractorEnv = {
  VOICE_EXTRACTOR_PROVIDER?: string;
  VOICE_EXTRACTOR_MODEL?: string;
  VOICE_EXTRACTOR_TIMEOUT_MS?: string;
  VOICE_EXTRACTOR_MAX_TRANSCRIPT_CHARS?: string;
};

type VoiceDraftEnv = {
  VOICE_DRAFT_TTL_SECONDS?: string;
};

function integer(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : fallback;
}

export function getVoiceSttConfig(env: VoiceSttEnv): VoiceSttConfig {
  const provider = (env.VOICE_STT_PROVIDER || VOICE_STT_DEFAULTS.provider)
    .trim()
    .toLowerCase();
  if (provider !== 'openai')
    throw new Error('지원하지 않는 음성 전사 공급자입니다.');

  const model = (env.VOICE_STT_MODEL || VOICE_STT_DEFAULTS.model).trim();
  if (!model || model.length > 100)
    throw new Error('음성 전사 모델 설정이 올바르지 않습니다.');

  return {
    provider,
    model,
    maxDurationSeconds: integer(
      env.VOICE_STT_MAX_DURATION_SECONDS,
      VOICE_STT_DEFAULTS.maxDurationSeconds,
      1,
      300,
    ),
    maxFileSizeBytes: integer(
      env.VOICE_STT_MAX_FILE_SIZE_BYTES,
      VOICE_STT_DEFAULTS.maxFileSizeBytes,
      1024,
      25 * 1024 * 1024,
    ),
    timeoutMs: integer(
      env.VOICE_STT_TIMEOUT_MS,
      VOICE_STT_DEFAULTS.timeoutMs,
      1_000,
      60_000,
    ),
  };
}

export function getVoiceExtractorConfig(
  env: VoiceExtractorEnv,
): VoiceExtractorConfig {
  const provider = (
    env.VOICE_EXTRACTOR_PROVIDER || VOICE_EXTRACTOR_DEFAULTS.provider
  )
    .trim()
    .toLowerCase();
  if (provider !== 'gemini')
    throw new Error('지원하지 않는 음성 초안 추출 공급자입니다.');

  const model = (
    env.VOICE_EXTRACTOR_MODEL || VOICE_EXTRACTOR_DEFAULTS.model
  ).trim();
  if (!model || model.length > 100)
    throw new Error('음성 초안 추출 모델 설정이 올바르지 않습니다.');

  return {
    provider,
    model,
    timeoutMs: integer(
      env.VOICE_EXTRACTOR_TIMEOUT_MS,
      VOICE_EXTRACTOR_DEFAULTS.timeoutMs,
      1_000,
      60_000,
    ),
    maxTranscriptChars: integer(
      env.VOICE_EXTRACTOR_MAX_TRANSCRIPT_CHARS,
      VOICE_EXTRACTOR_DEFAULTS.maxTranscriptChars,
      100,
      20_000,
    ),
  };
}

export function getVoiceDraftTtlSeconds(env: VoiceDraftEnv): number {
  return integer(
    env.VOICE_DRAFT_TTL_SECONDS,
    VOICE_DRAFT_DEFAULT_TTL_SECONDS,
    3_600,
    7 * 24 * 60 * 60,
  );
}
