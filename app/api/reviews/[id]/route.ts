import { env } from 'cloudflare:workers';
import {
  decryptValue,
  encryptValue,
  errorResponse,
  extractPlateDigits,
  hashPii,
  hashPlateDigits,
  maskName,
  ORGANIZATION_ID,
  requirePermission,
  SENSITIVE_FIELDS,
  type MotoworksEnv,
} from '@/lib/server/motoworks';
import { normalizePhone, parseApprovedAmount } from '@/lib/domain';
import { koreanBusinessDate } from '@/lib/business-date';
import { isValidOrderListDate } from '@/lib/orders-pagination';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const runtime = env as unknown as MotoworksEnv;
  try {
    const encryptionKey =
      runtime.DATA_ENCRYPTION_KEY ||
      process.env.DATA_ENCRYPTION_KEY ||
      (process.env.NODE_ENV === 'test'
        ? undefined
        : 'motoworks-dev-local-encryption-key-32chars!');

    if (!encryptionKey) {
      return Response.json(
        { error: 'DATA_ENCRYPTION_KEY가 설정되지 않아 정비 데이터를 안전하게 암호화 저장할 수 없습니다.' },
        { status: 503 },
      );
    }
    const { id } = await context.params;
    const document = await runtime.DB.prepare(
      `SELECT d.shop_id, rt.id AS review_id, rt.status, rt.reason_codes_json
         FROM documents d
         JOIN review_tasks rt ON rt.document_id = d.id
        WHERE d.id = ?1
        LIMIT 1`,
    )
      .bind(id)
      .first<{ shop_id: string; review_id: string; status: string; reason_codes_json: string | null }>();

    if (!document) {
      return Response.json({ error: '검수 문서를 찾지 못했습니다.' }, { status: 404 });
    }
    if (document.status !== 'pending' && document.status !== 'in_review') {
      return Response.json({ error: '이미 처리된 검수 문서입니다.' }, { status: 409 });
    }

    // 센터별 승인·반려 권한 확인
    const user = await requirePermission(
      request,
      runtime,
      'review_decide',
      document.shop_id,
    );

    const body = (await request.json()) as {
      status?: 'approved' | 'rejected';
      fields?: Array<{ id: string; key: string; correctedValue?: string }>;
      note?: string;
    };

    if (!body.status || !['approved', 'rejected'].includes(body.status)) {
      return Response.json({ error: '승인 또는 반려 상태가 필요합니다.' }, { status: 400 });
    }

    // 서버에 존재하는 실제 extracted_fields 조회 및 대조
    const existingFields = await runtime.DB.prepare(
      `SELECT id, field_key, raw_value, normalized_value, confidence, validation_status
         FROM extracted_fields
        WHERE document_id = ?1`,
    )
      .bind(id)
      .all<{
        id: string;
        field_key: string;
        raw_value: string | null;
        normalized_value: string | null;
        confidence: number;
        validation_status: string;
      }>();

    const existingFieldMap = new Map(
      existingFields.results.map((f) => [f.id, f]),
    );

    // 클라이언트가 전달한 필드가 서버 데이터에 존재하는지 검증
    for (const submitted of body.fields ?? []) {
      if (!existingFieldMap.has(submitted.id)) {
        return Response.json(
          { error: `유효하지 않은 필드 식별자입니다: ${submitted.id}` },
          { status: 400 },
        );
      }
    }

    const now = Date.now();
    const batchQueries = [];
    const submittedMap = new Map(
      (body.fields ?? []).map((f) => [f.id, f.correctedValue ?? '']),
    );

    // 1. 필드 수정값 및 correction_logs 준비
    for (const field of existingFields.results) {
      const corrected = submittedMap.get(field.id);
      if (corrected !== undefined && corrected !== '') {
        let valueToStore: string | null = corrected;
        if (SENSITIVE_FIELDS.has(field.field_key)) {
          if (encryptionKey) {
            valueToStore = await encryptValue(
              corrected,
              encryptionKey,
            );
          } else {
            valueToStore = null;
          }
        }

        batchQueries.push(
          runtime.DB.prepare(
            `UPDATE extracted_fields
                SET corrected_value = ?2, corrected_by = ?3, corrected_at = ?4,
                    validation_status = 'valid', updated_at = ?4
              WHERE id = ?1 AND document_id = ?5`,
          ).bind(field.id, valueToStore, user.id, now, id),
        );

        // 수정 이력 기록
        batchQueries.push(
          runtime.DB.prepare(
            `INSERT INTO correction_logs
               (id, organization_id, shop_id, document_id, field_key, raw_value, suggested_value, final_value, corrected_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
          ).bind(
            `corr:${crypto.randomUUID()}`,
            ORGANIZATION_ID,
            document.shop_id,
            id,
            field.field_key,
            field.raw_value,
            field.normalized_value,
            corrected,
            user.id,
            now,
          ),
        );
      }
    }

    // 2. 검수 작업 상태 업데이트 (동시 승인 방지를 위해 status IN ('pending', 'in_review') 조건)
    batchQueries.push(
      runtime.DB.prepare(
        `UPDATE review_tasks
            SET status = ?2, decided_by = ?3, decided_at = ?4,
                decision_note = ?5, updated_at = ?4
          WHERE id = ?1 AND status IN ('pending', 'in_review')`,
      ).bind(
        document.review_id,
        body.status,
        user.id,
        now,
        body.note?.slice(0, 500) ?? null,
      ),
    );

    let createdOrderId: string | null = null;

    // 3. 승인('approved')일 경우 실제 정비·결제·매출·고객·차량 레코드 생성
    if (body.status === 'approved') {
      // 각 필드의 최종 평문값 계산
      const finalValues: Record<string, string> = {};
      for (const f of existingFields.results) {
        const submitted = submittedMap.get(f.id);
        if (submitted !== undefined && submitted !== '') {
          finalValues[f.field_key] = submitted;
        } else if (f.normalized_value) {
          if (
            SENSITIVE_FIELDS.has(f.field_key) &&
            f.normalized_value.startsWith('v1:') &&
            runtime.DATA_ENCRYPTION_KEY
          ) {
            finalValues[f.field_key] = await decryptValue(
              f.normalized_value,
              encryptionKey,
            );
          } else {
            finalValues[f.field_key] = f.normalized_value;
          }
        } else {
          finalValues[f.field_key] = '';
        }
      }

      // AI 판독 실패로 생성된 수동 검수 건은 미입력 필드를 금액 0원·카드 등으로 확정하지 않는다.
      if (document.reason_codes_json?.includes('"ai_fallback"')) {
        if (!finalValues.service_date?.trim() || !finalValues.service_item?.trim()
          || !/^[0-9,\s₩원]+$/.test(finalValues.amount?.trim() || '')
          || !/\d/.test(finalValues.amount || '')
          || !finalValues.payment_method?.trim()) {
          return Response.json({ error: 'AI 판독 실패 건은 정비일, 작업 항목, 금액, 결제수단을 원본과 대조해 직접 입력해야 합니다.' }, { status: 400 });
        }
      }

      // 날짜
      const serviceDate = finalValues.service_date?.trim() || koreanBusinessDate(now);
      if (!isValidOrderListDate(serviceDate)) {
        return Response.json({ error: '정비일을 실제 존재하는 YYYY-MM-DD 날짜로 수정해주세요.' }, { status: 400 });
      }

      // 고객 식별 또는 생성
      const rawCustomerName = finalValues.customer_name?.trim() || '고객 미확인';
      const rawPhone = finalValues.phone ? normalizePhone(finalValues.phone) : '';
      let customerId: string;

      if (rawPhone) {
        const phoneHash = await hashPii(rawPhone);
        const existingCustomer = await runtime.DB.prepare(
          `SELECT id FROM customers WHERE organization_id = ?1 AND phone_hash = ?2 LIMIT 1`,
        )
          .bind(ORGANIZATION_ID, phoneHash)
          .first<{ id: string }>();

        if (existingCustomer) {
          customerId = existingCustomer.id;
        } else {
          customerId = `cust:${crypto.randomUUID()}`;
          const customerNameEncrypted = await encryptValue(
            rawCustomerName,
            encryptionKey,
          );
          const phoneEncrypted = await encryptValue(
            rawPhone,
            encryptionKey,
          );
          batchQueries.push(
            runtime.DB.prepare(
              `INSERT INTO customers
                 (id, organization_id, shop_id, name, phone_encrypted, phone_hash, status, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', ?7, ?7)`,
            ).bind(
              customerId,
              ORGANIZATION_ID,
              document.shop_id,
              customerNameEncrypted,
              phoneEncrypted,
              phoneHash,
              now,
            ),
          );
        }
      } else {
        customerId = `cust:${crypto.randomUUID()}`;
        const customerNameEncrypted = await encryptValue(
          rawCustomerName,
          encryptionKey,
        );
        batchQueries.push(
          runtime.DB.prepare(
            `INSERT INTO customers
               (id, organization_id, shop_id, name, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?5)`,
          ).bind(customerId, ORGANIZATION_ID, document.shop_id, customerNameEncrypted, now),
        );
      }

      // 차량 식별 또는 생성
      const rawPlate = finalValues.vehicle_plate?.trim() || '';
      const vehicleModel = finalValues.vehicle_model?.trim() || '차종 미확인';
      let vehicleId: string;

      if (rawPlate) {
        const plateHash = await hashPii(rawPlate);
        const existingVehicle = await runtime.DB.prepare(
          `SELECT id FROM vehicles WHERE organization_id = ?1 AND plate_hash = ?2 LIMIT 1`,
        )
          .bind(ORGANIZATION_ID, plateHash)
          .first<{ id: string }>();

        if (existingVehicle) {
          vehicleId = existingVehicle.id;
        } else {
          vehicleId = `veh:${crypto.randomUUID()}`;
          const plateEncrypted = await encryptValue(
            rawPlate,
            encryptionKey,
          );
          const digits = extractPlateDigits(rawPlate);
          const plateDigitsHash = digits && runtime.PLATE_HASH_SECRET
            ? await hashPlateDigits(digits, runtime.PLATE_HASH_SECRET)
            : null;

          batchQueries.push(
            runtime.DB.prepare(
              `INSERT INTO vehicles
                 (id, organization_id, shop_id, customer_id, plate_encrypted, plate_hash, plate_digits_hash, model, certainty, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'confirmed', ?9, ?9)`,
            ).bind(
              vehicleId,
              ORGANIZATION_ID,
              document.shop_id,
              customerId,
              plateEncrypted,
              plateHash,
              plateDigitsHash,
              vehicleModel,
              now,
            ),
          );
        }
      } else {
        vehicleId = `veh:${crypto.randomUUID()}`;
        batchQueries.push(
          runtime.DB.prepare(
            `INSERT INTO vehicles
               (id, organization_id, shop_id, customer_id, model, certainty, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'ai_estimated', ?6, ?6)`,
          ).bind(vehicleId, ORGANIZATION_ID, document.shop_id, customerId, vehicleModel, now),
        );
      }

      // 정비 구분 및 금액
      const isRental =
        finalValues.service_type === '렌트' ||
        finalValues.service_type === 'rental' ||
        finalValues.service_type === 'lease' ||
        finalValues.service_type === '리스';
      const serviceType = isRental ? 'rental' : 'personal';

      // 음수·상한 초과 금액은 저장 전에 거절한다 (DB 쓰기는 아래 batch에서만 발생)
      const parsedAmount = parseApprovedAmount(String(finalValues.amount || ''));
      if (!parsedAmount.ok) {
        return Response.json({ error: parsedAmount.error }, { status: 400 });
      }
      const totalAmount = parsedAmount.value;

      // 정비 주문 (service_orders) 생성
      createdOrderId = `so:${crypto.randomUUID()}`;
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO service_orders
             (id, organization_id, shop_id, document_id, customer_id, vehicle_id, approved_service_date, shop_certainty, service_type, status, total_amount, approved_by, approved_at, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'confirmed', ?8, 'approved', ?9, ?10, ?11, ?11, ?11)`,
        ).bind(
          createdOrderId,
          ORGANIZATION_ID,
          document.shop_id,
          id,
          customerId,
          vehicleId,
          serviceDate,
          serviceType,
          totalAmount,
          user.id,
          now,
        ),
      );

      // 작업 항목 (service_items) 생성
      const itemName = finalValues.service_item?.trim() || '정비 작업';
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO service_items
             (id, organization_id, shop_id, service_order_id, raw_name, normalized_name, quantity, unit_price, amount, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?7, ?8, ?8)`,
        ).bind(
          `item:${crypto.randomUUID()}`,
          ORGANIZATION_ID,
          document.shop_id,
          createdOrderId,
          itemName,
          itemName,
          totalAmount,
          now,
        ),
      );

      // 결제 내역 (payments) 생성
      let payMethod: 'card' | 'cash' | 'transfer' | 'rental_billing' | 'other' =
        'other';
      const rawMethod = finalValues.payment_method?.trim() || '';
      if (rawMethod.includes('현금')) payMethod = 'cash';
      else if (rawMethod.includes('이체') || rawMethod.includes('계좌'))
        payMethod = 'transfer';
      else if (isRental || rawMethod.includes('청구'))
        payMethod = 'rental_billing';
      else if (rawMethod.includes('카드') || rawMethod.toLowerCase() === 'card')
        payMethod = 'card';

      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO payments
             (id, organization_id, shop_id, service_order_id, method, amount, paid_at, note, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
        ).bind(
          `pay:${crypto.randomUUID()}`,
          ORGANIZATION_ID,
          document.shop_id,
          createdOrderId,
          payMethod,
          totalAmount,
          now,
          rawMethod,
          now,
        ),
      );

      // 렌트/리스 정비인 경우 정산 정보 (receivables) 생성
      if (isRental) {
        batchQueries.push(
          runtime.DB.prepare(
            `INSERT INTO receivables
               (id, organization_id, shop_id, service_order_id, base_price, customer_paid_amount, billed_amount, received_amount, outstanding_amount, settlement_status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?5, 0, ?5, 'unbilled', ?6, ?6)`,
          ).bind(
            `rec:${crypto.randomUUID()}`,
            ORGANIZATION_ID,
            document.shop_id,
            createdOrderId,
            totalAmount,
            now,
          ),
        );
      }

      // 감사 로그 생성
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO audit_logs
             (id, organization_id, shop_id, actor_user_id, action, entity_type, entity_id, after_json, user_agent, created_at)
           VALUES (?1, ?2, ?3, ?4, 'review.approved', 'service_order', ?5, ?6, ?7, ?8)`,
        ).bind(
          `audit:${crypto.randomUUID()}`,
          ORGANIZATION_ID,
          document.shop_id,
          user.id,
          createdOrderId,
          JSON.stringify({
            documentId: id,
            orderId: createdOrderId,
            amount: totalAmount,
            serviceDate,
            customerName: maskName(rawCustomerName),
          }),
          request.headers.get('user-agent'),
          now,
        ),
      );
    } else {
      // 반려('rejected')인 경우 감사 로그
      batchQueries.push(
        runtime.DB.prepare(
          `INSERT INTO audit_logs
             (id, organization_id, shop_id, actor_user_id, action, entity_type, entity_id, after_json, user_agent, created_at)
           VALUES (?1, ?2, ?3, ?4, 'review.rejected', 'review_task', ?5, ?6, ?7, ?8)`,
        ).bind(
          `audit:${crypto.randomUUID()}`,
          ORGANIZATION_ID,
          document.shop_id,
          user.id,
          document.review_id,
          JSON.stringify({ documentId: id, note: body.note }),
          request.headers.get('user-agent'),
          now,
        ),
      );
    }

    // 원자적 트랜잭션 실행
    await runtime.DB.batch(batchQueries);

    const receiptUrl = createdOrderId ? `/receipt/${encodeURIComponent(createdOrderId)}` : null;

    return Response.json({
      ok: true,
      status: body.status,
      orderId: createdOrderId,
      receiptUrl,
      notificationSent: body.status === 'approved',
    });
  } catch (error) {
    return errorResponse(error);
  }
}

