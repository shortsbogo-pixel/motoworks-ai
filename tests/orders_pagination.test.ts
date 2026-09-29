import { describe, expect, it } from 'vitest';
import {
  clampOrderListLimit,
  decodeOrderListCursor,
  encodeOrderListCursor,
  isValidOrderListDate,
  ORDER_LIST_DEFAULT_LIMIT,
  ORDER_LIST_MAX_LIMIT,
  parseOrderListQuery,
} from '../lib/orders-pagination';

describe('clampOrderListLimit', () => {
  it('값이 없으면 기본 50을 사용한다', () => {
    expect(clampOrderListLimit(null)).toBe(ORDER_LIST_DEFAULT_LIMIT);
    expect(clampOrderListLimit('')).toBe(ORDER_LIST_DEFAULT_LIMIT);
  });

  it('0과 음수는 1로 보정한다', () => {
    expect(clampOrderListLimit('0')).toBe(1);
    expect(clampOrderListLimit('-5')).toBe(1);
  });

  it('101 이상은 최대 100으로 보정한다', () => {
    expect(clampOrderListLimit('101')).toBe(ORDER_LIST_MAX_LIMIT);
    expect(clampOrderListLimit('100000')).toBe(ORDER_LIST_MAX_LIMIT);
  });

  it('숫자가 아니면 기본값, 소수는 버림한다', () => {
    expect(clampOrderListLimit('abc')).toBe(ORDER_LIST_DEFAULT_LIMIT);
    expect(clampOrderListLimit('Infinity')).toBe(ORDER_LIST_DEFAULT_LIMIT);
    expect(clampOrderListLimit('25.9')).toBe(25);
  });
});

describe('order list cursor', () => {
  it('(created_at, id)를 왕복 인코딩한다', () => {
    const cursor = { createdAt: 1_790_000_000_123, id: 'order:0b7c-테스트' };
    const encoded = encodeOrderListCursor(cursor);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeOrderListCursor(encoded)).toEqual(cursor);
  });

  it('변조·형식 오류 커서를 거부한다', () => {
    const toCursor = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    expect(decodeOrderListCursor('not a cursor!')).toBeNull();
    expect(decodeOrderListCursor(toCursor({ createdAt: 1, id: 'a' }))).toBeNull();
    expect(decodeOrderListCursor(toCursor([1.5, 'a']))).toBeNull();
    expect(decodeOrderListCursor(toCursor([-1, 'a']))).toBeNull();
    expect(decodeOrderListCursor(toCursor([1, '']))).toBeNull();
    expect(decodeOrderListCursor(toCursor([1, 'a'.repeat(201)]))).toBeNull();
    expect(decodeOrderListCursor(toCursor(['1', 'a']))).toBeNull();
    expect(decodeOrderListCursor(Buffer.from('{broken').toString('base64url'))).toBeNull();
  });
});

describe('parseOrderListQuery', () => {
  const parse = (query: string) => parseOrderListQuery(new URLSearchParams(query));

  it('빈 쿼리는 기본값으로 해석한다', () => {
    expect(parse('')).toEqual({
      ok: true,
      value: {
        limit: 50,
        cursor: null,
        from: null,
        to: null,
        shopId: null,
        status: null,
      },
    });
  });

  it('필터와 커서를 해석하고 빈 문자열은 미지정으로 본다', () => {
    const cursor = encodeOrderListCursor({ createdAt: 10, id: 'order:1' });
    const result = parse(
      `cursor=${cursor}&limit=20&from=2026-09-01&to=2026-09-30&shopId=yongjeon&status=approved`,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        limit: 20,
        cursor: { createdAt: 10, id: 'order:1' },
        from: '2026-09-01',
        to: '2026-09-30',
        shopId: 'yongjeon',
        status: 'approved',
      },
    });
    expect(parse('from=&to=&shopId=&status=&cursor=')).toMatchObject({
      ok: true,
      value: { from: null, to: null, shopId: null, status: null, cursor: null },
    });
  });

  it('잘못된 날짜·역전된 기간·알 수 없는 상태·잘못된 커서를 거부한다', () => {
    expect(parse('from=2026-9-1')).toMatchObject({ ok: false });
    expect(parse('to=2026-02-30')).toMatchObject({ ok: false });
    expect(parse('from=2026-09-30&to=2026-09-01')).toMatchObject({ ok: false });
    expect(parse('status=deleted')).toMatchObject({ ok: false });
    expect(parse('cursor=%%%')).toMatchObject({ ok: false });
  });
});

describe('isValidOrderListDate', () => {
  it('실제 존재하는 날짜만 허용한다', () => {
    expect(isValidOrderListDate('2026-09-29')).toBe(true);
    expect(isValidOrderListDate('2028-02-29')).toBe(true);
    expect(isValidOrderListDate('2026-02-29')).toBe(false);
    expect(isValidOrderListDate('2026-13-01')).toBe(false);
    expect(isValidOrderListDate('20260929')).toBe(false);
  });
});
