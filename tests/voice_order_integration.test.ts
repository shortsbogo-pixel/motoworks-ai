import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import fs from 'node:fs';
import path from 'node:path';
import {
  createSessionToken,
  ensureBaseSeed,
  ORGANIZATION_ID,
  type MotoworksEnv,
} from '../lib/server/motoworks';

const TEST_ENCRYPTION_KEY = 'motoworks-test-encryption-key-32chars!';
const TEST_SESSION_SECRET = 'motoworks-test-session-secret-at-least-32chars!';
const TEST_PLATE_SECRET = 'motoworks-test-plate-secret-at-least-32chars!';
const OWNER_ID = 'user:owner:shortsbogo@gmail.com';

let mf: Miniflare;
let db: D1Database;
let mockEnv: MotoworksEnv;
let ownerCookie: string;
let vehicleId: string;
let otherVehicleId: string;

vi.mock('cloudflare:workers', () => ({
  get env() {
    return mockEnv;
  },
}));

async function insertVehicle(label: string) {
  const now = Date.now();
  const customerId = `cust:c8:${label}:${crypto.randomUUID()}`;
  const id = `veh:c8:${label}:${crypto.randomUUID()}`;
  await db.batch([
    db.prepare(
      `INSERT INTO customers
       (id, organization_id, shop_id, name, status, created_at, updated_at)
       VALUES (?1, ?2, 'yongjeon', 'C8 Test', 'active', ?3, ?3)`,
    ).bind(customerId, ORGANIZATION_ID, now),
    db.prepare(
      `INSERT INTO vehicles
       (id, organization_id, shop_id, customer_id, model, certainty, created_at, updated_at)
       VALUES (?1, ?2, 'yongjeon', ?3, 'C8 Test Vehicle', 'confirmed', ?4, ?4)`,
    ).bind(id, ORGANIZATION_ID, customerId, now),
  ]);
  return id;
}

async function insertDraft(overrides: {
  organizationId?: string;
  shopId?: string;
  vehicleId?: string;
  createdBy?: string;
  status?: 'review' | 'consumed' | 'expired' | 'discarded';
  version?: number;
  expiresAt?: number;
} = {}) {
  const now = Date.now();
  const draftId = `vwd:c8:${crypto.randomUUID()}`;
  await db.prepare(
    `INSERT INTO voice_work_order_drafts
     (id, organization_id, shop_id, vehicle_id, created_by, status,
      draft_version, schema_version, draft_json, uncertain_fields_json,
      masked_transcript, stt_provider, stt_model, extractor_provider,
      extractor_model, prompt_version, audio_sha256, expires_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '1.0', ?8, '[]', ?9,
             'test', 'test-stt', 'test', 'test-extractor', 'voice-p0-v1',
             ?10, ?11, ?12, ?12)`,
  ).bind(
    draftId,
    overrides.organizationId ?? ORGANIZATION_ID,
    overrides.shopId ?? 'yongjeon',
    overrides.vehicleId ?? vehicleId,
    overrides.createdBy ?? OWNER_ID,
    overrides.status ?? 'review',
    overrides.version ?? 1,
    JSON.stringify({ workItems: [{ nameSpoken: '점검', quantity: 1 }] }),
    `masked-private-${crypto.randomUUID()}`,
    'a'.repeat(64),
    overrides.expiresAt ?? now + 60_000,
    now,
  ).run();
  return draftId;
}

function orderPayload(draftId: string, key = `c8:${crypto.randomUUID()}`) {
  return {
    idempotencyKey: key,
    shopId: 'yongjeon',
    serviceDate: '2026-09-12',
    serviceType: 'personal',
    vehicleId,
    voiceDraftId: draftId,
    voiceDraftVersion: 1,
    items: [{ name: '사용자 최종 점검', quantity: 2, unitPrice: 12500, amount: 25000 }],
    paymentMethod: 'card',
    paymentAmount: 25000,
  };
}

async function postOrder(payload: unknown, cookie = ownerCookie) {
  const { POST } = await import('../app/api/orders/route');
  return POST(
    new Request('http://localhost:5173/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(payload),
    }),
  );
}

