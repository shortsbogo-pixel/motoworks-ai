import { env } from 'cloudflare:workers';
import {
  getVoiceDraftTtlSeconds,
  getVoiceExtractorConfig,
  getVoiceSttConfig,
  type VoiceExtractorConfig,
  type VoiceSttConfig,
} from '@/lib/voice/config';
import {
  createGeminiVoiceExtractor,
  VOICE_EXTRACTION_PROMPT_VERSION,
} from '@/lib/voice/extractor-gemini';
import { VoiceExtractorError } from '@/lib/voice/extractor';
import { maskVoiceTranscriptPii } from '@/lib/voice/privacy';
import { VOICE_DRAFT_SCHEMA_VERSION } from '@/lib/voice/schema';
import { createOpenAiSttProvider } from '@/lib/voice/stt-openai';
import { validateVoiceAudio, VoiceSttError } from '@/lib/voice/stt';
import {
  hasPermission,
  HttpError,
  ORGANIZATION_ID,
  requirePermission,
  type MotoworksEnv,
} from '@/lib/server/motoworks';

export const dynamic = 'force-dynamic';

type VoiceApiErrorCode =
  | 'INVALID_MULTIPART'
  | 'SHOP_REQUIRED'
  | 'VEHICLE_REQUIRED'
  | 'AUDIO_REQUIRED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'VEHICLE_NOT_FOUND'
  | 'AUDIO_TOO_LARGE'
  | 'AUDIO_TOO_LONG'
  | 'AUDIO_TYPE_UNSUPPORTED'
  | 'TRANSCRIPT_EMPTY'
  | 'DRAFT_INVALID'
  | 'STT_UPSTREAM_ERROR'
  | 'EXTRACTOR_UPSTREAM_ERROR'
  | 'VOICE_NOT_CONFIGURED'
  | 'VOICE_TIMEOUT'
  | 'DRAFT_PERSIST_FAILED';

const ERROR_MESSAGES: Record<VoiceApiErrorCode, string> = {
  INVALID_MULTIPART: 'multipart/form-data 요청이 필요합니다.',
  SHOP_REQUIRED: '유효한 작업센터를 선택하세요.',
  VEHICLE_REQUIRED: '명시적으로 선택한 차량이 필요합니다.',
  AUDIO_REQUIRED: 'audio 녹음 파일이 필요합니다.',
  UNAUTHORIZED: '로그인이 필요합니다.',
  FORBIDDEN: '해당 작업센터에 대한 권한이 없습니다.',
  VEHICLE_NOT_FOUND: '선택한 차량을 찾을 수 없습니다.',
  AUDIO_TOO_LARGE: '녹음 파일 크기 제한을 초과했습니다.',
  AUDIO_TOO_LONG: '녹음 시간 제한을 초과했습니다.',
  AUDIO_TYPE_UNSUPPORTED: '지원하지 않는 녹음 형식입니다.',
  TRANSCRIPT_EMPTY: '음성에서 전사할 내용을 찾지 못했습니다.',
  DRAFT_INVALID: '정비 전표 초안 결과를 검증하지 못했습니다.',
  STT_UPSTREAM_ERROR: '음성 전사 서비스 호출에 실패했습니다.',
  EXTRACTOR_UPSTREAM_ERROR: '정비 전표 초안 추출에 실패했습니다.',
  VOICE_NOT_CONFIGURED: '음성 처리 서비스가 설정되지 않았습니다.',
  VOICE_TIMEOUT: '음성 처리 시간이 초과되었습니다.',
  DRAFT_PERSIST_FAILED: '정비 전표 초안을 저장하지 못했습니다.',
};

class VoiceApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: VoiceApiErrorCode,
  ) {
    super(ERROR_MESSAGES[code]);
    this.name = 'VoiceApiError';
  }
}

export type VoiceDraftHandlerOptions = {
  runtime: MotoworksEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  randomUuid?: () => string;
  sttConfig?: VoiceSttConfig;
  extractorConfig?: VoiceExtractorConfig;
  ttlSeconds?: number;
};

