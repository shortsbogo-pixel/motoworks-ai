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
