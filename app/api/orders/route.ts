import { env } from 'cloudflare:workers';
import {
  decryptValue,
  encryptValue,
  errorResponse,
  assertServerEnvironment,
  extractPlateDigits,
  getAllowedShops,
  hasPermission,
  hashPii,
  hashPlateDigits,
  HttpError,
  maskName,
  maskPhone,
  maskPlate,
  ORGANIZATION_ID,
  requirePermission,
  SHOP_NAMES,
  type MotoworksEnv,
} from '@/lib/server/motoworks';
import {
  prepareVoiceDraftConsumption,
  prepareVoiceDraftConsumptionGuard,
  prepareVoiceOrderInsertGuard,
  type VoiceDraftConsumptionInput,
} from '@/lib/server/voice-drafts';
import {
  encodeOrderListCursor,
  parseOrderListQuery,
  isValidOrderListDate,
} from '@/lib/orders-pagination';

import { koreanBusinessDate } from '@/lib/business-date';

export const dynamic = 'force-dynamic';

const MAX_MONEY_AMOUNT = 100_000_000;
const MAX_ITEM_QUANTITY = 999;
const ORDER_CHILD_QUERY_CHUNK_SIZE = 75;
// 기간 필터 기준일: 정비일이 있으면 정비일, 없으면 생성 시각(ms)의 한국 시간 날짜
const ORDER_LIST_DATE_SQL =
  "COALESCE(so.approved_service_date, date(so.created_at / 1000, 'unixepoch', '+9 hours'))";

type VoiceDraftReference = {
  draftId: string;
  draftVersion: number;
};

type ExistingOrderRow = {
  id: string;
  status: string;
  total_amount: number;
  created_at: number;
  idempotency_fingerprint: string | null;
  source_voice_draft_id: string | null;
  source_voice_draft_version: number | null;
};

type ScopedVoiceDraftRow = {
  status: string;
  draft_version: number;
  expires_at: number;
};

class VoiceDraftHttpError extends HttpError {
  constructor(
    status: number,
    public code: string,
    message: string,
  ) {
    super(status, message);
  }
}

function voiceDraftErrorResponse(error: VoiceDraftHttpError) {
  return Response.json(
    { error: { code: error.code, message: error.message } },
    { status: error.status },
  );
}

function parseVoiceDraftReference(body: {
  voiceDraftId?: unknown;
  voiceDraftVersion?: unknown;
}): VoiceDraftReference | null {
  const hasId = body.voiceDraftId !== undefined;
  const hasVersion = body.voiceDraftVersion !== undefined;
  if (!hasId && !hasVersion) return null;
  if (
    !hasId ||
    !hasVersion ||
    typeof body.voiceDraftId !== 'string' ||
    !body.voiceDraftId.trim() ||
    body.voiceDraftId.length > 200 ||
    typeof body.voiceDraftVersion !== 'number' ||
    !Number.isSafeInteger(body.voiceDraftVersion) ||
    body.voiceDraftVersion <= 0
  ) {
    throw new VoiceDraftHttpError(
      400,
      'VOICE_DRAFT_REFERENCE_INVALID',
      '음성 Draft 참조가 올바르지 않습니다.',
    );
  }
  return {
    draftId: body.voiceDraftId.trim(),
    draftVersion: body.voiceDraftVersion,
  };
}

function existingOrderResponse(
  existing: ExistingOrderRow,
  idempotencyKey: string,
) {
  return Response.json(
    {
      ok: true,
      orderId: existing.id,
      status: existing.status,
      totalAmount: existing.total_amount,
      idempotencyKey,
      duplicate: true,
    },
    { status: 200 },
  );
}

