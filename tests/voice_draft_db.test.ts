import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import fs from 'node:fs';
import path from 'node:path';
import {
  prepareVoiceDraftConsumption,
  prepareVoiceDraftConsumptionGuard,
  prepareVoiceOrderInsertGuard,
} from '../lib/server/voice-drafts';

let mf: Miniflare;
let db: D1Database;

const now = Date.now();
const organizationId = 'org:voice-test';
const shopId = 'shop:voice-test';
const userId = 'user:voice-test';
const customerId = 'cust:voice-test';
const vehicleId = 'veh:voice-test';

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

  await db.batch([
    db.prepare(
      `INSERT INTO organizations (id, name, created_at, updated_at)
       VALUES (?1, 'Voice Test', ?2, ?2)`,
    ).bind(organizationId, now),
    db.prepare(
      `INSERT INTO shops (id, organization_id, code, name, active, created_at, updated_at)
       VALUES (?1, ?2, 'VT', 'Voice Test Shop', 1, ?3, ?3)`,
    ).bind(shopId, organizationId, now),
    db.prepare(
      `INSERT INTO users
       (id, organization_id, external_user_id, email, status, created_at, updated_at)
       VALUES (?1, ?2, ?1, 'voice@test.local', 'active', ?3, ?3)`,
    ).bind(userId, organizationId, now),
    db.prepare(
      `INSERT INTO customers
       (id, organization_id, shop_id, name, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'Voice Customer', 'active', ?4, ?4)`,
    ).bind(customerId, organizationId, shopId, now),
    db.prepare(
      `INSERT INTO vehicles
       (id, organization_id, shop_id, customer_id, model, certainty, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 'PCX 125', 'confirmed', ?5, ?5)`,
    ).bind(vehicleId, organizationId, shopId, customerId, now),
  ]);
});

afterAll(async () => {
  await mf.dispose();
});

