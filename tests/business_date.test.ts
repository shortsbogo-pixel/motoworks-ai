import { describe, expect, it } from 'vitest';
import { koreanBusinessDate } from '../lib/business-date';

describe('한국 정비 영업일', () => {
  it.each([
    ['2026-12-08T14:59:59Z', '2026-12-08'],
    ['2026-12-08T15:00:00Z', '2026-12-09'],
    ['2026-12-31T15:00:00Z', '2027-01-01'],
    ['2028-02-28T15:00:00Z', '2028-02-29'],
  ])('%s UTC → %s KST', (utc, date) => {
    expect(koreanBusinessDate(new Date(utc))).toBe(date);
  });
});
