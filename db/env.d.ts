declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    FILES: R2Bucket;
    BOOTSTRAP_OWNER_EMAIL?: string;
    DATA_ENCRYPTION_KEY?: string;
    GEMINI_API_KEY?: string;
    GEMINI_VISION_MODEL?: string;
    GEMINI_BASE_URL?: string;
    OPENAI_API_KEY?: string;
    OPENAI_VISION_MODEL?: string;
    VOICE_STT_PROVIDER?: string;
    VOICE_STT_MODEL?: string;
    VOICE_STT_MAX_DURATION_SECONDS?: string;
    VOICE_STT_MAX_FILE_SIZE_BYTES?: string;
    VOICE_STT_TIMEOUT_MS?: string;
    VOICE_EXTRACTOR_PROVIDER?: string;
    VOICE_EXTRACTOR_MODEL?: string;
    VOICE_EXTRACTOR_TIMEOUT_MS?: string;
    VOICE_EXTRACTOR_MAX_TRANSCRIPT_CHARS?: string;
    VOICE_DRAFT_TTL_SECONDS?: string;
  }
}