function assertVoiceDraftState(
  draft: ScopedVoiceDraftRow | null,
  expectedVersion: number,
  now: number,
) {
  if (!draft || draft.status === 'discarded') {
    throw new VoiceDraftHttpError(
      404,
      'VOICE_DRAFT_NOT_FOUND',
      '음성 Draft를 찾을 수 없습니다.',
    );
  }
  if (draft.status === 'consumed') {
    throw new VoiceDraftHttpError(
      409,
      'VOICE_DRAFT_ALREADY_CONSUMED',
      '이미 사용된 음성 Draft입니다.',
    );
  }
  if (draft.status === 'expired' || draft.expires_at <= now) {
    throw new VoiceDraftHttpError(
      409,
      'VOICE_DRAFT_EXPIRED',
      '음성 Draft가 만료되었습니다.',
    );
  }
  if (draft.draft_version !== expectedVersion) {
    throw new VoiceDraftHttpError(
      409,
      'VOICE_DRAFT_STALE',
      '음성 Draft 버전이 최신 상태와 일치하지 않습니다.',
    );
  }
  if (draft.status !== 'review') {
    throw new VoiceDraftHttpError(
      404,
      'VOICE_DRAFT_NOT_FOUND',
      '음성 Draft를 찾을 수 없습니다.',
    );
  }
}

interface OrderItemRow {
  service_order_id: string;
  normalized_name: string | null;
  quantity: number;
  unit_price: number;
  amount: number;
}

interface OrderPaymentRow {
  service_order_id: string;
  method: string;
  amount: number;
  paid_at: number | null;
  note: string | null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function requireMoney(value: unknown, field: string): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_MONEY_AMOUNT) {
    throw new HttpError(
      400,
      `${field}은(는) 0~${MAX_MONEY_AMOUNT} 범위의 정수여야 합니다.`,
    );
  }
  return amount;
}

