const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const MOBILE_PATTERN = /\b01[016789][ -]?\d{3,4}[ -]?\d{4}\b/g;
const LANDLINE_PATTERN = /\b0(?:2|[3-6][1-5])[ -]?\d{3,4}[ -]?\d{4}\b/g;
const PLATE_PATTERN =
  /(?<![가-힣\d])(?:[가-힣]{2,8}\s*)?(?:\d{1,3}\s*)?[가-힣]\s*\d{4}(?!\d)/g;
const CUSTOMER_NAME_PATTERN =
  /(고객\s*이름은?|차주(?:\s*이름은?)?)\s*[:：]?\s*([가-힣]{2,5})/g;

export function maskVoiceTranscriptPii(transcript: string): string {
  return transcript
    .replace(EMAIL_PATTERN, '[EMAIL]')
    .replace(MOBILE_PATTERN, '[PHONE]')
    .replace(LANDLINE_PATTERN, '[PHONE]')
    .replace(PLATE_PATTERN, '[PLATE]')
    .replace(CUSTOMER_NAME_PATTERN, '$1 [CUSTOMER_NAME]');
}
