import { env } from 'cloudflare:workers';
import * as XLSX from 'xlsx';
import {
  assertServerEnvironment,
  decryptValue,
  encryptValue,
  errorResponse,
  extractPlateDigits,
  getAllowedShops,
  hasPermission,
  hashPii,
  hashPlateDigits,
  HttpError,
  maskName,
  ORGANIZATION_ID,
  requirePermission,
  SHOP_NAMES,
  type MotoworksEnv,
} from '@/lib/server/motoworks';
import {
  buildLegacyWorkbook,
  inspectLegacyWorkbook,
  parseLegacyOrderRows,
  type ParsedExcelOrderRow,
} from '@/lib/excel';
import { MAX_APPROVED_AMOUNT, type ReviewDocument } from '@/lib/domain';

export const dynamic = 'force-dynamic';

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export async function GET(request: Request) {
  const runtime = env as unknown as MotoworksEnv;
  try {
    const user = await requirePermission(request, runtime, 'excel_export');
    const allowedShops = getAllowedShops(user, 'excel_export');
    if (allowedShops.length === 0) {
      return Response.json({ error: '엑셀 내보내기 권한이 없습니다.' }, { status: 403 });
    }

    const shopPlaceholders = allowedShops.map(() => '?').join(',');
    const rows = await runtime.DB.prepare(
      `SELECT so.id, so.shop_id, s.name AS shop_name, so.approved_service_date,
              so.service_type, so.total_amount,
              c.name AS customer_name,
              v.model AS vehicle_model
         FROM service_orders so
         LEFT JOIN shops s ON s.id = so.shop_id
         LEFT JOIN customers c ON c.id = so.customer_id
         LEFT JOIN vehicles v ON v.id = so.vehicle_id
        WHERE so.organization_id = ? AND so.status = 'approved' AND so.shop_id IN (${shopPlaceholders})
        ORDER BY so.created_at DESC`,
    )
      .bind(ORGANIZATION_ID, ...allowedShops)
      .all<{
        id: string;
        shop_id: string;
        shop_name: string | null;
        approved_service_date: string;
        service_type: string;
        total_amount: number;
        customer_name: string | null;
        vehicle_model: string | null;
      }>();

    const canViewPii = hasPermission(user, 'view_pii');
    const docs: ReviewDocument[] = await Promise.all(
      rows.results.map(async (r) => {
        let customerName = r.customer_name || '고객 미확인';
        if (r.customer_name && r.customer_name.startsWith('v1:') && runtime.DATA_ENCRYPTION_KEY) {
          customerName = await decryptValue(r.customer_name, runtime.DATA_ENCRYPTION_KEY);
        }
        if (!canViewPii) {
          customerName = maskName(customerName);
        }
        return {
          id: r.id,
          fileName: '정비내역서.jpg',
          shopName: r.shop_name || SHOP_NAMES[r.shop_id] || '센터 확인',
          shopCertainty: 'confirmed',
          customerName,
          vehicleLabel: r.vehicle_model || '차종 미확인',
          amount: r.total_amount,
          status: 'approved',
          sourceAvailable: true,
          duplicateCandidate: false,
          fields: [
            {
              id: `${r.id}-date`,
              key: 'service_date',
              label: '정비일',
              rawValue: r.approved_service_date,
              normalizedValue: r.approved_service_date,
              confidence: 1,
              boundingBox: { x: 0, y: 0, width: 0, height: 0 },
              validationStatus: 'valid',
            },
            {
              id: `${r.id}-item`,
              key: 'service_item',
              label: '작업 항목',
              rawValue: '정비 작업',
              normalizedValue: '정비 작업',
              confidence: 1,
              boundingBox: { x: 0, y: 0, width: 0, height: 0 },
              validationStatus: 'valid',
            },
          ],
        };
      }),
    );

    const workbook = buildLegacyWorkbook(docs);
    const buffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' });

    return new Response(buffer, {
      headers: {
        'Content-Type':
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="motoworks_export.xlsx"',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  const runtime = env as unknown as MotoworksEnv;
  try {
    const user = await requirePermission(request, runtime, 'excel_import');
    const form = await request.formData();
    const file = form.get('file');

    if (!file || !(file instanceof File)) {
      return Response.json({ error: '엑셀 파일을 선택하세요.' }, { status: 400 });
    }

    const mode = (form.get('mode') || (form.get('commit') === 'true' ? 'commit' : 'preview')) as string;
    const requestedShopId = (form.get('shopId') as string | null)?.trim() || null;

    const allowedShops = getAllowedShops(user, 'excel_import');
    if (allowedShops.length === 0) {
      return Response.json({ error: '엑셀 가져오기 권한이 없습니다.' }, { status: 403 });
    }

    const defaultShopId = requestedShopId && allowedShops.includes(requestedShopId)
      ? requestedShopId
      : allowedShops[0];

    const bytes = await file.arrayBuffer();

    if (mode !== 'commit') {
      const result = inspectLegacyWorkbook(bytes);
      return Response.json({
        fileName: file.name,
        ...result,
        verified: false,
        message: '기존 엑셀 구조 검사 완료. 미리보기 상태이며 기존 데이터를 덮어쓰지 않습니다.',
      });
    }

    // ==========================================
    // Commit Mode: 실제 DB 적재 로직
    // ==========================================
    assertServerEnvironment(runtime);
    const encryptionKey = runtime.DATA_ENCRYPTION_KEY || process.env.DATA_ENCRYPTION_KEY || '';
    const plateSecret = runtime.PLATE_HASH_SECRET || process.env.PLATE_HASH_SECRET || '';

    const { rows: parsedRows } = parseLegacyOrderRows(bytes);

    if (parsedRows.length === 0) {
      return Response.json({
        mode: 'commit',
        fileName: file.name,
        totalRows: 0,
        insertedCount: 0,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        message: '가져올 정비내역 데이터가 없습니다.',
      });
    }

    let insertedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    const errors: Array<{ row: number; error: string }> = [];

    // 1단계: 행별 데이터 검증 및 유효 행 선별
    const validRows: Array<{
      row: ParsedExcelOrderRow;
      shopId: string;
      idempotencyKey: string;
      cleanPlate: string;
      plateHash: string;
      plateDigitsHash: string | null;
    }> = [];

    for (const row of parsedRows) {
      // 금액 검증 (음수 및 MAX_APPROVED_AMOUNT 초과 거부)
      if (row.amount < 0 || row.amount > MAX_APPROVED_AMOUNT) {
        errorCount++;
        errors.push({
          row: row.rowNumber,
          error: `유효하지 않은 금액 (${row.amount.toLocaleString('ko-KR')}원): 0~${MAX_APPROVED_AMOUNT.toLocaleString('ko-KR')}원 범위여야 합니다.`,
        });
        continue;
      }

      // 지점 매핑
      let targetShopId = defaultShopId;
      if (row.shopName) {
        const found = Object.entries(SHOP_NAMES).find(
          ([id, name]) =>
            name.includes(row.shopName!) ||
            row.shopName!.includes(name) ||
            id.toLowerCase() === row.shopName!.toLowerCase(),
        );
        if (found) targetShopId = found[0];
      }

      if (!allowedShops.includes(targetShopId)) {
        errorCount++;
        errors.push({
          row: row.rowNumber,
          error: `지점(${targetShopId})에 대한 가져오기 권한이 없습니다.`,
        });
        continue;
      }

      const cleanPlate = row.plateText.replace(/\s+/g, '');
      const plateHash = cleanPlate ? await hashPii(cleanPlate) : '';
      const digits = cleanPlate ? extractPlateDigits(cleanPlate) : '';
      const plateDigitsHash = digits && plateSecret ? await hashPlateDigits(digits, plateSecret) : null;

      // 결정론적 고유 키 (지점 + 정비일 + 차량식별 + 금액 + 작업명 + 행/원문주문번호)
      const rawIdentity = row.rawOrderNumber
        ? `${targetShopId}:${row.rawOrderNumber}`
        : `${targetShopId}:${row.serviceDate}:${cleanPlate || row.customerName}:${row.amount}:${row.serviceItemName}`;
      const idempotencyKey = `excel:${await sha256Hex(rawIdentity)}`;

      validRows.push({
        row,
        shopId: targetShopId,
        idempotencyKey,
        cleanPlate,
        plateHash,
        plateDigitsHash,
      });
    }

    if (validRows.length === 0) {
      return Response.json({
        mode: 'commit',
        fileName: file.name,
        totalRows: parsedRows.length,
        insertedCount: 0,
        skippedCount: 0,
        errorCount,
        errors,
        message: '유효한 정비 데이터가 없어 적재를 진행하지 않았습니다.',
      });
    }

    // 2단계: 기존 idempotency_key 일괄 조회하여 중복 건 스킵
    const uniqueKeys = Array.from(new Set(validRows.map((r) => r.idempotencyKey)));
    const existingKeySet = new Set<string>();

    const KEY_QUERY_CHUNK = 50;
    for (let i = 0; i < uniqueKeys.length; i += KEY_QUERY_CHUNK) {
      const chunk = uniqueKeys.slice(i, i + KEY_QUERY_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const existing = await runtime.DB.prepare(
        `SELECT idempotency_key FROM service_orders
          WHERE organization_id = ? AND idempotency_key IN (${placeholders})`,
      )
        .bind(ORGANIZATION_ID, ...chunk)
        .all<{ idempotency_key: string }>();

      for (const row of existing.results) {
        if (row.idempotency_key) existingKeySet.add(row.idempotency_key);
      }
    }

    // 3단계: 신규 적재할 행과 차량/고객 캐시 구성
    const rowsToInsert = validRows.filter((r) => {
      if (existingKeySet.has(r.idempotencyKey)) {
        skippedCount++;
        return false;
      }
      return true;
    });

    // 지점별 기존 차량 조회 캐시: (shopId:plateHash) -> { vehicleId, customerId }
    const vehicleCache = new Map<string, { vehicleId: string; customerId: string | null }>();
    const platesToLookup = rowsToInsert
      .filter((r) => r.plateHash)
      .map((r) => ({ shopId: r.shopId, hash: r.plateHash }));

    const uniquePlateLookups = Array.from(
      new Map(platesToLookup.map((p) => [`${p.shopId}:${p.hash}`, p])).values(),
    );

    for (let i = 0; i < uniquePlateLookups.length; i += KEY_QUERY_CHUNK) {
      const chunk = uniquePlateLookups.slice(i, i + KEY_QUERY_CHUNK);
      for (const item of chunk) {
        const found = await runtime.DB.prepare(
          `SELECT id, customer_id FROM vehicles
            WHERE organization_id = ? AND shop_id = ? AND plate_hash = ? LIMIT 1`,
        )
          .bind(ORGANIZATION_ID, item.shopId, item.hash)
          .first<{ id: string; customer_id: string | null }>();

        if (found) {
          vehicleCache.set(`${item.shopId}:${item.hash}`, {
            vehicleId: found.id,
            customerId: found.customer_id,
          });
        }
      }
    }

    // 4단계: D1 batch Statement 생성
    const statements: D1PreparedStatement[] = [];
    const now = Date.now();

    for (const { row, shopId, idempotencyKey, cleanPlate, plateHash, plateDigitsHash } of rowsToInsert) {
      const cacheKey = plateHash ? `${shopId}:${plateHash}` : null;
      let existingVehicle = cacheKey ? vehicleCache.get(cacheKey) : null;

      let vehicleId = existingVehicle ? existingVehicle.vehicleId : null;
      let customerId = existingVehicle ? existingVehicle.customerId : null;

      // 고객 생성 필요 여부
      if (!customerId) {
        customerId = `cust:${crypto.randomUUID()}`;
        const customerNameEncrypted = await encryptValue(row.customerName, encryptionKey);
        statements.push(
          runtime.DB.prepare(
            `INSERT INTO customers
              (id, organization_id, shop_id, name, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?5)`,
          ).bind(customerId, ORGANIZATION_ID, shopId, customerNameEncrypted, now),
        );
      }

      // 차량 생성 필요 여부
      if (!vehicleId) {
        vehicleId = `veh:${crypto.randomUUID()}`;
        const plateEncrypted = cleanPlate ? await encryptValue(cleanPlate, encryptionKey) : null;
        statements.push(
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
            plateHash || null,
            plateDigitsHash,
            row.vehicleModel,
            now,
          ),
        );
        if (cacheKey) {
          vehicleCache.set(cacheKey, { vehicleId, customerId });
        }
      }

      // service_orders
      const orderId = `order:${crypto.randomUUID()}`;
      const serviceType = row.isRental ? 'rental' : 'personal';
      const status = 'approved';

      statements.push(
        runtime.DB.prepare(
          `INSERT INTO service_orders
            (id, organization_id, shop_id, customer_id, vehicle_id,
             approved_service_date, shop_certainty, service_type, status,
             total_amount, approved_by, approved_at, idempotency_key, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'confirmed', ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)`,
        ).bind(
          orderId,
          ORGANIZATION_ID,
          shopId,
          customerId,
          vehicleId,
          row.serviceDate,
          serviceType,
          status,
          row.amount,
          user.id,
          now,
          idempotencyKey,
          now,
        ),
      );

      // service_items
      const itemId = `item:${crypto.randomUUID()}`;
      statements.push(
        runtime.DB.prepare(
          `INSERT INTO service_items
            (id, organization_id, shop_id, service_order_id, normalized_name, quantity, unit_price, amount, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6, ?7, ?7)`,
        ).bind(
          itemId,
          ORGANIZATION_ID,
          shopId,
          orderId,
          row.serviceItemName,
          row.amount,
          now,
        ),
      );

      // payments
      const paymentId = `pay:${crypto.randomUUID()}`;
      const payMethod = row.isRental ? 'rental_billing' : 'card';
      statements.push(
        runtime.DB.prepare(
          `INSERT INTO payments
            (id, organization_id, shop_id, service_order_id, method, amount, paid_at, note, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '엑셀 가져오기 적재', ?8, ?8)`,
        ).bind(
          paymentId,
          ORGANIZATION_ID,
          shopId,
          orderId,
          payMethod,
          row.amount,
          now,
          now,
        ),
      );

      // receivables (렌트·리스이거나 금액 0원인 경우)
      if (row.isRental) {
        const receivableId = `recv:${crypto.randomUUID()}`;
        statements.push(
          runtime.DB.prepare(
            `INSERT INTO receivables
              (id, organization_id, shop_id, service_order_id, base_price, customer_paid_amount, billed_amount, received_amount, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, 0, ?6, ?6)`,
          ).bind(
            receivableId,
            ORGANIZATION_ID,
            shopId,
            orderId,
            row.amount,
            now,
          ),
        );
      }

      insertedCount++;
    }

    // 5단계: D1 배치 원자적 청크 분할 실행 (50~100개 Statement 단위)
    const D1_BATCH_CHUNK = 80;
    for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK) {
      const chunk = statements.slice(i, i + D1_BATCH_CHUNK);
      await runtime.DB.batch(chunk);
    }

    // 6단계: audit_logs 기록
    if (insertedCount > 0 || skippedCount > 0) {
      const auditId = `audit:${crypto.randomUUID()}`;
      await runtime.DB.prepare(
        `INSERT INTO audit_logs
          (id, organization_id, shop_id, actor_user_id, action, entity_type, entity_id, after_json, user_agent, created_at)
         VALUES (?1, ?2, ?3, ?4, 'excel.import_commit', 'service_orders', ?5, ?6, ?7, ?8)`,
      )
        .bind(
          auditId,
          ORGANIZATION_ID,
          defaultShopId,
          user.id,
          `batch:${now}`,
          JSON.stringify({
            fileName: file.name,
            totalRows: parsedRows.length,
            insertedCount,
            skippedCount,
            errorCount,
          }),
          request.headers.get('user-agent'),
          now,
        )
        .run();
    }

    return Response.json({
      mode: 'commit',
      fileName: file.name,
      totalRows: parsedRows.length,
      insertedCount,
      skippedCount,
      errorCount,
      errors,
      message: `엑셀 DB 적재 완료: 신규 ${insertedCount}건 적재, 중복 ${skippedCount}건 건너뜀, 오류 ${errorCount}건.`,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