async function responseCode(response: Response) {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null); } }',
    d1Databases: ['DB'],
  });
  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  for (const file of [
    '../drizzle/0000_heavy_apocalypse.sql',
    '../drizzle/0001_add_plate_digits_hash.sql',
    '../drizzle/0002_steep_misty_knight.sql',
    '../drizzle/0003_add_idempotency_key.sql',
    '../drizzle/0004_add_idempotency_fingerprint.sql',
    '../drizzle/0005_add_voice_work_order_drafts.sql',
  ]) {
    const sql = fs.readFileSync(path.resolve(__dirname, file), 'utf8');
    for (const statement of sql
      .split('--> statement-breakpoint')
      .map((value) => value.trim())
      .filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
  mockEnv = {
    DB: db,
    FILES: {} as R2Bucket,
    DATA_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    SESSION_SECRET: TEST_SESSION_SECRET,
    PLATE_HASH_SECRET: TEST_PLATE_SECRET,
    BOOTSTRAP_OWNER_EMAIL: 'shortsbogo@gmail.com',
  };
  await ensureBaseSeed(mockEnv, {
    id: OWNER_ID,
    externalId: 'owner:shortsbogo@gmail.com',
    email: 'shortsbogo@gmail.com',
    displayName: '대표 관리자',
    isOwner: true,
  });
  const now = Date.now();
  await db.batch([
    db.prepare(
      `INSERT INTO organizations (id, name, created_at, updated_at)
       VALUES ('org:c8-other', 'Other', ?1, ?1)`,
    ).bind(now),
    db.prepare(
      `INSERT INTO users
       (id, organization_id, external_user_id, email, status, created_at, updated_at)
       VALUES ('user:c8-other', ?1, 'c8-other', 'c8-other@test.local', 'active', ?2, ?2)`,
    ).bind(ORGANIZATION_ID, now),
  ]);
  vehicleId = await insertVehicle('primary');
  otherVehicleId = await insertVehicle('other');
  ownerCookie = `motoworks_session=${await createSessionToken(
    { userId: OWNER_ID, email: 'shortsbogo@gmail.com' },
    TEST_SESSION_SECRET,
  )}`;
});

afterAll(async () => {
  await mf.dispose();
});

