import type { VoiceSttConfig } from './config';
import {
  type TranscribeInput,
  type VoiceSttProvider,
  type VoiceTranscription,
  VoiceSttError,
  validateVoiceAudio,
} from './stt';

type OpenAiTranscriptionPayload = {
  text?: unknown;
  duration?: unknown;
  usage?: { seconds?: unknown };
};

export function createOpenAiSttProvider(input: {
  apiKey: string | undefined;
  config: VoiceSttConfig;
  fetchImpl?: typeof fetch;
}): VoiceSttProvider {
  return {
    async transcribe(audio: TranscribeInput): Promise<VoiceTranscription> {
      validateVoiceAudio(audio, input.config);
      const apiKey = input.apiKey?.trim();
      if (!apiKey) {
        throw new VoiceSttError(
          'STT_NOT_CONFIGURED',
          '음성 전사 서비스가 설정되지 않았습니다.',
          503,
        );
      }

      const form = new FormData();
      form.set('file', audio.file, audio.file.name || 'recording');
      form.set('model', input.config.model);
      form.set('language', 'ko');
      form.set('response_format', 'json');

      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        input.config.timeoutMs,
      );
      let response: Response;
      try {
        response = await (input.fetchImpl ?? fetch)(
          'https://api.openai.com/v1/audio/transcriptions',
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
            signal: controller.signal,
          },
        );
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new VoiceSttError(
            'STT_TIMEOUT',
            '음성 전사 요청 시간이 초과되었습니다.',
            504,
          );
        }
        throw new VoiceSttError(
          'STT_UPSTREAM_ERROR',
          '음성 전사 서비스 호출에 실패했습니다.',
          502,
        );
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        throw new VoiceSttError(
          'STT_UPSTREAM_ERROR',
          '음성 전사 서비스가 요청을 처리하지 못했습니다.',
          502,
        );
      }

      let payload: OpenAiTranscriptionPayload;
      try {
        payload = (await response.json()) as OpenAiTranscriptionPayload;
      } catch {
        throw new VoiceSttError(
          'STT_INVALID_RESPONSE',
          '음성 전사 결과 형식이 올바르지 않습니다.',
          502,
        );
      }
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!text) {
        throw new VoiceSttError(
          'STT_INVALID_RESPONSE',
          '음성에서 전사할 내용을 찾지 못했습니다.',
          422,
        );
      }

      const reportedDuration = payload.duration ?? payload.usage?.seconds;
      const durationSeconds =
        typeof reportedDuration === 'number' ? reportedDuration : undefined;
      if (
        durationSeconds !== undefined &&
        durationSeconds > input.config.maxDurationSeconds
      ) {
        throw new VoiceSttError(
          'AUDIO_TOO_LONG',
          '녹음 시간 제한을 초과했습니다.',
          413,
        );
      }

      return {
        text,
        provider: 'openai',
        model: input.config.model,
        durationSeconds,
      };
    },
  };
}
