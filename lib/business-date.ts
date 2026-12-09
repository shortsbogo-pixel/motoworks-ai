/** Korean business-calendar date (Asia/Seoul, not UTC or the host locale). */
export function koreanBusinessDate(now: number | Date = Date.now()): string {
  return new Date(Number(now) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
