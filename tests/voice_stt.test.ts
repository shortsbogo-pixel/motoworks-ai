import { describe, expect, it, vi } from 'vitest';
import { getVoiceSttConfig, VOICE_STT_DEFAULTS } from '../lib/voice/config';
import { createOpenAiSttProvider } from '../lib/voice/stt-openai';

const config = getVoiceSttConfig({});

function audioFile(bytes = new Uint8Array([1, 2, 3]), type = 'audio/webm') {
  return new File([bytes], 'recording.webm', { type });
}

describe('Voice P0 STT 설정과 입력 경계', () => {
  it('안전한 P0 기본 제한을 적용한다', () => {
    expect(config).toEqual(VOICE_STT_DEFAULTS);
  });

  it('범위를 벗어난 숫자 설정은 기본값으로 되돌린다', () => {
    expect(
      getVoiceSttConfig({
        VOICE_STT_MAX_DURATION_SECONDS: '9999',
        VOICE_STT_MAX_FILE_SIZE_BYTES: '10',
        VOICE_STT_TIMEOUT_MS: 'NaN',
      }),
    ).toEqual(VOICE_STT_DEFAULTS);
  });

  it('미지원 공급자를 거부한다', () => {
    expect(() => getVoiceSttConfig({ VOICE_STT_PROVIDER: 'other' })).toThrow(
      '지원하지 않는 음성 전사 공급자',
    );
  });

  it.each([
    [new Uint8Array(), 'audio/webm', 'AUDIO_EMPTY'],
    [new Uint8Array([1]), 'text/plain', 'AUDIO_TYPE_UNSUPPORTED'],
  ])('빈 파일과 미지원 MIME을 거부한다', async (bytes, type, code) => {
    const provider = createOpenAiSttProvider({ apiKey: 'test-key', config });
    await expect(
      provider.transcribe({ file: audioFile(bytes, type) }),
    ).rejects.toMatchObject({ code });
  });

  it('파일 크기와 클라이언트 선언 길이를 제한한다', async () => {
    const tinyConfig = { ...config, maxFileSizeBytes: 2 };
    const provider = createOpenAiSttProvider({
      apiKey: 'test-key',
      config: tinyConfig,
    });
    await expect(
      provider.transcribe({ file: audioFile() }),
    ).rejects.toMatchObject({
      code: 'AUDIO_TOO_LARGE',
    });
    await expect(
      createOpenAiSttProvider({ apiKey: 'test-key', config }).transcribe({
        file: audioFile(),
        declaredDurationSeconds: 61,
      }),
    ).rejects.toMatchObject({ code: 'AUDIO_TOO_LONG' });
  });
});

describe('OpenAI file STT provider', () => {
  it('한국어 파일 전사를 요청하고 정규화된 결과만 반환한다', async () => {
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.headers).toEqual({ Authorization: 'Bearer test-key' });
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get('model')).toBe('gpt-4o-mini-transcribe');
        expect(form.get('language')).toBe('ko');
        expect(form.get('response_format')).toBe('json');
        return Response.json({
          text: ' 엔진오일 교환 ',
          usage: { seconds: 4.2 },
        });
      },
    );
    const provider = createOpenAiSttProvider({
      apiKey: 'test-key',
      config,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(provider.transcribe({ file: audioFile() })).resolves.toEqual({
      text: '엔진오일 교환',
      provider: 'openai',
      model: 'gpt-4o-mini-transcribe',
      durationSeconds: 4.2,
    });
  });

  it('API 키가 없으면 외부 호출 전 실패한다', async () => {
    const fetchImpl = vi.fn();
    const provider = createOpenAiSttProvider({ apiKey: '', config, fetchImpl });
    await expect(
      provider.transcribe({ file: audioFile() }),
    ).rejects.toMatchObject({
      code: 'STT_NOT_CONFIGURED',
      httpStatus: 503,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('공급자 오류 본문을 노출하지 않는다', async () => {
    const provider = createOpenAiSttProvider({
      apiKey: 'test-key',
      config,
      fetchImpl: vi.fn(
        async () =>
          new Response('raw upstream secret transcript', { status: 429 }),
      ),
    });
    const promise = provider.transcribe({ file: audioFile() });
    await expect(promise).rejects.toMatchObject({ code: 'STT_UPSTREAM_ERROR' });
    await expect(promise).rejects.not.toThrow(
      /raw upstream|transcript|test-key/,
    );
  });

  it('공급자가 보고한 길이가 제한을 넘으면 결과를 폐기한다', async () => {
    const provider = createOpenAiSttProvider({
      apiKey: 'test-key',
      config,
      fetchImpl: vi.fn(async () =>
        Response.json({ text: '긴 녹음', duration: 61 }),
      ),
    });
    await expect(
      provider.transcribe({ file: audioFile() }),
    ).rejects.toMatchObject({
      code: 'AUDIO_TOO_LONG',
    });
  });

  it('타임아웃을 안전한 오류로 변환한다', async () => {
    const provider = createOpenAiSttProvider({
      apiKey: 'test-key',
      config: { ...config, timeoutMs: 1 },
      fetchImpl: vi.fn(
        async (_url: string | URL | Request, init?: RequestInit) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      ) as typeof fetch,
    });
    await expect(
      provider.transcribe({ file: audioFile() }),
    ).rejects.toMatchObject({
      code: 'STT_TIMEOUT',
      httpStatus: 504,
    });
  });
});