type VehicleRow = {
  id: string;
  customer_id: string | null;
  manufacturer: string | null;
  model: string | null;
  model_year: number | null;
};

// multipart framing and the three small text fields add bytes beyond the audio
// itself. Keep the buffered request tightly bounded while still permitting an
// audio file at the configured maximum size.
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export async function POST(request: Request) {
  return handleVoiceDraftPost(request, {
    runtime: env as unknown as MotoworksEnv,
  });
}

export async function handleVoiceDraftPost(
  request: Request,
  options: VoiceDraftHandlerOptions,
): Promise<Response> {
  try {
    const contentType = request.headers.get('content-type') || '';
    if (!/^multipart\/form-data(?:;|$)/i.test(contentType.trim()))
      throw new VoiceApiError(400, 'INVALID_MULTIPART');

    // shopId is inside the multipart body, so authenticate and require at least
    // one edit_extraction grant before materializing it. The exact shop grant is
    // checked again after parsing.
    const actor = await requirePermission(
      request,
      options.runtime,
      'edit_extraction',
    );

    let sttConfig: VoiceSttConfig;
    try {
      sttConfig = options.sttConfig ?? getVoiceSttConfig(options.runtime);
    } catch {
      throw new VoiceApiError(503, 'VOICE_NOT_CONFIGURED');
    }

    const contentLength = parseContentLength(
      request.headers.get('content-length'),
    );
    if (
      contentLength !== null &&
      contentLength > sttConfig.maxFileSizeBytes + MAX_MULTIPART_OVERHEAD_BYTES
    ) {
      throw new VoiceApiError(413, 'AUDIO_TOO_LARGE');
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new VoiceApiError(400, 'INVALID_MULTIPART');
    }

    const allowedFields = new Set([
      'shopId',
      'vehicleId',
      'audio',
      'durationSeconds',
    ]);
    for (const key of form.keys()) {
      if (!allowedFields.has(key))
        throw new VoiceApiError(400, 'INVALID_MULTIPART');
    }

    const shopId = requiredIdentifier(form.get('shopId'), 'SHOP_REQUIRED');
    const vehicleId = requiredIdentifier(
      form.get('vehicleId'),
      'VEHICLE_REQUIRED',
    );
    if (!hasPermission(actor, 'edit_extraction', shopId))
      throw new VoiceApiError(403, 'FORBIDDEN');

    const audioValues = form.getAll('audio');
    if (audioValues.length !== 1 || !(audioValues[0] instanceof File))
      throw new VoiceApiError(400, 'AUDIO_REQUIRED');
    const audio = audioValues[0];

    const shop = await options.runtime.DB.prepare(
      `SELECT id FROM shops
        WHERE id = ?1 AND organization_id = ?2 AND active = 1
        LIMIT 1`,
    )
      .bind(shopId, ORGANIZATION_ID)
      .first<{ id: string }>();
    if (!shop) throw new VoiceApiError(403, 'FORBIDDEN');

    const vehicle = await options.runtime.DB.prepare(
      `SELECT id, customer_id, manufacturer, model, model_year
         FROM vehicles
        WHERE id = ?1 AND organization_id = ?2 AND shop_id = ?3
        LIMIT 1`,
    )
      .bind(vehicleId, ORGANIZATION_ID, shopId)
      .first<VehicleRow>();
    if (!vehicle) throw new VoiceApiError(404, 'VEHICLE_NOT_FOUND');

    const declaredDurationSeconds = optionalDuration(
      form.get('durationSeconds'),
    );
    let extractorConfig: VoiceExtractorConfig;
    let ttlSeconds: number;
    try {
      extractorConfig =
        options.extractorConfig ?? getVoiceExtractorConfig(options.runtime);
      ttlSeconds =
        options.ttlSeconds ?? getVoiceDraftTtlSeconds(options.runtime);
    } catch {
      throw new VoiceApiError(503, 'VOICE_NOT_CONFIGURED');
    }
    validateVoiceAudio({ file: audio, declaredDurationSeconds }, sttConfig);

    const startedAt = options.now ? options.now() : Date.now();
    let audioBytes: ArrayBuffer | undefined = await audio.arrayBuffer();
    const audioSha256 = await sha256Hex(audioBytes);
    audioBytes = undefined;

    const stt = createOpenAiSttProvider({
      apiKey: options.runtime.OPENAI_API_KEY || process.env.OPENAI_API_KEY,
      config: sttConfig,
      fetchImpl: options.fetchImpl,
    });
    const transcription = await stt.transcribe({
      file: audio,
      declaredDurationSeconds,
    });
    const maskedTranscript = maskVoiceTranscriptPii(transcription.text);

    // Raw audio is used only for hashing and STT. It is never passed to
    // persistence, R2, audit, or extraction and is released after this request.
    const extractor = createGeminiVoiceExtractor({
      apiKey:
        options.runtime.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '',
      config: extractorConfig,
      baseUrl: options.runtime.GEMINI_BASE_URL,
      fetchImpl: options.fetchImpl,
    });
    const draft = await extractor.extract({
      maskedTranscript,
      vehicle: {
        manufacturer: vehicle.manufacturer,
        modelName: vehicle.model,
        modelYear: vehicle.model_year,
      },
    });

    const completedAt = options.now ? options.now() : Date.now();
    const draftId = `voice-draft:${createUuid(options)}`;
    const expiresAt = startedAt + ttlSeconds * 1_000;
    const processingDurationMs = Math.max(0, completedAt - startedAt);

    try {
      await options.runtime.DB.batch([
        options.runtime.DB.prepare(
          `INSERT INTO voice_work_order_drafts
           (id, organization_id, shop_id, vehicle_id, customer_id, created_by,
            status, draft_version, schema_version, draft_json,
            uncertain_fields_json, masked_transcript, stt_provider, stt_model,
            extractor_provider, extractor_model, prompt_version, audio_sha256,
            expires_at, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'review', 1, ?7, ?8, ?9, ?10,
                   ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18)`,
        ).bind(
          draftId,
          ORGANIZATION_ID,
          shopId,
          vehicleId,
          vehicle.customer_id,
          actor.id,
          VOICE_DRAFT_SCHEMA_VERSION,
          JSON.stringify(draft),
          JSON.stringify(draft.uncertainFields),
          maskedTranscript,
          transcription.provider,
          transcription.model,
          extractorConfig.provider,
          extractorConfig.model,
          VOICE_EXTRACTION_PROMPT_VERSION,
          audioSha256,
          expiresAt,
          completedAt,
        ),
        options.runtime.DB.prepare(
          `INSERT INTO audit_logs
           (id, organization_id, shop_id, actor_user_id, action, entity_type,
            entity_id, after_json, user_agent, created_at)
           VALUES (?1, ?2, ?3, ?4, 'voice_draft.created',
                   'voice_work_order_draft', ?5, ?6, ?7, ?8)`,
        ).bind(
          `audit:${createUuid(options)}`,
          ORGANIZATION_ID,
          shopId,
          actor.id,
          draftId,
          JSON.stringify({
            draftId,
            schemaVersion: VOICE_DRAFT_SCHEMA_VERSION,
            draftVersion: 1,
            status: 'review',
            workItemCount: draft.workItems.length,
            partCount: draft.parts.length,
            uncertainFieldCount: draft.uncertainFields.length,
            sttProvider: transcription.provider,
            sttModel: transcription.model,
            extractorProvider: extractorConfig.provider,
            extractorModel: extractorConfig.model,
            durationMs: processingDurationMs,
          }),
          request.headers.get('user-agent'),
          completedAt,
        ),
      ]);
    } catch {
      throw new VoiceApiError(500, 'DRAFT_PERSIST_FAILED');
    }

    return Response.json(
      {
        draftId,
        draftVersion: 1,
        schemaVersion: VOICE_DRAFT_SCHEMA_VERSION,
        status: 'review',
        shopId,
        vehicleId,
        draft,
        expiresAt,
        processing: {
          sttProvider: transcription.provider,
          sttModel: transcription.model,
          extractorProvider: extractorConfig.provider,
          extractorModel: extractorConfig.model,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return voiceErrorResponse(error);
  }
}

function requiredIdentifier(
  value: FormDataEntryValue | null,
  code: 'SHOP_REQUIRED' | 'VEHICLE_REQUIRED',
): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9:_-]{1,200}$/.test(value.trim())
  ) {
    throw new VoiceApiError(400, code);
  }
  return value.trim();
}