describe('voice_work_order_drafts D1 migration and OCC', () => {
  it('필수 컬럼을 생성하고 raw audio 저장 컬럼을 만들지 않는다', async () => {
    const result = await db
      .prepare('PRAGMA table_info(voice_work_order_drafts)')
      .all<{ name: string }>();
    const columns = result.results.map((row) => row.name);

    expect(columns).toContain('draft_version');
    expect(columns).toContain('masked_transcript');
    expect(columns).toContain('audio_sha256');
    expect(columns).not.toContain('raw_audio');
    expect(columns).not.toContain('audio_object_key');
  });

  it('최신 draftVersion만 consume하고 stale version은 0행 갱신한다', async () => {
    const draftId = `vwd:${crypto.randomUUID()}`;
    const orderId = `order:${crypto.randomUUID()}`;
    const draftJson = JSON.stringify({
      schemaVersion: '1.0',
      complaint: null,
      mileageKmSpoken: null,
      workItems: [{ nameSpoken: '점검', quantity: 1, confidence: 1 }],
      parts: [],
      inspectionNotes: [],
      recommendedActions: [],
      uncertainFields: [],
    });

    await db.prepare(
      `INSERT INTO voice_work_order_drafts
       (id, organization_id, shop_id, vehicle_id, customer_id, created_by,
        status, draft_version, schema_version, draft_json, uncertain_fields_json,
        masked_transcript, stt_provider, stt_model, extractor_provider,
        extractor_model, prompt_version, audio_sha256, expires_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'review', 1, '1.0', ?7, '[]',
               '마스킹된 전사', 'test', 'test-stt', 'test', 'test-extractor',
               'voice-p0-v1', ?8, ?9, ?10, ?10)`,
    ).bind(
      draftId,
      organizationId,
      shopId,
      vehicleId,
      customerId,
      userId,
      draftJson,
      'a'.repeat(64),
      now + 60_000,
      now,
    ).run();

    await db.prepare(
      `INSERT INTO service_orders
       (id, organization_id, shop_id, customer_id, vehicle_id, shop_certainty,
        service_type, status, total_amount, source_voice_draft_id,
        source_voice_draft_version, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'confirmed', 'personal', 'review', 0,
               ?6, 1, ?7, ?7)`,
    ).bind(
      orderId,
      organizationId,
      shopId,
      customerId,
      vehicleId,
      draftId,
      now,
    ).run();

    const consumed = await prepareVoiceDraftConsumption(db, {
      draftId,
      expectedVersion: 1,
      organizationId,
      shopId,
      vehicleId,
      actorUserId: userId,
      orderId,
      now,
    }).run();
    expect(consumed.meta.changes).toBe(1);

    const stale = await prepareVoiceDraftConsumption(db, {
      draftId,
      expectedVersion: 1,
      organizationId,
      shopId,
      vehicleId,
      actorUserId: userId,
      orderId,
      now: now + 1,
    }).run();
    expect(stale.meta.changes).toBe(0);

    const row = await db.prepare(
      `SELECT status, draft_version, consumed_order_id
         FROM voice_work_order_drafts WHERE id = ?1`,
    ).bind(draftId).first<{
      status: string;
      draft_version: number;
      consumed_order_id: string;
    }>();
    expect(row).toEqual({
      status: 'consumed',
      draft_version: 2,
      consumed_order_id: orderId,
    });
  });

  it('조건부 order INSERT 0행은 guard가 batch 실패로 바꾸고 부분 저장하지 않는다', async () => {
    const orderId = `order:insert-guard:${crypto.randomUUID()}`;
    const missingDraftId = `vwd:missing:${crypto.randomUUID()}`;
    const input = {
      draftId: missingDraftId,
      expectedVersion: 1,
      organizationId,
      shopId,
      vehicleId,
      actorUserId: userId,
      orderId,
      now,
    };
    await expect(
      db.batch([
        db.prepare(
          `INSERT INTO service_orders
           (id, organization_id, shop_id, customer_id, vehicle_id,
            shop_certainty, service_type, status, total_amount,
            source_voice_draft_id, source_voice_draft_version, created_at, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, 'confirmed', 'personal', 'review', 0,
                  ?6, 1, ?7, ?7
             FROM voice_work_order_drafts
            WHERE id = ?6 AND status = 'review'`,
        ).bind(
          orderId,
          organizationId,
          shopId,
          customerId,
          vehicleId,
          missingDraftId,
          now,
        ),
        prepareVoiceOrderInsertGuard(db, input),
      ]),
    ).rejects.toThrow();
    expect(
      await db.prepare('SELECT id FROM service_orders WHERE id = ?1').bind(orderId).first(),
    ).toBeNull();
  });

  it('conditional consume UPDATE 0행은 guard가 batch 실패로 바꾸고 Draft를 유지한다', async () => {
    const draftId = `vwd:consume-guard:${crypto.randomUUID()}`;
    const orderId = `order:consume-guard:${crypto.randomUUID()}`;
    await db.batch([
      db.prepare(
        `INSERT INTO voice_work_order_drafts
         (id, organization_id, shop_id, vehicle_id, customer_id, created_by,
          status, draft_version, schema_version, draft_json, uncertain_fields_json,
          stt_provider, stt_model, extractor_provider, extractor_model,
          prompt_version, audio_sha256, expires_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'review', 1, '1.0', '{}', '[]',
                 'test', 'test', 'test', 'test', 'test', ?7, ?8, ?9, ?9)`,
      ).bind(
        draftId,
        organizationId,
        shopId,
        vehicleId,
        customerId,
        userId,
        'b'.repeat(64),
        now + 60_000,
        now,
      ),
      db.prepare(
        `INSERT INTO service_orders
         (id, organization_id, shop_id, customer_id, vehicle_id, shop_certainty,
          service_type, status, total_amount, source_voice_draft_id,
          source_voice_draft_version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'confirmed', 'personal', 'review', 0,
                 ?6, 1, ?7, ?7)`,
      ).bind(orderId, organizationId, shopId, customerId, vehicleId, draftId, now),
    ]);
    const staleInput = {
      draftId,
      expectedVersion: 2,
      organizationId,
      shopId,
      vehicleId,
      actorUserId: userId,
      orderId,
      now,
    };
    await expect(
      db.batch([
        prepareVoiceDraftConsumption(db, staleInput),
        prepareVoiceDraftConsumptionGuard(db, staleInput),
      ]),
    ).rejects.toThrow();
    const draft = await db.prepare(
      `SELECT status, draft_version, consumed_order_id
         FROM voice_work_order_drafts WHERE id = ?1`,
    ).bind(draftId).first<{
      status: string;
      draft_version: number;
      consumed_order_id: string | null;
    }>();
    expect(draft).toEqual({
      status: 'review',
      draft_version: 1,
      consumed_order_id: null,
    });
  });
});
