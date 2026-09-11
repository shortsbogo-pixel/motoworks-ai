import type { VoiceSttConfig } from './config';

export const VOICE_AUDIO_MIME_TYPES = new Set([
  'audio/flac',
  'audio/m4a',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'video/mp4',
  'video/webm',
]);

export type VoiceTranscription = {
  text: string;
  provider: 'openai';
  model: string;
  durationSeconds?: number;
};

export type TranscribeInput = {
  file: File;
  declaredDurationSeconds?: number;
};

export interface VoiceSttProvider {
  transcribe(input: TranscribeInput): Promise<VoiceTranscription>;
}

export class VoiceSttError extends Error {
  constructor(
    public readonly code:
      | 'AUDIO_EMPTY'
      | 'AUDIO_TOO_LARGE'
      | 'AUDIO_TOO_LONG'
      | 'AUDIO_TYPE_UNSUPPORTED'
      | 'STT_NOT_CONFIGURED'
      | 'STT_TIMEOUT'
      | 'STT_UPSTREAM_ERROR'
      | 'STT_INVALID_RESPONSE',
    message: string,
    public readonly httpStatus: number,
  ) {
    super(message);
    this.name = 'VoiceSttError';
  }
}

export function validateVoiceAudio(
  input: TranscribeInput,
  config: VoiceSttConfig,
): void {
  if (input.file.size === 0)
    throw new VoiceSttError('AUDIO_EMPTY', '녹음 파일이 비어 있습니다.', 400);
  if (input.file.size > config.maxFileSizeBytes) {
    throw new VoiceSttError(
      'AUDIO_TOO_LARGE',
      '녹음 파일 크기 제한을 초과했습니다.',
      413,
    );
  }
  const mimeType = input.file.type.toLowerCase().split(';', 1)[0];
  if (!VOICE_AUDIO_MIME_TYPES.has(mimeType)) {
    throw new VoiceSttError(
      'AUDIO_TYPE_UNSUPPORTED',
      '지원하지 않는 녹음 형식입니다.',
      415,
    );
  }
  if (
    input.declaredDurationSeconds !== undefined &&
    (!Number.isFinite(input.declaredDurationSeconds) ||
      input.declaredDurationSeconds <= 0 ||
      input.declaredDurationSeconds > config.maxDurationSeconds)
  ) {
    throw new VoiceSttError(
      'AUDIO_TOO_LONG',
      '녹음 시간 제한을 초과했습니다.',
      413,
    );
  }
}