function optionalDuration(value: FormDataEntryValue | null) {
  if (value === null) return undefined;
  return typeof value === 'string' ? Number(value) : Number.NaN;
}

function parseContentLength(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

async function sha256Hex(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function createUuid(options: VoiceDraftHandlerOptions): string {
  return options.randomUuid ? options.randomUuid() : crypto.randomUUID();
}

function voiceErrorResponse(error: unknown): Response {
  let apiError: VoiceApiError;
  if (error instanceof VoiceApiError) {
    apiError = error;
  } else if (error instanceof HttpError) {
    if (error.status === 401) apiError = new VoiceApiError(401, 'UNAUTHORIZED');
    else if (error.status === 403)
      apiError = new VoiceApiError(403, 'FORBIDDEN');
    else apiError = new VoiceApiError(503, 'VOICE_NOT_CONFIGURED');
  } else if (error instanceof VoiceSttError) {
    apiError = mapSttError(error);
  } else if (error instanceof VoiceExtractorError) {
    apiError = mapExtractorError(error);
  } else {
    apiError = new VoiceApiError(500, 'DRAFT_PERSIST_FAILED');
  }
  return Response.json(
    { error: { code: apiError.code, message: apiError.message } },
    { status: apiError.status },
  );
}

function mapSttError(error: VoiceSttError): VoiceApiError {
  const mapping: Partial<
    Record<VoiceSttError['code'], [number, VoiceApiErrorCode]>
  > = {
    AUDIO_EMPTY: [400, 'AUDIO_REQUIRED'],
    AUDIO_TOO_LARGE: [413, 'AUDIO_TOO_LARGE'],
    AUDIO_TOO_LONG: [413, 'AUDIO_TOO_LONG'],
    AUDIO_TYPE_UNSUPPORTED: [415, 'AUDIO_TYPE_UNSUPPORTED'],
    STT_NOT_CONFIGURED: [503, 'VOICE_NOT_CONFIGURED'],
    STT_TIMEOUT: [504, 'VOICE_TIMEOUT'],
    STT_UPSTREAM_ERROR: [502, 'STT_UPSTREAM_ERROR'],
    STT_INVALID_RESPONSE:
      error.httpStatus === 422
        ? [422, 'TRANSCRIPT_EMPTY']
        : [502, 'STT_UPSTREAM_ERROR'],
  };
  const [status, code] = mapping[error.code] ?? [502, 'STT_UPSTREAM_ERROR'];
  return new VoiceApiError(status, code);
}

function mapExtractorError(error: VoiceExtractorError): VoiceApiError {
  if (error.code === 'EXTRACTOR_NOT_CONFIGURED')
    return new VoiceApiError(503, 'VOICE_NOT_CONFIGURED');
  if (error.code === 'EXTRACTOR_TIMEOUT')
    return new VoiceApiError(504, 'VOICE_TIMEOUT');
  if (error.code === 'EXTRACTOR_UPSTREAM_ERROR')
    return new VoiceApiError(502, 'EXTRACTOR_UPSTREAM_ERROR');
  if (error.code === 'TRANSCRIPT_EMPTY')
    return new VoiceApiError(422, 'TRANSCRIPT_EMPTY');
  return new VoiceApiError(422, 'DRAFT_INVALID');
}
