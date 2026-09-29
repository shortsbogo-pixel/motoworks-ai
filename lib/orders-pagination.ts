// 정비전표 목록 커서 페이지네이션용 순수 함수 (Workers·Node·브라우저 공용, 외부 의존성 없음)

export const ORDER_LIST_DEFAULT_LIMIT = 50;
export const ORDER_LIST_MAX_LIMIT = 100;
export const ORDER_STATUSES = ['draft', 'review', 'approved', 'void'] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type OrderListCursor = {
  createdAt: number;
  id: string;
};

export type OrderListQuery = {
  limit: number;
  cursor: OrderListCursor | null;
  from: string | null;
  to: string | null;
  shopId: string | null;
  status: OrderStatus | null;
};

export type OrderListQueryResult =
  | { ok: true; value: OrderListQuery }
  | { ok: false; error: string };

const MAX_CURSOR_ID_LENGTH = 200;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 기본 50, 1~100으로 보정. 숫자가 아니면 기본값. */
export function clampOrderListLimit(raw: string | null): number {
  if (raw === null || raw.trim() === '') return ORDER_LIST_DEFAULT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return ORDER_LIST_DEFAULT_LIMIT;
  const truncated = Math.trunc(parsed);
  if (truncated < 1) return 1;
  if (truncated > ORDER_LIST_MAX_LIMIT) return ORDER_LIST_MAX_LIMIT;
  return truncated;
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** (created_at, id) 복합 키를 불투명 문자열로 인코딩한다. */
export function encodeOrderListCursor(cursor: OrderListCursor): string {
  return toBase64Url(JSON.stringify([cursor.createdAt, cursor.id]));
}

/** 형식이 어긋난 커서는 null. */
export function decodeOrderListCursor(raw: string): OrderListCursor | null {
  const json = fromBase64Url(raw);
  if (json === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [createdAt, id] = parsed;
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    return null;
  }
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_CURSOR_ID_LENGTH) {
    return null;
  }
  return { createdAt, id };
}

/** YYYY-MM-DD 형식이면서 실제 존재하는 날짜인지 확인한다. */
export function isValidOrderListDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return (
    date.getUTCFullYear() === Number(y) &&
    date.getUTCMonth() === Number(m) - 1 &&
    date.getUTCDate() === Number(d)
  );
}

function optionalParam(params: URLSearchParams, name: string): string | null {
  const value = params.get(name)?.trim();
  return value ? value : null;
}

export function parseOrderListQuery(params: URLSearchParams): OrderListQueryResult {
  const rawCursor = optionalParam(params, 'cursor');
  const cursor = rawCursor ? decodeOrderListCursor(rawCursor) : null;
  if (rawCursor && !cursor) {
    return { ok: false, error: 'cursor 형식이 올바르지 않습니다.' };
  }

  const from = optionalParam(params, 'from');
  const to = optionalParam(params, 'to');
  if (from && !isValidOrderListDate(from)) {
    return { ok: false, error: 'from은 YYYY-MM-DD 형식이어야 합니다.' };
  }
  if (to && !isValidOrderListDate(to)) {
    return { ok: false, error: 'to는 YYYY-MM-DD 형식이어야 합니다.' };
  }
  if (from && to && from > to) {
    return { ok: false, error: 'from은 to보다 늦을 수 없습니다.' };
  }

  const rawStatus = optionalParam(params, 'status');
  if (rawStatus && !(ORDER_STATUSES as readonly string[]).includes(rawStatus)) {
    return { ok: false, error: 'status 값이 올바르지 않습니다.' };
  }

  return {
    ok: true,
    value: {
      limit: clampOrderListLimit(params.get('limit')),
      cursor,
      from,
      to,
      shopId: optionalParam(params, 'shopId'),
      status: rawStatus as OrderStatus | null,
    },
  };
}