describe('C8 voice Draft order integration', () => {
  it('Voice reference 없는 manual order의 기존 response와 source NULL을 유지한다', async () => {
    const payload = orderPayload('unused');
    const { voiceDraftId: _draftId, voiceDraftVersion: _draftVersion, ...manual } = payload;
    const response = await postOrder(manual);
    expect(response.status).toBe(200);
    const result = (await response.json()) as { orderId: string; duplicate: boolean };
    expect(result.duplicate).toBe(false);
    const row = await db.prepare(
      `SELECT source_voice_draft_id, source_voice_draft_version
         FROM service_orders WHERE id = ?1`,
    ).bind(result.orderId).first<{
      source_voice_draft_id: string | null;
      source_voice_draft_version: number | null;
    }>();
    expect(row).toEqual({
      source_voice_draft_id: null,
      source_voice_draft_version: null,
    });
  });

  it('id/version pair와 version 타입을 검증한다', async () => {
    for (const reference of [
      { voiceDraftId: 'only-id' },
      { voiceDraftVersion: 1 },
      { voiceDraftId: 'bad-version', voiceDraftVersion: 0 },
      { voiceDraftId: 'bad-version', voiceDraftVersion: '1' },
    ]) {
      const response = await postOrder({
        ...orderPayload('unused'),
        voiceDraftId: undefined,
        voiceDraftVersion: undefined,
        ...reference,
      });
      expect(response.status).toBe(400);
      expect(await responseCode(response)).toBe('VOICE_DRAFT_REFERENCE_INVALID');
    }
  });

  it('Voice Draft를 신규 차량 생성 흐름과 결합하지 않는다', async () => {
    const response = await postOrder({
      ...orderPayload('unused'),
      vehicleId: undefined,
      plateText: '테스트 1234',
    });
    expect(response.status).toBe(400);
    expect(await responseCode(response)).toBe('VOICE_DRAFT_VEHICLE_REQUIRED');
  });

  it('인증되지 않은 요청은 Draft 상태를 확인하기 전에 차단한다', async () => {
    const response = await postOrder(orderPayload('does-not-exist'), '');
    expect(response.status).toBe(401);
  });

  it('없는 Draft와 cross-org/shop/vehicle/creator를 모두 동일 404로 처리한다', async () => {
    const draftIds = [
      `vwd:missing:${crypto.randomUUID()}`,
      await insertDraft({ organizationId: 'org:c8-other' }),
      await insertDraft({ shopId: 'jayang' }),
      await insertDraft({ vehicleId: otherVehicleId }),
      await insertDraft({ createdBy: 'user:c8-other' }),
    ];
    for (const draftId of draftIds) {
      const response = await postOrder(orderPayload(draftId));
      expect(response.status).toBe(404);
      expect(await responseCode(response)).toBe('VOICE_DRAFT_NOT_FOUND');
    }
  });

  it('최신 review Draft를 한 번 소비하고 source와 최소 Audit만 기록한다', async () => {
    const draftId = await insertDraft();
    const response = await postOrder(orderPayload(draftId));
    expect(response.status).toBe(200);
    const result = (await response.json()) as { orderId: string; duplicate: boolean };
    expect(result.duplicate).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/transcript|audio|upstream/i);

    const order = await db.prepare(
      `SELECT source_voice_draft_id, source_voice_draft_version
         FROM service_orders WHERE id = ?1`,
    ).bind(result.orderId).first<{
      source_voice_draft_id: string;
      source_voice_draft_version: number;
    }>();
    expect(order).toEqual({
      source_voice_draft_id: draftId,
      source_voice_draft_version: 1,
    });
    const item = await db.prepare(
      `SELECT normalized_name, quantity, unit_price, amount
         FROM service_items WHERE service_order_id = ?1`,
    ).bind(result.orderId).first<{
      normalized_name: string;
      quantity: number;
      unit_price: number;
      amount: number;
    }>();
    expect(item).toEqual({
      normalized_name: '사용자 최종 점검',
      quantity: 2,
      unit_price: 12500,
      amount: 25000,
    });
    const draft = await db.prepare(
      `SELECT status, draft_version, consumed_order_id, consumed_at
         FROM voice_work_order_drafts WHERE id = ?1`,
    ).bind(draftId).first<{
      status: string;
      draft_version: number;
      consumed_order_id: string;
      consumed_at: number;
    }>();
    expect(draft?.status).toBe('consumed');
    expect(draft?.draft_version).toBe(2);
    expect(draft?.consumed_order_id).toBe(result.orderId);
    expect(draft?.consumed_at).toBeTypeOf('number');

    const audit = await db.prepare(
      `SELECT action, after_json FROM audit_logs
        WHERE entity_id = ?1 AND action = 'order.voice_created'`,
    ).bind(result.orderId).first<{ action: string; after_json: string }>();
    expect(audit?.action).toBe('order.voice_created');
    expect(JSON.parse(audit!.after_json)).toMatchObject({
      voiceDraftId: draftId,
      voiceDraftVersion: 1,
      totalAmount: 25000,
    });
    expect(audit!.after_json).not.toContain('transcript');
    expect(audit!.after_json).not.toContain('audio');
    expect(audit!.after_json).not.toContain('draftJson');
  });

  it('stale, expired, consumed 상태를 안정된 409 code로 구분한다', async () => {
    const cases = [
      [await insertDraft({ version: 2 }), 'VOICE_DRAFT_STALE'],
      [await insertDraft({ expiresAt: Date.now() - 1 }), 'VOICE_DRAFT_EXPIRED'],
      [await insertDraft({ status: 'consumed' }), 'VOICE_DRAFT_ALREADY_CONSUMED'],
    ] as const;
    for (const [draftId, code] of cases) {
      const response = await postOrder(orderPayload(draftId));
      expect(response.status).toBe(409);
      expect(await responseCode(response)).toBe(code);
    }
  });

  it('same key + same payload 재시도는 consumed 이후에도 같은 주문을 반환한다', async () => {
    const draftId = await insertDraft();
    const key = `c8:retry:${crypto.randomUUID()}`;
    const payload = orderPayload(draftId, key);
    const first = await postOrder(payload);
    const second = await postOrder(payload);
    expect([first.status, second.status]).toEqual([200, 200]);
    const firstBody = (await first.json()) as { orderId: string };
    const secondBody = (await second.json()) as { orderId: string; duplicate: boolean };
    expect(secondBody).toEqual(expect.objectContaining({
      orderId: firstBody.orderId,
      duplicate: true,
    }));
  });

  it('same key + 수정된 payload는 기존 idempotency conflict를 유지한다', async () => {
    const draftId = await insertDraft();
    const key = `c8:conflict:${crypto.randomUUID()}`;
    const payload = orderPayload(draftId, key);
    expect((await postOrder(payload)).status).toBe(200);
    const conflict = await postOrder({
      ...payload,
      items: [{ name: '사람이 바꾼 항목', quantity: 1, unitPrice: 30000, amount: 30000 }],
      paymentAmount: 30000,
    });
    expect(conflict.status).toBe(409);
  });

  it('fingerprint가 Draft id를 포함해 same key의 다른 Draft를 거절한다', async () => {
    const firstDraftId = await insertDraft();
    const secondDraftId = await insertDraft();
    const key = `c8:draft-fingerprint:${crypto.randomUUID()}`;
    expect((await postOrder(orderPayload(firstDraftId, key))).status).toBe(200);
    const conflict = await postOrder(orderPayload(secondDraftId, key));
    expect(conflict.status).toBe(409);
  });

  it('동시 same key 요청은 주문 하나와 동일 orderId만 만든다', async () => {
    const draftId = await insertDraft();
    const key = `c8:same-key:${crypto.randomUUID()}`;
    const payload = orderPayload(draftId, key);
    const [first, second] = await Promise.all([postOrder(payload), postOrder(payload)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    const bodies = await Promise.all([first.json(), second.json()]) as Array<{ orderId: string }>;
    expect(bodies[0].orderId).toBe(bodies[1].orderId);
    const count = await db.prepare(
      'SELECT COUNT(*) AS count FROM service_orders WHERE source_voice_draft_id = ?1',
    ).bind(draftId).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it('동시 different key + same Draft는 정확히 하나만 성공한다', async () => {
    const draftId = await insertDraft();
    const [first, second] = await Promise.all([
      postOrder(orderPayload(draftId, `c8:key-a:${crypto.randomUUID()}`)),
      postOrder(orderPayload(draftId, `c8:key-b:${crypto.randomUUID()}`)),
    ]);
    expect([first.status, second.status].sort((left, right) => left - right)).toEqual([
      200,
      409,
    ]);
    const failed = first.status === 409 ? first : second;
    expect(await responseCode(failed)).toBe('VOICE_DRAFT_ALREADY_CONSUMED');
    const count = await db.prepare(
      'SELECT COUNT(*) AS count FROM service_orders WHERE source_voice_draft_id = ?1',
    ).bind(draftId).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it('Audit 강제 실패 시 order/children/payment/audit/consume이 모두 rollback된다', async () => {
    const draftId = await insertDraft();
    const before = await db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM service_items) AS items,
         (SELECT COUNT(*) FROM payments) AS payments,
         (SELECT COUNT(*) FROM audit_logs) AS audits`,
    ).first<{ items: number; payments: number; audits: number }>();
    await db.prepare(
      `CREATE TRIGGER c8_force_audit_failure
       BEFORE INSERT ON audit_logs
       WHEN NEW.action = 'order.voice_created'
       BEGIN
         SELECT RAISE(ABORT, 'forced C8 audit failure');
       END`,
    ).run();
    try {
      const response = await postOrder(orderPayload(draftId));
      expect(response.status).toBe(500);
      const orderCount = await db.prepare(
        'SELECT COUNT(*) AS count FROM service_orders WHERE source_voice_draft_id = ?1',
      ).bind(draftId).first<{ count: number }>();
      expect(orderCount?.count).toBe(0);
      const after = await db.prepare(
        `SELECT
           (SELECT COUNT(*) FROM service_items) AS items,
           (SELECT COUNT(*) FROM payments) AS payments,
           (SELECT COUNT(*) FROM audit_logs) AS audits`,
      ).first<{ items: number; payments: number; audits: number }>();
      expect(after).toEqual(before);
      const draft = await db.prepare(
        `SELECT status, draft_version, consumed_at, consumed_order_id
           FROM voice_work_order_drafts WHERE id = ?1`,
      ).bind(draftId).first<{
        status: string;
        draft_version: number;
        consumed_at: number | null;
        consumed_order_id: string | null;
      }>();
      expect(draft).toEqual({
        status: 'review',
        draft_version: 1,
        consumed_at: null,
        consumed_order_id: null,
      });
    } finally {
      await db.prepare('DROP TRIGGER IF EXISTS c8_force_audit_failure').run();
    }
  });
});
