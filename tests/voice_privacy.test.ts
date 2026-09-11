import { describe, expect, it } from 'vitest';
import { maskVoiceTranscriptPii } from '../lib/voice/privacy';

describe('Voice transcript deterministic PII masking', () => {
  it('전화번호, 이메일, 차량번호, 명시적 고객명을 고정 토큰으로 마스킹한다', () => {
    const masked = maskVoiceTranscriptPii(
      '고객 이름은 홍길동, 차주 김정비, 010-1234-5678, rider@example.com, 서울 중구 가 1234 차량입니다.',
    );
    expect(masked).toContain('[CUSTOMER_NAME]');
    expect(masked).toContain('[PHONE]');
    expect(masked).toContain('[EMAIL]');
    expect(masked).toContain('[PLATE]');
    expect(masked).not.toMatch(
      /홍길동|김정비|010-1234-5678|rider@example\.com|1234 차량/,
    );
  });

  it('주행거리, 수량, 규격, 배기량, 오일 점도 숫자를 보존한다', () => {
    const transcript =
      '주행거리 12300km, 오일 2개, 타이어 120/70-14, 배기량 125cc, 10W-40 오일';
    expect(maskVoiceTranscriptPii(transcript)).toBe(transcript);
  });

  it('일반 지역번호 유선전화를 마스킹한다', () => {
    expect(maskVoiceTranscriptPii('연락처는 02-1234-5678입니다.')).toContain(
      '[PHONE]',
    );
  });

  it('동일 입력에 항상 동일한 결과를 반환한다', () => {
    const transcript = '차주 이테스트, 연락처 010 9876 5432';
    expect(maskVoiceTranscriptPii(transcript)).toBe(
      maskVoiceTranscriptPii(transcript),
    );
  });
});
