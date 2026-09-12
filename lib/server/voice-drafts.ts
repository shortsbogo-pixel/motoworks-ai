export type VoiceDraftConsumptionInput = {
  draftId: string;
  expectedVersion: number;
  organizationId: string;
  shopId: string;
  vehicleId: string;
  actorUserId: string;
  orderId: string;
  now: number;
};

/**
 * 기존 주문 생성 D1 batch에 포함할 OCC consume 문장을 만든다.
 * 이 statement를 단독 실행하지 말고 service_order INSERT와 같은 batch에서 실행한다.
 */
export function prepareVoiceDraftConsumption(
  db: D1Database,
  input: VoiceDraftConsumptionInput,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE voice_work_order_drafts
          SET status = 'consumed',
              consumed_order_id = ?1,
              consumed_at = ?2,
              draft_version = draft_version + 1,
              updated_at = ?2
        WHERE id = ?3
          AND draft_version = ?4
          AND organization_id = ?5
          AND shop_id = ?6
          AND vehicle_id = ?7
          AND created_by = ?8
          AND status = 'review'
          AND expires_at > ?2`,
    )
    .bind(
      input.orderId,
      input.now,
      input.draftId,
      input.expectedVersion,
      input.organizationId,
      input.shopId,
      input.vehicleId,
      input.actorUserId,
    );
}

/**
 * 조건부 order INSERT가 실제로 1행을 만들었는지 같은 batch 안에서 검증한다.
 * 사후조건이 없으면 NOT NULL 위반을 의도적으로 발생시켜 batch 전체를 롤백한다.
 */
export function prepareVoiceOrderInsertGuard(
  db: D1Database,
  input: VoiceDraftConsumptionInput,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO service_orders
         (id, organization_id, shop_id, approved_service_date, shop_certainty,
          service_type, status, total_amount, created_at, updated_at)
       SELECT ?1, NULL, ?2, NULL, 'confirmed', 'personal', 'review', 0, ?3, ?3
        WHERE NOT EXISTS (
          SELECT 1
            FROM service_orders
           WHERE id = ?1
             AND organization_id = ?4
             AND shop_id = ?2
             AND vehicle_id = ?5
             AND source_voice_draft_id = ?6
             AND source_voice_draft_version = ?7
        )`,
    )
    .bind(
      input.orderId,
      input.shopId,
      input.now,
      input.organizationId,
      input.vehicleId,
      input.draftId,
      input.expectedVersion,
    );
}

/**
 * conditional consume UPDATE가 1행을 바꿨는지 같은 batch 안에서 검증한다.
 * 사후조건이 없으면 이미 생성된 order PK를 다시 INSERT해 batch 전체를 롤백한다.
 */
export function prepareVoiceDraftConsumptionGuard(
  db: D1Database,
  input: VoiceDraftConsumptionInput,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO service_orders
         (id, organization_id, shop_id, approved_service_date, shop_certainty,
          service_type, status, total_amount, created_at, updated_at)
       SELECT ?1, ?2, ?3, NULL, 'confirmed', 'personal', 'review', 0, ?4, ?4
        WHERE NOT EXISTS (
          SELECT 1
            FROM voice_work_order_drafts
           WHERE id = ?5
             AND organization_id = ?2
             AND shop_id = ?3
             AND vehicle_id = ?6
             AND created_by = ?7
             AND status = 'consumed'
             AND draft_version = ?8
             AND consumed_order_id = ?1
             AND consumed_at = ?4
        )`,
    )
    .bind(
      input.orderId,
      input.organizationId,
      input.shopId,
      input.now,
      input.draftId,
      input.vehicleId,
      input.actorUserId,
      input.expectedVersion + 1,
    );
}