export async function GET(request: Request) {
  const runtime = env as unknown as MotoworksEnv;
  try {
    const user = await requirePermission(request, runtime, 'view');
    const url = new URL(request.url);
    const parsedQuery = parseOrderListQuery(url.searchParams);
    if (!parsedQuery.ok) {
      throw new HttpError(400, parsedQuery.error);
    }
    const query = parsedQuery.value;

    const allowedShops = getAllowedShops(user, 'view');
    if (allowedShops.length === 0) {
      return Response.json({ items: [], nextCursor: null });
    }

    // 지점 필터는 권한 검사를 통과한 지점 안에서만 적용된다 (권한 밖 shopId → 빈 결과)
    const targetShops = query.shopId
      ? allowedShops.filter((s) => s === query.shopId)
      : allowedShops;

    if (targetShops.length === 0) {
      return Response.json({ items: [], nextCursor: null });
    }

    const canViewPii = hasPermission(user, 'view_pii');
    const shopPlaceholders = targetShops.map(() => '?').join(',');

    const conditions = [
      'so.organization_id = ?',
      `so.shop_id IN (${shopPlaceholders})`,
    ];
    const conditionBinds: Array<string | number> = [ORGANIZATION_ID, ...targetShops];
    if (query.status) {
      conditions.push('so.status = ?');
      conditionBinds.push(query.status);
    }
    if (query.from) {
      conditions.push(`${ORDER_LIST_DATE_SQL} >= ?`);
      conditionBinds.push(query.from);
    }
    if (query.to) {
      conditions.push(`${ORDER_LIST_DATE_SQL} <= ?`);
      conditionBinds.push(query.to);
    }
    if (query.cursor) {
      conditions.push('(so.created_at < ? OR (so.created_at = ? AND so.id < ?))');
      conditionBinds.push(
        query.cursor.createdAt,
        query.cursor.createdAt,
        query.cursor.id,
      );
    }

    // limit + 1건을 읽어 다음 페이지 존재 여부를 판단한다
    const rows = await runtime.DB.prepare(
      `SELECT so.id, so.shop_id, s.name AS shop_name, so.approved_service_date,
              so.service_type, so.status, so.total_amount, so.created_at,
              c.name AS customer_name, c.phone_encrypted,
              v.model AS vehicle_model, v.plate_encrypted
         FROM service_orders so
         LEFT JOIN shops s ON s.id = so.shop_id
         LEFT JOIN customers c ON c.id = so.customer_id
         LEFT JOIN vehicles v ON v.id = so.vehicle_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY so.created_at DESC, so.id DESC
        LIMIT ?`,
    )
      .bind(...conditionBinds, query.limit + 1)
      .all<{
        id: string;
        shop_id: string;
        shop_name: string | null;
        approved_service_date: string;
        service_type: string;
        status: string;
        total_amount: number;
        created_at: number;
        customer_name: string | null;
        phone_encrypted: string | null;
        vehicle_model: string | null;
        plate_encrypted: string | null;
      }>();

    const hasMore = rows.results.length > query.limit;
    const pageRows = hasMore ? rows.results.slice(0, query.limit) : rows.results;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow
        ? encodeOrderListCursor({ createdAt: lastRow.created_at, id: lastRow.id })
        : null;

    const itemsByOrderId = new Map<string, Omit<OrderItemRow, 'service_order_id'>[]>();
    const paymentsByOrderId = new Map<
      string,
      Omit<OrderPaymentRow, 'service_order_id'>[]
    >();
    const orderIds = pageRows.map((row) => row.id);

    for (
      let offset = 0;
      offset < orderIds.length;
      offset += ORDER_CHILD_QUERY_CHUNK_SIZE
    ) {
      const orderIdChunk = orderIds.slice(
        offset,
        offset + ORDER_CHILD_QUERY_CHUNK_SIZE,
      );
      const orderPlaceholders = orderIdChunk.map(() => '?').join(',');

      const itemRows = await runtime.DB.prepare(
        `SELECT si.service_order_id, si.normalized_name, si.quantity,
                si.unit_price, si.amount
           FROM service_items si
           JOIN service_orders so
             ON so.id = si.service_order_id
            AND so.organization_id = si.organization_id
            AND so.shop_id = si.shop_id
          WHERE si.organization_id = ?
            AND si.shop_id IN (${shopPlaceholders})
            AND si.service_order_id IN (${orderPlaceholders})`,
      )
        .bind(ORGANIZATION_ID, ...targetShops, ...orderIdChunk)
        .all<OrderItemRow>();

      for (const { service_order_id: orderId, ...item } of itemRows.results) {
        const items = itemsByOrderId.get(orderId);
        if (items) {
          items.push(item);
        } else {
          itemsByOrderId.set(orderId, [item]);
        }
      }

      const paymentRows = await runtime.DB.prepare(
        `SELECT p.service_order_id, p.method, p.amount, p.paid_at, p.note
           FROM payments p
           JOIN service_orders so
             ON so.id = p.service_order_id
            AND so.organization_id = p.organization_id
            AND so.shop_id = p.shop_id
          WHERE p.organization_id = ?
            AND p.shop_id IN (${shopPlaceholders})
            AND p.service_order_id IN (${orderPlaceholders})`,
      )
        .bind(ORGANIZATION_ID, ...targetShops, ...orderIdChunk)
        .all<OrderPaymentRow>();

      for (const { service_order_id: orderId, ...payment } of paymentRows.results) {
        const payments = paymentsByOrderId.get(orderId);
        if (payments) {
          payments.push(payment);
        } else {
          paymentsByOrderId.set(orderId, [payment]);
        }
      }
    }

    const orderRecords = await Promise.all(
      pageRows.map(async (row) => {
        let customerName = row.customer_name || '고객 미확인';
        if (row.customer_name && row.customer_name.startsWith('v1:') && runtime.DATA_ENCRYPTION_KEY) {
          customerName = await decryptValue(row.customer_name, runtime.DATA_ENCRYPTION_KEY);
        }
        let phone = '';
        let plate = '';

        if (row.phone_encrypted && runtime.DATA_ENCRYPTION_KEY) {
          phone = await decryptValue(
            row.phone_encrypted,
            runtime.DATA_ENCRYPTION_KEY,
          );
        }
        if (row.plate_encrypted && runtime.DATA_ENCRYPTION_KEY) {
          plate = await decryptValue(
            row.plate_encrypted,
            runtime.DATA_ENCRYPTION_KEY,
          );
        }

        if (!canViewPii) {
          customerName = maskName(customerName);
          phone = maskPhone(phone);
          plate = maskPlate(plate);
        }

        return {
          id: row.id,
          shopId: row.shop_id,
          shopName: row.shop_name || SHOP_NAMES[row.shop_id] || '센터 확인',
          serviceDate: row.approved_service_date,
          serviceType: row.service_type,
          status: row.status,
          totalAmount: row.total_amount,
          customerName,
          phone,
          vehicleModel: row.vehicle_model || '차종 미확인',
          plate,
          createdAt: row.created_at,
          items: itemsByOrderId.get(row.id) ?? [],
          payments: paymentsByOrderId.get(row.id) ?? [],
        };
      }),
    );

    return Response.json({
      items: orderRecords,
      nextCursor,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  const runtime = env as unknown as MotoworksEnv;
  try {
    assertServerEnvironment(runtime);
    const body = (await request.json()) as {
      idempotencyKey?: string;
      shopId?: string;
      serviceDate?: string;
      serviceType?: 'personal' | 'rental' | 'lease';
      vehicleId?: string;
      customerId?: string;
      plateText?: string;
      vehicleModel?: string;
      customerName?: string;
      phone?: string;
      items?: Array<{
        name: string;
        quantity?: number;
        unitPrice?: number;
        amount: number;
      }>;
      paymentMethod?: 'card' | 'cash' | 'transfer';
      paymentAmount?: number;
      paymentNote?: string;
      requestImmediateApproval?: boolean;
      voiceDraftId?: unknown;
      voiceDraftVersion?: unknown;
    };

    // 1. 멱등성 키 필수 검증
    const idempotencyKey = body.idempotencyKey?.trim();
    if (!idempotencyKey) {
      throw new HttpError(400, 'idempotencyKey는 필수입니다.');
    }

    const shopId = body.shopId?.trim();
    if (!shopId) {
      throw new HttpError(400, 'shopId는 필수입니다.');
    }

    // 2. 권한 검증 (해당 지점 등록 권한)
    const user = await requirePermission(request, runtime, 'upload', shopId);
    const voiceDraftReference = parseVoiceDraftReference(body);
    if (voiceDraftReference && !body.vehicleId?.trim()) {
      throw new VoiceDraftHttpError(
        400,
        'VOICE_DRAFT_VEHICLE_REQUIRED',
        '음성 Draft 주문은 기존 차량 선택이 필요합니다.',
      );
    }

    // 3. PII 마스킹 차단 검증 (고객명, 연락처, 번호판 필드에만 한정)
    const piiFieldsToCheck = [
      { name: '고객명', val: body.customerName },
      { name: '연락처', val: body.phone },
      { name: '차량 번호판', val: body.plateText },
    ];
    for (const field of piiFieldsToCheck) {
      if (typeof field.val === 'string' && field.val.includes('*')) {
        throw new HttpError(
          400,
          `마스킹된 ${field.name}(*)은 저장할 수 없습니다. 기존 ID를 사용하거나 원본 정보를 입력하세요.`,
        );
      }
    }

    if (body.serviceDate !== undefined && typeof body.serviceDate !== 'string') {
      throw new HttpError(400, 'serviceDate는 YYYY-MM-DD 형식이어야 합니다.');
    }
    const serviceDate = body.serviceDate?.trim() || koreanBusinessDate();
    if (!isValidOrderListDate(serviceDate)) {
      throw new HttpError(400, 'serviceDate는 실제 존재하는 YYYY-MM-DD 날짜여야 합니다.');
    }
    const serviceType = body.serviceType === undefined ? 'personal' : body.serviceType;
    if (!['personal', 'rental', 'lease'].includes(serviceType)) {
      throw new HttpError(400, 'serviceType이 유효하지 않습니다.');
    }
    const paymentMethod = body.paymentMethod === undefined ? 'card' : body.paymentMethod;
    if (!['card', 'cash', 'transfer'].includes(paymentMethod)) {
      throw new HttpError(400, 'paymentMethod는 card, cash, transfer 중 하나여야 합니다.');
    }

    // 작업 항목 검증
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0) {
      throw new HttpError(400, '최소 1개 이상의 정비 항목(items)이 필요합니다.');
    }

    const items = rawItems.map((item, index) => {
      const name = (item.name || '').trim();
      if (!name || name.length > 200) {
        throw new HttpError(400, `items[${index}].name은 1~200자여야 합니다.`);
      }
      const quantity = item.quantity === undefined ? 1 : Number(item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_ITEM_QUANTITY) {
        throw new HttpError(400, `items[${index}].quantity가 유효하지 않습니다.`);
      }
      const amount = requireMoney(item.amount, `items[${index}].amount`);
      const unitPrice = requireMoney(
        item.unitPrice === undefined ? amount / quantity : item.unitPrice,
        `items[${index}].unitPrice`,
      );
      if (amount !== Math.round(quantity * unitPrice)) {
        throw new HttpError(
          400,
          `items[${index}].amount는 quantity × unitPrice와 일치해야 합니다.`,
        );
      }
      return { name, quantity, unitPrice, amount };
    });

    const totalAmount = items.reduce((sum, it) => sum + it.amount, 0);

    // 승인 상태 결정: requestImmediateApproval 요청이고 review_decide 권한이 있을 때만 approved
    const canDecide = hasPermission(user, 'review_decide', shopId);
    const isApproved = Boolean(body.requestImmediateApproval && canDecide);
    const status = isApproved ? 'approved' : 'review';
    const now = Date.now();
    const approvedBy = isApproved ? user.id : null;
    const approvedAt = isApproved ? now : null;

    const encryptionKey =
      runtime.DATA_ENCRYPTION_KEY ||
      process.env.DATA_ENCRYPTION_KEY ||
      (process.env.NODE_ENV === 'test'
        ? 'motoworks-test-encryption-key-32chars!'
        : null);
    if (!encryptionKey) {
      throw new HttpError(503, '서버 개인정보 암호화 설정이 누락되었습니다.');
    }

    // 4. 기존 엔터티는 조직뿐 아니라 요청 지점 및 차량-고객 관계까지 검증한다.
    let customerId = body.customerId?.trim() || null;
    let shouldInsertCustomer = false;
    let customerNameEncrypted: string | null = null;
    let phoneEncrypted: string | null = null;

    let vehicleId = body.vehicleId?.trim() || null;
    let shouldInsertVehicle = false;
    let plateEncrypted: string | null = null;
    let plateHash: string | null = null;
    let plateDigitsHash: string | null = null;
    const vehicleModel = body.vehicleModel?.trim() || '차종 미확인';

    if (vehicleId) {
      const existingVehicle = await runtime.DB.prepare(
        `SELECT id, customer_id FROM vehicles
          WHERE id = ?1 AND organization_id = ?2 AND shop_id = ?3`,
      )
        .bind(vehicleId, ORGANIZATION_ID, shopId)
        .first<{ id: string; customer_id: string | null }>();
      if (!existingVehicle) {
        throw new HttpError(404, '지정된 차량을 찾을 수 없습니다.');
      }
      if (customerId && existingVehicle.customer_id !== customerId) {
        throw new HttpError(409, '차량과 고객의 연결 정보가 일치하지 않습니다.');
      }
      customerId = existingVehicle.customer_id;
    } else {
      const rawPlate = body.plateText?.trim() || '';
      if (!rawPlate) {
        throw new HttpError(400, '새 차량 등록 시 차량 번호판(plateText)은 필수입니다.');
      }

      plateHash = await hashPii(rawPlate);

      // 이미 같은 번호판의 차량이 해당 지점에 있는지 확인
      const existingByHash = await runtime.DB.prepare(
        `SELECT id, customer_id FROM vehicles
          WHERE organization_id = ?1 AND shop_id = ?2 AND plate_hash = ?3 LIMIT 1`,
      )
        .bind(ORGANIZATION_ID, shopId, plateHash)
        .first<{ id: string; customer_id: string | null }>();

      if (existingByHash) {
        vehicleId = existingByHash.id;
        if (customerId && existingByHash.customer_id !== customerId) {
          throw new HttpError(409, '차량과 고객의 연결 정보가 일치하지 않습니다.');
        }
        customerId = existingByHash.customer_id;
      } else {
        vehicleId = `veh:${crypto.randomUUID()}`;
        shouldInsertVehicle = true;
        plateEncrypted = await encryptValue(rawPlate, encryptionKey);
        const digits = extractPlateDigits(rawPlate);
        const secret = runtime.PLATE_HASH_SECRET || process.env.PLATE_HASH_SECRET;
        plateDigitsHash =
          digits && secret ? await hashPlateDigits(digits, secret) : null;
      }
    }

    if (customerId) {
      const existingCustomer = await runtime.DB.prepare(
        `SELECT id FROM customers
          WHERE id = ?1 AND organization_id = ?2 AND shop_id = ?3 AND status = 'active'`,
      )
        .bind(customerId, ORGANIZATION_ID, shopId)
        .first<{ id: string }>();
      if (!existingCustomer) {
        throw new HttpError(404, '지정된 고객을 찾을 수 없습니다.');
      }
    } else {
      customerId = `cust:${crypto.randomUUID()}`;
      shouldInsertCustomer = true;
      const rawCustomerName = body.customerName?.trim() || '현장 수기접수 고객';
      customerNameEncrypted = await encryptValue(rawCustomerName, encryptionKey);
      if (body.phone?.trim()) {
        phoneEncrypted = await encryptValue(body.phone.trim(), encryptionKey);
      }
    }

    const paymentAmount = requireMoney(
      body.paymentAmount === undefined ? totalAmount : body.paymentAmount,
      'paymentAmount',
    );
    if (paymentAmount > totalAmount) {
      throw new HttpError(400, 'paymentAmount는 주문 합계를 초과할 수 없습니다.');
    }

    const idempotencyPayload = JSON.stringify({
      shopId,
      serviceDate,
      serviceType,
      vehicleRef: body.vehicleId?.trim()
        ? { vehicleId: body.vehicleId.trim() }
        : {
            plateText: body.plateText?.trim() || '',
            vehicleModel: body.vehicleModel?.trim() || '차종 미확인',
          },
      customerRef: body.customerId?.trim()
        ? { customerId: body.customerId.trim() }
        : body.vehicleId?.trim()
          ? { fromVehicle: true }
          : {
              customerName: body.customerName?.trim() || '현장 수기접수 고객',
              phone: body.phone?.trim() || '',
            },
      items,
      paymentMethod,
      paymentAmount,
      paymentNote: body.paymentNote?.trim() || null,
      requestImmediateApproval: isApproved,
      voiceDraftId: voiceDraftReference?.draftId ?? null,
      voiceDraftVersion: voiceDraftReference?.draftVersion ?? null,
    });

    // payload에 원문 번호판·고객명·전화번호가 포함되므로 평문 SHA-256은 탐색공간이
    // 좁은 값에 대해 역산 가능하다. assertServerEnvironment(위)가 PLATE_HASH_SECRET을
    // 이미 보장하므로 서버 시크릿 기반 HMAC으로 계산한다. (가드 10)
    const idempotencyFingerprint = await hashPlateDigits(
      idempotencyPayload,
      runtime.PLATE_HASH_SECRET || process.env.PLATE_HASH_SECRET || '',
    );

    const findExistingOrder = () =>
      runtime.DB.prepare(
        `SELECT id, status, total_amount, created_at, idempotency_fingerprint,
                source_voice_draft_id, source_voice_draft_version
           FROM service_orders
          WHERE organization_id = ?1 AND shop_id = ?2 AND idempotency_key = ?3`,
      )
        .bind(ORGANIZATION_ID, shopId, idempotencyKey)
        .first<ExistingOrderRow>();

    const assertMatchingIdempotency = async (existing: ExistingOrderRow) => {
      let fingerprintMatches =
        existing.idempotency_fingerprint === idempotencyFingerprint ||
        (!voiceDraftReference && existing.idempotency_fingerprint === null);
      // HMAC 전환(가드 10) 이전에 평문 SHA-256으로 저장된 행과의 재시도 호환.
      // 신규 저장은 항상 HMAC이며, 이 비교는 불일치한 기존 행이 있을 때만 수행한다.
      // 전환 배포 이전 주문이 재시도 창을 모두 벗어나면 이 분기를 제거할 수 있다.
      if (!fingerprintMatches && existing.idempotency_fingerprint !== null) {
        fingerprintMatches =
          existing.idempotency_fingerprint ===
          (await sha256Hex(idempotencyPayload));
      }
      const voiceReferenceMatches = voiceDraftReference
        ? existing.source_voice_draft_id === voiceDraftReference.draftId &&
          existing.source_voice_draft_version === voiceDraftReference.draftVersion
        : existing.source_voice_draft_id === null;
      if (!fingerprintMatches || !voiceReferenceMatches) {
        throw new HttpError(
          409,
          '동일한 idempotencyKey가 다른 요청 내용에 사용되었습니다.',
        );
      }
    };

    const existingBeforeWrite = await findExistingOrder();
    if (existingBeforeWrite) {
      await assertMatchingIdempotency(existingBeforeWrite);
      return existingOrderResponse(existingBeforeWrite, idempotencyKey);
    }

    const findScopedVoiceDraft = (reference: VoiceDraftReference) =>
      runtime.DB.prepare(
        `SELECT status, draft_version, expires_at
           FROM voice_work_order_drafts
          WHERE id = ?1
            AND organization_id = ?2
            AND shop_id = ?3
            AND vehicle_id = ?4
            AND created_by = ?5`,
      )
        .bind(
          reference.draftId,
          ORGANIZATION_ID,
          shopId,
          vehicleId,
          user.id,
        )
        .first<ScopedVoiceDraftRow>();

    if (voiceDraftReference) {
      assertVoiceDraftState(
        await findScopedVoiceDraft(voiceDraftReference),
        voiceDraftReference.draftVersion,
        now,
      );
    }

    // 5. PK 사전 생성
    const orderId = `order:${crypto.randomUUID()}`;
    const paymentId = `pay:${crypto.randomUUID()}`;
    const auditId = `audit:${crypto.randomUUID()}`;
    const itemIds = items.map(() => `item:${crypto.randomUUID()}`);

    // 6. 단일 D1 batch 쿼리 구성
    const batchQueries: D1PreparedStatement[] = [];

    if (shouldInsertCustomer) {
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO customers
             (id, organization_id, shop_id, name, phone_encrypted, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?6)`,
        ).bind(customerId, ORGANIZATION_ID, shopId, customerNameEncrypted, phoneEncrypted, now),
      );
    }

    if (shouldInsertVehicle) {
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO vehicles
             (id, organization_id, shop_id, customer_id, plate_encrypted, plate_hash, plate_digits_hash, model, certainty, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'confirmed', ?9, ?9)`,
        ).bind(
          vehicleId,
          ORGANIZATION_ID,
          shopId,
          customerId,
          plateEncrypted,
          plateHash,
          plateDigitsHash,
          vehicleModel,
          now,
        ),
      );
    }

    let voiceConsumptionInput: VoiceDraftConsumptionInput | null = null;
    if (voiceDraftReference) {
      voiceConsumptionInput = {
        draftId: voiceDraftReference.draftId,
        expectedVersion: voiceDraftReference.draftVersion,
        organizationId: ORGANIZATION_ID,
        shopId,
        vehicleId: vehicleId!,
        actorUserId: user.id,
        orderId,
        now,
      };
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO service_orders
             (id, organization_id, shop_id, customer_id, vehicle_id,
              approved_service_date, shop_certainty, service_type, status,
              total_amount, approved_by, approved_at, idempotency_key,
              idempotency_fingerprint, source_voice_draft_id,
              source_voice_draft_version, created_at, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'confirmed', ?7, ?8, ?9, ?10,
                  ?11, ?12, ?13, ?14, ?15, ?16, ?16
             FROM voice_work_order_drafts
            WHERE id = ?14
              AND organization_id = ?2
              AND shop_id = ?3
              AND vehicle_id = ?5
              AND created_by = ?17
              AND status = 'review'
              AND draft_version = ?15
              AND expires_at > ?16`,
        ).bind(
          orderId,
          ORGANIZATION_ID,
          shopId,
          customerId,
          vehicleId,
          serviceDate,
          serviceType,
          status,
          totalAmount,
          approvedBy,
          approvedAt,
          idempotencyKey,
          idempotencyFingerprint,
          voiceDraftReference.draftId,
          voiceDraftReference.draftVersion,
          now,
          user.id,
        ),
        prepareVoiceOrderInsertGuard(runtime.DB, voiceConsumptionInput),
      );
    } else {
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO service_orders
             (id, organization_id, shop_id, customer_id, vehicle_id, approved_service_date, shop_certainty, service_type, status, total_amount, approved_by, approved_at, idempotency_key, idempotency_fingerprint, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'confirmed', ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)`,
        ).bind(
          orderId,
          ORGANIZATION_ID,
          shopId,
          customerId,
          vehicleId,
          serviceDate,
          serviceType,
          status,
          totalAmount,
          approvedBy,
          approvedAt,
          idempotencyKey,
          idempotencyFingerprint,
          now,
        ),
      );
    }

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO service_items
             (id, organization_id, shop_id, service_order_id, normalized_name, quantity, unit_price, amount, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
        ).bind(
          itemIds[i],
          ORGANIZATION_ID,
          shopId,
          orderId,
          it.name,
          it.quantity,
          it.unitPrice,
          it.amount,
          now,
        ),
      );
    }

    batchQueries.push(
      runtime.DB.prepare(
        `INSERT INTO payments
           (id, organization_id, shop_id, service_order_id, method, amount, paid_at, note, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
      ).bind(
        paymentId,
        ORGANIZATION_ID,
        shopId,
        orderId,
        paymentMethod,
        paymentAmount,
        now,
        body.paymentNote || null,
        now,
      ),
    );

    batchQueries.push(
      runtime.DB.prepare(
        `INSERT INTO audit_logs
           (id, organization_id, shop_id, actor_user_id, action, entity_type, entity_id, after_json, user_agent, created_at)
          VALUES (?1, ?2, ?3, ?4, ?5, 'service_order', ?6, ?7, ?8, ?9)`,
      ).bind(
        auditId,
        ORGANIZATION_ID,
        shopId,
        user.id,
        voiceDraftReference ? 'order.voice_created' : 'order.manual_created',
        orderId,
        JSON.stringify({
          orderId,
          idempotencyKey,
          status,
          totalAmount,
          itemCount: items.length,
          vehicleId,
          customerId,
          ...(voiceDraftReference
            ? {
                voiceDraftId: voiceDraftReference.draftId,
                voiceDraftVersion: voiceDraftReference.draftVersion,
              }
            : {}),
        }),
        request.headers.get('user-agent'),
        now,
      ),
    );

    if (voiceConsumptionInput) {
      batchQueries.push(
        prepareVoiceDraftConsumption(runtime.DB, voiceConsumptionInput),
        prepareVoiceDraftConsumptionGuard(runtime.DB, voiceConsumptionInput),
      );
    }

    // 7. 멱등성 방어: batch를 먼저 실행하고, UNIQUE 제약 위반 에러를 catch
    try {
      await runtime.DB.batch(batchQueries);
    } catch (err: unknown) {
      // 에러 문자열에 의존하지 않고, 먼저 동일 idempotency 요청의 완료 여부를 확인한다.
      const existing = await findExistingOrder();
      if (existing) {
        await assertMatchingIdempotency(existing);
        return existingOrderResponse(existing, idempotencyKey);
      }
      if (voiceDraftReference) {
        assertVoiceDraftState(
          await findScopedVoiceDraft(voiceDraftReference),
          voiceDraftReference.draftVersion,
          now,
        );
        throw new HttpError(500, '음성 Draft 주문을 안전하게 저장하지 못했습니다.');
      }
      throw err;
    }

    return Response.json(
      {
        ok: true,
        orderId,
        status,
        totalAmount,
        idempotencyKey,
        duplicate: false,
      },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof VoiceDraftHttpError) {
      return voiceDraftErrorResponse(error);
    }
    return errorResponse(error);
  }
}
