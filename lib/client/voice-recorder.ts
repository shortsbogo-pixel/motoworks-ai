export const VOICE_RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/webm',
  'video/mp4',
  'video/webm',
] as const;

const ACCEPTED_VOICE_MIME_TYPES = new Set([
  'audio/mp4',
  'audio/ogg',
  'audio/webm',
  'video/mp4',
  'video/webm',
]);

export type VoiceRecorderMode = 'hold' | 'tap';

export interface MediaRecorderLike {
  readonly state: string;
  readonly mimeType: string;
  ondataavailable: ((event: BlobEvent) => void) | null;
  onstop: ((event: Event) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  start(): void;
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): Array<{ stop(): void }>;
}

export interface VoiceRecorderSessionOptions {
  recorder: MediaRecorderLike;
  stream: MediaStreamLike;
  mimeType?: string;
  maxDurationMs?: number;
  now?: () => number;
  setIntervalImpl?: typeof setInterval;
  clearIntervalImpl?: typeof clearInterval;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
  onElapsed?: (seconds: number) => void;
  onComplete: (blob: Blob, durationSeconds: number) => void;
  onError: (message: string) => void;
}

export function selectVoiceRecorderMime(
  isTypeSupported?: (mimeType: string) => boolean,
): string | undefined {
  if (!isTypeSupported) return undefined;
  return VOICE_RECORDER_MIME_CANDIDATES.find((mimeType) =>
    isTypeSupported(mimeType),
  );
}

export function isAcceptedVoiceMime(mimeType: string): boolean {
  return ACCEPTED_VOICE_MIME_TYPES.has(
    mimeType.toLowerCase().split(';', 1)[0].trim(),
  );
}

export function voiceRecordingUnavailableReason(input: {
  isSecureContext: boolean;
  hasGetUserMedia: boolean;
  hasMediaRecorder: boolean;
}): string | null {
  if (
    !input.isSecureContext ||
    !input.hasGetUserMedia ||
    !input.hasMediaRecorder
  ) {
    return '이 브라우저에서는 음성 녹음을 사용할 수 없습니다. 기존 수기 입력을 이용해 주세요.';
  }
  return null;
}

export function abortVoiceRequest(controller: AbortController | null): void {
  controller?.abort();
}

export class VoiceRecorderSession {
  private readonly chunks: Blob[] = [];
  private readonly maxDurationMs: number;
  private readonly now: () => number;
  private readonly setIntervalImpl: typeof setInterval;
  private readonly clearIntervalImpl: typeof clearInterval;
  private readonly setTimeoutImpl: typeof setTimeout;
  private readonly clearTimeoutImpl: typeof clearTimeout;
  private startedAt = 0;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private autoStopId: ReturnType<typeof setTimeout> | null = null;
  private shouldUpload = false;
  private cleaned = false;

  constructor(private readonly options: VoiceRecorderSessionOptions) {
    this.maxDurationMs = options.maxDurationMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.setIntervalImpl = options.setIntervalImpl ?? setInterval;
    this.clearIntervalImpl = options.clearIntervalImpl ?? clearInterval;
    this.setTimeoutImpl = options.setTimeoutImpl ?? setTimeout;
    this.clearTimeoutImpl = options.clearTimeoutImpl ?? clearTimeout;
  }

  start(): boolean {
    if (this.startedAt !== 0 || this.options.recorder.state !== 'inactive') {
      return false;
    }
    this.startedAt = this.now();
    this.options.recorder.ondataavailable = (event) => {
      if (event.data?.size) this.chunks.push(event.data);
    };
    this.options.recorder.onstop = () => this.finish();
    this.options.recorder.onerror = () => {
      this.options.onError('녹음을 완료하지 못했습니다. 기존 수기 입력을 이용해 주세요.');
      this.cancel();
    };
    this.intervalId = this.setIntervalImpl(() => {
      const elapsed = Math.min(
        Math.floor((this.now() - this.startedAt) / 1_000),
        Math.floor(this.maxDurationMs / 1_000),
      );
      this.options.onElapsed?.(elapsed);
    }, 1_000);
    this.autoStopId = this.setTimeoutImpl(() => this.stop(), this.maxDurationMs);
    this.options.recorder.start();
    return true;
  }

  stop(): boolean {
    if (this.cleaned || this.options.recorder.state === 'inactive') return false;
    this.shouldUpload = true;
    this.options.recorder.stop();
    return true;
  }

  cancel(): void {
    if (this.cleaned) return;
    this.shouldUpload = false;
    if (this.options.recorder.state !== 'inactive') {
      this.options.recorder.stop();
    } else {
      this.cleanup();
    }
  }

  dispose(): void {
    this.cancel();
  }

  private finish(): void {
    const shouldUpload = this.shouldUpload;
    const durationSeconds = Math.max(
      1,
      Math.min(
        Math.ceil((this.now() - this.startedAt) / 1_000),
        Math.ceil(this.maxDurationMs / 1_000),
      ),
    );
    const mimeType =
      this.options.mimeType || this.options.recorder.mimeType || this.chunks[0]?.type || '';
    const blob = shouldUpload ? new Blob(this.chunks, { type: mimeType }) : null;
    this.cleanup();

    if (!blob) return;
    if (!blob.size || !isAcceptedVoiceMime(blob.type)) {
      this.options.onError(
        '지원하지 않는 녹음 형식입니다. 기존 수기 입력을 이용해 주세요.',
      );
      return;
    }
    this.options.onComplete(blob, durationSeconds);
  }

  private cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    if (this.intervalId !== null) this.clearIntervalImpl(this.intervalId);
    if (this.autoStopId !== null) this.clearTimeoutImpl(this.autoStopId);
    this.intervalId = null;
    this.autoStopId = null;
    this.options.recorder.ondataavailable = null;
    this.options.recorder.onstop = null;
    this.options.recorder.onerror = null;
    for (const track of this.options.stream.getTracks()) track.stop();
    this.chunks.length = 0;
  }
}
