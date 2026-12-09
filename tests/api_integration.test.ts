import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { inspectLegacyWorkbook } from '../lib/excel';
import {
  createSessionToken,
  encryptValue,
  ensureBaseSeed,
  ORGANIZATION_ID,
  type MotoworksEnv,
} from '../lib/server/motoworks';

const TEST_ENCRYPTION_KEY = 'motoworks-test-encryption-key-32chars!';
const TEST_SESSION_SECRET = 'motoworks-test-session-secret-at-least-32chars!';
const TEST_PLATE_SECRET = 'motoworks-test-plate-secret-at-least-32chars!';

let mf: Miniflare;
let d1: D1Database;
let mockEnv: MotoworksEnv;

export async function createAuthCookie(userId: string, email: string) {
  const token = await createSessionToken({ userId, email }, TEST_SESSION_SECRET);
  return `motoworks_session=${token}`;
}

interface JsonErrorResponse {
  error: string;
}

interface OrdersResponse {
  items: Array<{
    id: string;
    shopId: string;
    customerName: string;
    items: Array<{
      normalized_name: string | null;
      quantity: number;
      unit_price: number;
      amount: number;
    }>;
    payments: Array<{
      method: string;
      amount: number;
      paid_at: number | null;
      note: string | null;
    }>;
    [key: string]: unknown;
  }>;
  nextCursor: string | null;
}

interface DashboardResponse {
  totalOrders: number;
  totalRevenue: number;
  pendingReviewCount: number;
  rentalOutstanding: number;
  paymentBreakdown: {
    card: number;
    cash: number;
    transfer: number;
    rentalBilling: number;
    other: number;
  };
  exportableOrders: number;
  shops: unknown[];
}

const OWNER_USER_ID = 'user:owner:shortsbogo@gmail.com';
const OWNER_EMAIL = 'shortsbogo@gmail.com';

async function clearAllOrders() {
  await d1.prepare(`DELETE FROM payments WHERE service_order_id IN (SELECT id FROM service_orders WHERE organization_id = ?1)`).bind(ORGANIZATION_ID).run();
  await d1.prepare(`DELETE FROM service_items WHERE service_order_id IN (SELECT id FROM service_orders WHERE organization_id = ?1)`).bind(ORGANIZATION_ID).run();
  await d1.prepare(`DELETE FROM service_orders WHERE organization_id = ?1`).bind(ORGANIZATION_ID).run();
}

type SeedOrder = {
  id: string;
  shopId?: string;
  status?: string;
  createdAt: number;
  serviceDate?: string | null;
  totalAmount?: number;
};

async function insertOrders(orders: SeedOrder[]) {
  await d1.batch(
    orders.map((order) =>
      d1
        .prepare(
          `INSERT INTO service_orders
             (id, organization_id, shop_id, approved_service_date, shop_certainty, service_type, status, total_amount, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'confirmed', 'regular', ?5, ?6, ?7, ?7)`,
        )
        .bind(
          order.id,
          ORGANIZATION_ID,
          order.shopId ?? 'yongjeon',
          order.serviceDate ?? null,
          order.status ?? 'approved',
          order.totalAmount ?? 10000,
          order.createdAt,
        ),
    ),
  );
}

async function fetchOrdersPage(cookie: string, query: string) {
  const { GET: getOrders } = await import('../app/api/orders/route');
  return getOrders(
    new Request(`http://localhost:5173/api/orders?${query}`, {
      headers: { Cookie: cookie },
    }),
  );
}

/** nextCursor가 null이 될 때까지 순회하며 페이지별 건수와 전체 id를 모은다. */
async function traverseAllOrders(cookie: string, query: string) {
  const ids: string[] = [];
  const pageSizes: number[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const params = new URLSearchParams(query);
    if (cursor) params.set('cursor', cursor);
    const res = await fetchOrdersPage(cookie, params.toString());
    expect(res.status).toBe(200);
    const data = (await res.json()) as OrdersResponse;
    ids.push(...data.items.map((item) => item.id));
    pageSizes.push(data.items.length);
    cursor = data.nextCursor;
    if (!cursor) return { ids, pageSizes };
  }
  throw new Error('페이지 순회가 끝나지 않았습니다.');
}

// Mock cloudflare:workers so app/api routes import our mockEnv
vi.mock('cloudflare:workers', () => ({
  get env() {
    return mockEnv;
  },
}));

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null); } }',
    d1Databases: ['DB'],
  });
  d1 = (await mf.getD1Database('DB')) as unknown as D1Database;

  // Run initial schema migrations
  const migrationFiles = [
    '../drizzle/0000_heavy_apocalypse.sql',
    '../drizzle/0001_add_plate_digits_hash.sql',
    '../drizzle/0002_steep_misty_knight.sql',
    '../drizzle/0003_add_idempotency_key.sql',
    '../drizzle/0004_add_idempotency_fingerprint.sql',
    '../drizzle/0005_add_voice_work_order_drafts.sql',
  ];

  for (const file of migrationFiles) {
    const sqlPath = path.resolve(__dirname, file);
    if (fs.existsSync(sqlPath)) {
      const sql = fs.readFileSync(sqlPath, 'utf8');
      const statements = sql
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean);

      for (const stmt of statements) {
        await d1.prepare(stmt).run();
      }
    }
  }

  mockEnv = {
    DB: d1,
    FILES: {
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    } as unknown as R2Bucket,
    DATA_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    BOOTSTRAP_OWNER_EMAIL: 'shortsbogo@gmail.com',
    SESSION_SECRET: TEST_SESSION_SECRET,
    PLATE_HASH_SECRET: TEST_PLATE_SECRET,
  };

  // Seed base organizations, shops, roles, and admin user
  await ensureBaseSeed(mockEnv, {
    id: 'user:owner:shortsbogo@gmail.com',
    externalId: 'owner:shortsbogo@gmail.com',
    email: 'shortsbogo@gmail.com',
    displayName: '대표 관리자',
    isOwner: true,
  });
});

afterAll(async () => {
  if (mf) {
    await mf.dispose();
  }
});

describe('API 통합 시나리오 검증 (tests/api_integration.test.ts)', () => {
  // Scenario 1: 비인가 요청 401 / 403 차단
  describe('시나리오 1: 비인가 요청 401 / 403 권한 제어', () => {
    it('헤더가 없거나 로그인 정보가 없는 요청은 401 또는 403으로 차단된다', async () => {
      const { GET: getOrders } = await import('../app/api/orders/route');

      // 미등록 사용자 헤더
      const reqUnauth = new Request('http://localhost:5173/api/orders', {
        headers: {
          'oai-authenticated-user-id': 'unauth_user_1',
          'oai-authenticated-user-email': 'unauth@test.com',
        },
      });

      const res = await getOrders(reqUnauth);
      expect([401, 403]).toContain(res.status);
    });

    it('지점 권한이 없는 직원이 다른 센터에 접근할 때 403 차단된다', async () => {
      const { PATCH: patchReview } = await import('../app/api/reviews/[id]/route');

      // 용전센터 직원 생성
      const staffEmail = 'yongjeon_staff@example.com';
      const staffExtId = 'ext_yj_staff';
      const staffUserId = `user:${staffExtId}`;
      const now = Date.now();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO users (id, organization_id, external_user_id, email, display_name, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?6)`,
        )
        .bind(staffUserId, ORGANIZATION_ID, staffExtId, staffEmail, '용전직원', now)
        .run();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO user_shop_roles (id, organization_id, user_id, shop_id, role, role_id, created_at, updated_at)
           VALUES ('usr_role_yj', ?1, ?2, 'yongjeon', 'staff', 'role:staff', ?3, ?3)`,
        )
        .bind(ORGANIZATION_ID, staffUserId, now)
        .run();

      // 자양센터 문서 생성
      const docId = 'doc_jayang_test';
      const batchId = 'batch_jayang_test';
      await d1
        .prepare(
          `INSERT OR REPLACE INTO document_batches (id, organization_id, shop_id, uploaded_by, status, created_at, updated_at)
           VALUES (?1, ?2, 'jayang', ?3, 'processed', ?4, ?4)`,
        )
        .bind(batchId, ORGANIZATION_ID, staffUserId, now)
        .run();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO documents (id, organization_id, shop_id, batch_id, original_object_key, original_file_name, mime_type, sha256, created_at, updated_at)
           VALUES (?1, ?2, 'jayang', ?3, 'obj_test', 'test.jpg', 'image/jpeg', 'sha_jy_1', ?4, ?4)`,
        )
        .bind(docId, ORGANIZATION_ID, batchId, now)
        .run();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO review_tasks (id, organization_id, shop_id, document_id, status, reason_codes_json, created_at, updated_at)
           VALUES ('rt_jayang_test', ?1, 'jayang', ?2, 'pending', '[]', ?3, ?3)`,
        )
        .bind(ORGANIZATION_ID, docId, now)
        .run();

      // 용전센터 직원이 자양센터 문서를 승인/반려 시도
      const yjCookie = await createAuthCookie(staffUserId, staffEmail);
      const patchReq = new Request(`http://localhost:5173/api/reviews/${docId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: yjCookie,
        },
        body: JSON.stringify({ status: 'approved' }),
      });

      const res = await patchReview(patchReq, {
        params: Promise.resolve({ id: docId }),
      });

      expect(res.status).toBe(403);
      const json = (await res.json()) as JsonErrorResponse;
      expect(json.error).toContain('권한이 없습니다');
    });
  });

  // Scenario 2: 지점 권한 격리 (자양센터 vs 용전센터 교차 접근 차단)
  describe('시나리오 2: 지점 권한 격리 (자양 vs 용전)', () => {
    it('용전센터 직원은 용전센터 정비 주문만 조회되고 자양센터 주문은 포함되지 않는다', async () => {
      const { GET: getOrders } = await import('../app/api/orders/route');
      const now = Date.now();

      // 자양센터 주문과 용전센터 주문 각각 생성
      await d1
        .prepare(
          `INSERT OR REPLACE INTO service_orders (id, organization_id, shop_id, shop_certainty, service_type, status, total_amount, created_at, updated_at)
           VALUES ('ord_yj_1', ?1, 'yongjeon', 'confirmed', 'regular', 'approved', 50000, ?2, ?2),
                  ('ord_jy_1', ?1, 'jayang', 'confirmed', 'regular', 'approved', 80000, ?2, ?2)`,
        )
        .bind(ORGANIZATION_ID, now)
        .run();

      const yjCookie = await createAuthCookie('user:ext_yj_staff', 'yongjeon_staff@example.com');
      const yjStaffReq = new Request('http://localhost:5173/api/orders', {
        headers: {
          Cookie: yjCookie,
        },
      });

      const res = await getOrders(yjStaffReq);
      expect(res.status).toBe(200);
      const data = (await res.json()) as OrdersResponse;
      expect(data.items).toBeDefined();

      const shopIds = data.items.map((o) => o.shopId);
      expect(shopIds).toContain('yongjeon');
      expect(shopIds).not.toContain('jayang');
    });
  });

  // Scenario 3: 승인 전 매출 제외 (대기 문서는 Dashboard 매출에 미포함)
  describe('시나리오 3: 승인 전 대기 문서 매출 제외', () => {
    it('일반 직원은 조직 전체 사용자·권한 목록을 조회할 수 없으며 관리자는 조회 가능하다', async () => {
      const { GET } = await import('../app/api/users/route');
      const staffCookie = await createAuthCookie('user:ext_yj_staff', 'yongjeon_staff@example.com');
      const staff = await GET(new Request('http://localhost/api/users', { headers: { Cookie: staffCookie } }));
      expect(staff.status).toBe(403);
      expect(await staff.text()).not.toContain(OWNER_EMAIL);
      const ownerCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const owner = await GET(new Request('http://localhost/api/users', { headers: { Cookie: ownerCookie } }));
      expect(owner.status).toBe(200);
      expect(await owner.text()).toContain(OWNER_EMAIL);
    });

    it('대기(pending) 상태의 정비 주문은 Dashboard 매출 합계 및 주문 수에 포함되지 않는다', async () => {
      const { GET: getDashboard } = await import('../app/api/dashboard/route');
      const now = Date.now();

      // 기존 주문 초기화 및 테스트 데이터 삽입
      await d1.prepare(`DELETE FROM service_orders WHERE organization_id = ?1`).bind(ORGANIZATION_ID).run();

      // approved 1건 (100,000원), pending 1건 (200,000원)
      await d1
        .prepare(
          `INSERT INTO service_orders (id, organization_id, shop_id, shop_certainty, service_type, status, total_amount, created_at, updated_at)
           VALUES ('ord_app_1', ?1, 'yongjeon', 'confirmed', 'regular', 'approved', 100000, ?2, ?2),
                  ('ord_pen_1', ?1, 'yongjeon', 'confirmed', 'regular', 'pending', 200000, ?2, ?2)`,
        )
        .bind(ORGANIZATION_ID, now)
        .run();

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const adminReq = new Request('http://localhost:5173/api/dashboard', {
        headers: {
          Cookie: adminCookie,
        },
      });

      const res = await getDashboard(adminReq);
      expect(res.status).toBe(200);
      const data = (await res.json()) as DashboardResponse;

      // 전체 매출은 approved인 100,000원만 집계되어야 함 (pending인 200,000원은 제외)
      expect(data.totalOrders).toBe(1);
      expect(data.totalRevenue).toBe(100000);
    });
  });

  // Scenario 4: 승인 후 데이터 복원 (approved 승인 시 customers, vehicles, orders에 저장 및 복호화 확인)
  describe('시나리오 4: 승인 처리 및 데이터 암호화 저장·복원', () => {
    it('검수 승인 시 고객명이 AES-GCM 256으로 암호화 저장되고 열람 시 복호화된다', async () => {
      const { PATCH: patchReview } = await import('../app/api/reviews/[id]/route');
      const { GET: getOrders } = await import('../app/api/orders/route');
      const now = Date.now();

      const docId = 'doc_approve_flow_1';
      const batchId = 'batch_approve_flow_1';
      const rawCustomerName = '홍길동';
      const rawPlate = '12가 3456';
      const rawPhone = '010-9999-8888';

      // 1. documents, extraction_jobs, review_tasks, extracted_fields 생성
      await d1
        .prepare(
          `INSERT OR REPLACE INTO document_batches (id, organization_id, shop_id, uploaded_by, status, created_at, updated_at)
           VALUES (?1, ?2, 'yongjeon', 'user:owner:shortsbogo@gmail.com', 'processed', ?3, ?3)`,
        )
        .bind(batchId, ORGANIZATION_ID, now)
        .run();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO documents (id, organization_id, shop_id, batch_id, original_object_key, original_file_name, mime_type, sha256, created_at, updated_at)
           VALUES (?1, ?2, 'yongjeon', ?3, 'obj_flow_1', 'flow.jpg', 'image/jpeg', 'sha_flow_1', ?4, ?4)`,
        )
        .bind(docId, ORGANIZATION_ID, batchId, now)
        .run();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO extraction_jobs (id, organization_id, shop_id, document_id, provider, mode, status, created_at, updated_at)
           VALUES ('job_1', ?1, 'yongjeon', ?2, 'gemini', 'auto', 'completed', ?3, ?3)`,
        )
        .bind(ORGANIZATION_ID, docId, now)
        .run();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO review_tasks (id, organization_id, shop_id, document_id, status, reason_codes_json, created_at, updated_at)
           VALUES ('rt_flow_1', ?1, 'yongjeon', ?2, 'pending', '[]', ?3, ?3)`,
        )
        .bind(ORGANIZATION_ID, docId, now)
        .run();

      const encName = await encryptValue(rawCustomerName, TEST_ENCRYPTION_KEY);
      const encPlate = await encryptValue(rawPlate, TEST_ENCRYPTION_KEY);
      const encPhone = await encryptValue(rawPhone, TEST_ENCRYPTION_KEY);

      await d1
        .prepare(
          `INSERT OR REPLACE INTO extracted_fields (id, organization_id, shop_id, document_id, job_id, field_key, raw_value, normalized_value, confidence, bounding_box_json, validation_status, created_at, updated_at)
           VALUES ('fld_1', ?1, 'yongjeon', ?2, 'job_1', 'customer_name', ?3, ?3, 0.95, '{}', 'valid', ?4, ?4),
                  ('fld_2', ?1, 'yongjeon', ?2, 'job_1', 'vehicle_plate', ?5, ?5, 0.95, '{}', 'valid', ?4, ?4),
                  ('fld_3', ?1, 'yongjeon', ?2, 'job_1', 'phone', ?6, ?6, 0.95, '{}', 'valid', ?4, ?4),
                  ('fld_4', ?1, 'yongjeon', ?2, 'job_1', 'amount', '75,000', '75000', 0.99, '{}', 'valid', ?4, ?4),
                  ('fld_5', ?1, 'yongjeon', ?2, 'job_1', 'service_date', '2026-09-06', '2026-09-06', 0.99, '{}', 'valid', ?4, ?4)`,
        )
        .bind(ORGANIZATION_ID, docId, encName, now, encPlate, encPhone)
        .run();

      // 2. 승인 요청 실행 (관리자)
      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      // 잘못된 날짜를 승인하려 해도 DB의 상태는 pending 그대로여야 한다.
      const invalidDateRes = await patchReview(new Request(`http://localhost:5173/api/reviews/${docId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          status: 'approved',
          fields: [{ id: 'fld_5', key: 'service_date', correctedValue: '2026-02-30' }],
        }),
      }), { params: Promise.resolve({ id: docId }) });
      expect(invalidDateRes.status).toBe(400);
      const beforeApproval = await d1.prepare('SELECT status FROM review_tasks WHERE document_id = ?')
        .bind(docId).first<{ status: string }>();
      expect(beforeApproval?.status).toBe('pending');

      const approveReq = new Request(`http://localhost:5173/api/reviews/${docId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          status: 'approved',
          fields: [
            { id: 'fld_1', key: 'customer_name' },
            { id: 'fld_2', key: 'vehicle_plate' },
            { id: 'fld_3', key: 'phone' },
            { id: 'fld_4', key: 'amount' },
            { id: 'fld_5', key: 'service_date' },
          ],
        }),
      });

      const approveRes = await patchReview(approveReq, {
        params: Promise.resolve({ id: docId }),
      });
      expect(approveRes.status).toBe(200);

      // 3. DB에 직접 저장된 고객명이 암호화되어 평문이 아닌지 확인
      const dbCustomer = await d1
        .prepare(`SELECT name, phone_encrypted FROM customers WHERE organization_id = ?1 ORDER BY created_at DESC LIMIT 1`)
        .bind(ORGANIZATION_ID)
        .first<{ name: string; phone_encrypted: string }>();

      expect(dbCustomer).toBeDefined();
      expect(dbCustomer!.name).not.toBe(rawCustomerName);
      expect(dbCustomer!.name.startsWith('v1:')).toBe(true);

      // 4. GET /api/orders 호출 시 관리자는 복호화된 '홍길동'을 수신하는지 확인
      const ordersReq = new Request('http://localhost:5173/api/orders', {
        headers: {
          Cookie: adminCookie,
        },
      });

      const ordersRes = await getOrders(ordersReq);
      expect(ordersRes.status).toBe(200);
      const ordersData = (await ordersRes.json()) as OrdersResponse;
      const approvedOrder = ordersData.items.find((o) => o.customerName === rawCustomerName);
      expect(approvedOrder).toBeDefined();
      expect(approvedOrder!.customerName).toBe('홍길동');

      // 5. [신규 왕복 검증] 등록된 차량의 plate_digits_hash 확인 및 lookup-plate 호출 시 single_match 확인
      const dbVehicle = await d1
        .prepare(`SELECT plate_digits_hash FROM vehicles WHERE organization_id = ?1 ORDER BY created_at DESC LIMIT 1`)
        .bind(ORGANIZATION_ID)
        .first<{ plate_digits_hash: string | null }>();

      expect(dbVehicle).toBeDefined();
      expect(dbVehicle!.plate_digits_hash).not.toBeNull();
      expect(typeof dbVehicle!.plate_digits_hash).toBe('string');

      const { POST: postLookupPlate } = await import('../app/api/vehicles/lookup-plate/route');
      const lookupReq = new Request('http://localhost:5173/api/vehicles/lookup-plate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({ plateText: rawPlate }),
      });

      const lookupRes = await postLookupPlate(lookupReq);
      const lookupData = (await lookupRes.json()) as {
        status: string;
        matchType: string;
        candidate: {
          fullPlate: string;
          customerName: string;
        };
        plateDigits: string;
      };

      expect(lookupData.status).toBe('single_match');
      expect(lookupData.matchType).toBe('exact_4');
      expect(lookupData.candidate).toBeDefined();
      expect(lookupData.candidate.fullPlate).toBe('12가 3456');
      expect(lookupData.candidate.customerName).toBe('홍길동');
      expect(lookupData.plateDigits).toBe('3456');
    });
  });

  // Scenario 5: 동일 문서 중복 승인 시 409 Conflict 처리
  describe('시나리오 5: 중복 승인 방지 (409 Conflict)', () => {
    it('이미 승인 완료된 문서를 다시 승인 요청하면 409 Conflict를 반환한다', async () => {
      const { PATCH: patchReview } = await import('../app/api/reviews/[id]/route');
      const docId = 'doc_approve_flow_1';

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const duplicateReq = new Request(`http://localhost:5173/api/reviews/${docId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({ status: 'approved' }),
      });

      const res = await patchReview(duplicateReq, {
        params: Promise.resolve({ id: docId }),
      });

      expect(res.status).toBe(409);
      const json = (await res.json()) as JsonErrorResponse;
      expect(json.error).toContain('이미 처리된 검수 문서');
    });
  });

  // Scenario 6: Gemini API 키 및 DATA_ENCRYPTION_KEY 누락 시 Fail-Fast
  describe('시나리오 6: 필수 환경변수 누락 시 Fail-Fast (503)', () => {
    it('DATA_ENCRYPTION_KEY가 누락되었을 때 PATCH /api/reviews/[id]는 503을 반환한다', async () => {
      const { PATCH: patchReview } = await import('../app/api/reviews/[id]/route');

      // 임시로 키 제거
      const originalKey = mockEnv.DATA_ENCRYPTION_KEY;
      mockEnv.DATA_ENCRYPTION_KEY = undefined;

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const req = new Request(`http://localhost:5173/api/reviews/any_id`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({ status: 'approved' }),
      });

      const res = await patchReview(req, {
        params: Promise.resolve({ id: 'any_id' }),
      });

      expect(res.status).toBe(503);
      const json = (await res.json()) as JsonErrorResponse;
      expect(json.error).toContain('DATA_ENCRYPTION_KEY가 설정되지 않아');

      // 복구
      mockEnv.DATA_ENCRYPTION_KEY = originalKey;
    });

    it('GEMINI_API_KEY가 누락되었을 때 POST /api/extractions는 503을 반환한다', async () => {
      const { POST: postExtractions } = await import('../app/api/extractions/route');

      // mockEnv.GEMINI_API_KEY 미설정 상태
      const formData = new FormData();
      formData.append('shopId', 'yongjeon');

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const req = new Request('http://localhost:5173/api/extractions', {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
        },
        body: formData,
      });

      const res = await postExtractions(req);
      expect(res.status).toBe(503);
      const json = (await res.json()) as JsonErrorResponse;
      expect(json.error).toContain('Gemini API 키가 아직 연결되지 않았습니다');
    });
  });

  describe('Track A: 운영 모드 암호화 및 AI 실패 회귀', () => {
    it('운영 모드에서 암호화 키 누락 시 기본값 없이 사진 등록·검수 모두 503으로 차단한다', async () => {
      const { POST } = await import('../app/api/extractions/route');
      const { PATCH } = await import('../app/api/reviews/[id]/route');
      const originalKey = mockEnv.DATA_ENCRYPTION_KEY;
      const cookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      try {
        mockEnv.DATA_ENCRYPTION_KEY = undefined;
        vi.stubEnv('DATA_ENCRYPTION_KEY', '');
        // Apply the production condition explicitly (the old fallback triggered outside test mode).
        vi.stubEnv('NODE_ENV', 'production');
        const form = new FormData();
        form.set('shopId', 'yongjeon');
        const response = await POST(new Request('http://localhost/api/extractions', {
          method: 'POST', headers: { Cookie: cookie }, body: form,
        }));
        expect(response.status).toBe(503);
        expect((await response.json() as JsonErrorResponse).error).toContain('DATA_ENCRYPTION_KEY');
        const review = await PATCH(new Request('http://localhost/api/reviews/missing', {
          method: 'PATCH', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'approved' }),
        }), { params: Promise.resolve({ id: 'missing' }) });
        expect(review.status).toBe(503);
      } finally {
        mockEnv.DATA_ENCRYPTION_KEY = originalKey;
        vi.unstubAllEnvs();
      }
    });

    it('AI 서비스 실패 시 원본 검수만 등록하고 공란·신뢰도 0을 저장하며 불완전 승인과 매출 반영을 차단한다', async () => {
      const { POST } = await import('../app/api/extractions/route');
      const { PATCH } = await import('../app/api/reviews/[id]/route');
      const cookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const originalFetch = globalThis.fetch;
      const originalKey = mockEnv.GEMINI_API_KEY;
      const originalBase = mockEnv.GEMINI_BASE_URL;
      const before = await d1.prepare('SELECT COUNT(*) AS cnt FROM service_orders').first<{ cnt: number }>();
      mockEnv.GEMINI_API_KEY = 'synthetic-test-key';
      mockEnv.GEMINI_BASE_URL = 'https://gemini-fixture.invalid';
      const aiCalls = vi.fn();
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://gemini-fixture.invalid/')) {
          aiCalls();
          return new Response('synthetic upstream failure', { status: 503 });
        }
        return originalFetch(input, init);
      });
      try {
        const form = new FormData();
        form.set('shopId','yongjeon');
        form.append('files', new File([new Uint8Array([137,80,78,71,13,10,26,10])],'fixture.png',{ type:'image/png' }));
        const response = await POST(new Request('http://localhost/api/extractions', { method:'POST', headers:{ Cookie:cookie }, body:form }));
        expect(response.status).toBe(200);
        const payload = await response.json() as { manualReviewCount: number; succeeded: number; documents: { id:string }[] };
        expect(aiCalls).toHaveBeenCalled();
        expect(payload.manualReviewCount).toBe(1);
        expect(payload.succeeded).toBe(1);
        const id = payload.documents[0].id;
        const rows = await d1.prepare('SELECT raw_value, normalized_value, confidence, validation_status FROM extracted_fields WHERE document_id=?').bind(id).all();
        expect(rows.results).toHaveLength(9);
        for (const row of rows.results) {
          expect(row).toMatchObject({ raw_value:null, normalized_value:null, confidence:0, validation_status:'review' });
        }
        const job = await d1.prepare('SELECT status FROM extraction_jobs WHERE document_id=?').bind(id).first<{ status:string }>();
        expect(job?.status).toBe('fallback_review');
        const review = await PATCH(new Request('http://localhost/api/reviews/'+id, {
          method:'PATCH', headers:{ Cookie:cookie, 'Content-Type':'application/json' }, body:JSON.stringify({status:'approved'}),
        }), { params:Promise.resolve({id}) });
        expect(review.status).toBe(400);
        const after = await d1.prepare('SELECT COUNT(*) AS cnt FROM service_orders').first<{ cnt:number }>();
        expect(after?.cnt).toBe(before?.cnt);
        const state = await d1.prepare('SELECT status FROM review_tasks WHERE document_id=?').bind(id).first<{ status:string }>();
        expect(state?.status).toBe('pending');
        // Clean only this synthetic fixture so later scenarios are independent.
        await d1.prepare('UPDATE review_tasks SET status=? WHERE document_id=?').bind('rejected', id).run();
      } finally {
        mockEnv.GEMINI_API_KEY = originalKey;
        mockEnv.GEMINI_BASE_URL = originalBase;
        vi.unstubAllGlobals();
      }
    });
  });

  // Scenario 7: Excel 5개 시트 생성 및 합계 일치 검증
  describe('시나리오 7: Excel 5개 시트 생성 및 합계 일치 검증', () => {
    it('/api/excel 엔드포인트가 5개 시트 엑셀을 생성하고 승인된 매출 합계와 일치한다', async () => {
      const { GET: getExcel } = await import('../app/api/excel/route');

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const req = new Request('http://localhost:5173/api/excel', {
        headers: {
          Cookie: adminCookie,
        },
      });

      const res = await getExcel(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('spreadsheetml');

      const arrayBuffer = await res.arrayBuffer();
      expect(arrayBuffer.byteLength).toBeGreaterThan(0);

      const inspection = inspectLegacyWorkbook(arrayBuffer);
      expect(inspection.missingSheets).toHaveLength(0);
      expect(inspection.sheetNames).toEqual([
        '정비내역',
        '정비항목',
        '고객목록',
        '렌트리스',
        '기준정보',
      ]);

      // DB에 승인된 매출 합계와 엑셀의 revenue가 일치하는지 확인
      const dbSum = await d1
        .prepare(`SELECT COALESCE(SUM(total_amount), 0) as total FROM service_orders WHERE organization_id = ?1 AND status = 'approved'`)
        .bind(ORGANIZATION_ID)
        .first<{ total: number }>();

      expect(inspection.revenue).toBe(dbSum!.total);
    });

    it('POST /api/excel preview 모드는 기존 데이터를 변경하지 않고 구조만 반환한다', async () => {
      const { POST: postExcel } = await import('../app/api/excel/route');

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const wb = XLSX.utils.book_new();
      const orderRows = [
        { 정비번호: 'O-PREV-1', 정비일: '2026-09-15', 매장: '진바이크 용전센터', 차종: 'PCX125', 합계금액: 50000 },
      ];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(orderRows), '정비내역');

      const fileBytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const formData = new FormData();
      formData.append('file', new File([fileBytes], 'test_preview.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      formData.append('mode', 'preview');

      const req = new Request('http://localhost:5173/api/excel', {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: formData,
      });

      const res = await postExcel(req);
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.orderCount).toBe(1);
      expect(json.revenue).toBe(50000);
      expect(json.verified).toBe(false);
      expect(json.message).toContain('미리보기');
    });

    it('POST /api/excel commit 모드는 엑셀 데이터를 DB에 적재하고 동일 파일 재요청 시 중복 스킵한다', async () => {
      const { POST: postExcel } = await import('../app/api/excel/route');

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const wb = XLSX.utils.book_new();
      const orderRows = [
        {
          정비번호: 'O-COMM-101',
          정비일: '2026-09-18',
          매장: '진바이크 용전센터',
          고객명: '엑셀테스트고객',
          차종: '혼다 PCX125',
          차량번호: '99가 1111',
          합계금액: 75000,
        },
        {
          정비번호: 'O-COMM-102',
          정비일: '2026-09-18',
          매장: '진바이크 용전센터',
          고객명: '엑셀테스트고객2',
          차종: '야마하 NMAX',
          차량번호: '88나 2222',
          합계금액: 130000,
        },
      ];
      const itemRows = [
        { 정비번호: 'O-COMM-101', 작업명: '엔진오일 및 필터 교환', 금액: 75000 },
        { 정비번호: 'O-COMM-102', 작업명: '구동계 점검', 금액: 130000 },
      ];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(orderRows), '정비내역');
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(itemRows), '정비항목');

      const fileBytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });

      // 1회차: 신규 적재
      const formData1 = new FormData();
      formData1.append('file', new File([fileBytes], 'test_commit.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      formData1.append('mode', 'commit');

      const req1 = new Request('http://localhost:5173/api/excel', {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: formData1,
      });

      const res1 = await postExcel(req1);
      expect(res1.status).toBe(200);
      const json1 = (await res1.json()) as any;
      expect(json1.insertedCount).toBe(2);
      expect(json1.skippedCount).toBe(0);
      expect(json1.errorCount).toBe(0);

      // DB 적재 및 PII 암호화 확인
      const ordersInDb = await d1
        .prepare(`SELECT * FROM service_orders WHERE idempotency_key LIKE 'excel:%'`)
        .all<any>();
      expect(ordersInDb.results.length).toBeGreaterThanOrEqual(2);

      // 차량 번호판이 암호화(v1:...)되어 저장되었는지 확인
      const vehiclesInDb = await d1
        .prepare(`SELECT * FROM vehicles WHERE plate_hash IS NOT NULL AND plate_encrypted IS NOT NULL`)
        .all<any>();
      expect(vehiclesInDb.results.length).toBeGreaterThanOrEqual(2);
      for (const v of vehiclesInDb.results) {
        expect(v.plate_encrypted).toMatch(/^v1:/);
      }

      // 2회차: 동일 파일 재전송 -> idempotency_key에 의해 2건 모두 skippedCount로 처리
      const formData2 = new FormData();
      formData2.append('file', new File([fileBytes], 'test_commit.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      formData2.append('mode', 'commit');

      const req2 = new Request('http://localhost:5173/api/excel', {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: formData2,
      });

      const res2 = await postExcel(req2);
      expect(res2.status).toBe(200);
      const json2 = (await res2.json()) as any;
      expect(json2.insertedCount).toBe(0);
      expect(json2.skippedCount).toBe(2);
      expect(json2.errorCount).toBe(0);
    });

    it('POST /api/excel commit 모드는 음수 및 1억원 초과 금액 행을 거부하고 errors에 기록한다', async () => {
      const { POST: postExcel } = await import('../app/api/excel/route');

      const adminCookie = await createAuthCookie('user:owner:shortsbogo@gmail.com', 'shortsbogo@gmail.com');
      const wb = XLSX.utils.book_new();
      const orderRows = [
        {
          정비번호: 'O-ERR-NEG',
          정비일: '2026-09-19',
          매장: '진바이크 용전센터',
          고객명: '음수고객',
          차종: 'PCX',
          합계금액: -10000, // 음수 금액 거부 대상
        },
        {
          정비번호: 'O-ERR-MAX',
          정비일: '2026-09-19',
          매장: '진바이크 용전센터',
          고객명: '초과고객',
          차종: '골드윙',
          합계금액: 200_000_000, // 1억원 초과 거부 대상
        },
      ];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(orderRows), '정비내역');

      const fileBytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const formData = new FormData();
      formData.append('file', new File([fileBytes], 'test_errors.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      formData.append('mode', 'commit');

      const req = new Request('http://localhost:5173/api/excel', {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: formData,
      });

      const res = await postExcel(req);
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.insertedCount).toBe(0);
      expect(json.errorCount).toBe(2);
      expect(json.errors).toHaveLength(2);
      expect(json.errors[0].error).toContain('유효하지 않은 금액');
    });

    it('POST /api/excel은 excel_import 권한이 없는 사용자(viewer)를 403으로 거부한다', async () => {
      const { POST: postExcel } = await import('../app/api/excel/route');

      const viewerUserId = 'user:test-viewer-excel';
      const viewerEmail = 'viewer-excel@test.local';
      const now = Date.now();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO users (id, organization_id, external_user_id, email, display_name, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, '뷰어', 'active', ?5, ?5)`,
        )
        .bind(viewerUserId, ORGANIZATION_ID, 'ext:viewer-excel', viewerEmail, now)
        .run();

      await d1
        .prepare(
          `INSERT OR REPLACE INTO user_shop_roles (id, organization_id, user_id, shop_id, role, role_id, created_at, updated_at)
           VALUES ('usr_role_excel_viewer', ?1, ?2, 'yongjeon', 'viewer', 'role:viewer', ?3, ?3)`,
        )
        .bind(ORGANIZATION_ID, viewerUserId, now)
        .run();

      const viewerCookie = await createAuthCookie(viewerUserId, viewerEmail);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ 합계: 10000 }]), '정비내역');

      const fileBytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const formData = new FormData();
      formData.append('file', new File([fileBytes], 'test.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));

      const req = new Request('http://localhost:5173/api/excel', {
        method: 'POST',
        headers: { Cookie: viewerCookie },
        body: formData,
      });

      const res = await postExcel(req);
      expect(res.status).toBe(403);
    });
  });

  // Scenario 8: orders 커서 페이지네이션
  describe('시나리오 8: orders 커서 페이지네이션', () => {
    it('205건(같은 created_at 3건씩 묶음)을 limit=50으로 순회하면 누락·중복 0건이다', async () => {
      const now = Date.now();
      await clearAllOrders();

      // created_at을 3건씩 같게 만들어 50건 페이지 경계가 동일 시각 묶음 한가운데에 걸리게 한다
      const seeded: SeedOrder[] = [];
      for (let i = 1; i <= 205; i++) {
        seeded.push({
          id: `ord_bulk_${String(i).padStart(3, '0')}`,
          createdAt: now + Math.floor(i / 3),
        });
      }
      await insertOrders(seeded);

      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const { ids, pageSizes } = await traverseAllOrders(adminCookie, 'limit=50');

      expect(pageSizes).toEqual([50, 50, 50, 50, 5]);
      expect(ids).toHaveLength(205);
      expect(new Set(ids).size).toBe(205);
      expect([...ids].sort()).toEqual(seeded.map((order) => order.id).sort());
    });

    it('created_at이 모두 같은 7건을 limit=3으로 순회해도 경계 누락 없이 id 내림차순이다', async () => {
      const sameTime = Date.now();
      await clearAllOrders();

      const seeded = Array.from({ length: 7 }, (_, index) => ({
        id: `ord_tie_${index + 1}`,
        createdAt: sameTime,
      }));
      await insertOrders(seeded);

      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const { ids, pageSizes } = await traverseAllOrders(adminCookie, 'limit=3');

      expect(pageSizes).toEqual([3, 3, 1]);
      expect(ids).toEqual([
        'ord_tie_7',
        'ord_tie_6',
        'ord_tie_5',
        'ord_tie_4',
        'ord_tie_3',
        'ord_tie_2',
        'ord_tie_1',
      ]);
    });

    it('limit 미지정은 50건, 0·음수는 1건, 101 이상은 100건으로 보정한다', async () => {
      const now = Date.now();
      await clearAllOrders();
      await insertOrders(
        Array.from({ length: 120 }, (_, index) => ({
          id: `ord_limit_${index + 1}`,
          createdAt: now + index,
        })),
      );

      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const cases: Array<[string, number]> = [
        ['', 50],
        ['limit=0', 1],
        ['limit=-7', 1],
        ['limit=101', 100],
        ['limit=abc', 50],
      ];
      for (const [query, expected] of cases) {
        const res = await fetchOrdersPage(adminCookie, query);
        expect(res.status).toBe(200);
        const data = (await res.json()) as OrdersResponse;
        expect(data.items, query).toHaveLength(expected);
        expect(data.nextCursor, query).not.toBeNull();
      }
    });

    it('잘못된 cursor·날짜·상태 파라미터는 400을 반환한다', async () => {
      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      for (const query of [
        'cursor=invalid!!',
        'from=2026-13-01',
        'from=2026-09-30&to=2026-09-01',
        'status=deleted',
      ]) {
        const res = await fetchOrdersPage(adminCookie, query);
        expect(res.status, query).toBe(400);
      }
    });

    it('기간 필터는 정비일이 없으면 created_at의 한국 시간 날짜로 판단한다', async () => {
      await clearAllOrders();
      await insertOrders([
        // UTC 2026-09-28 00:30 = KST 2026-09-28 09:30
        { id: 'ord_kst_utc0030', createdAt: Date.UTC(2026, 8, 28, 0, 30), serviceDate: null },
        // UTC 2026-09-27 15:30 = KST 2026-09-28 00:30 (UTC 날짜로는 27일)
        { id: 'ord_kst_utc1530', createdAt: Date.UTC(2026, 8, 27, 15, 30), serviceDate: null },
        // 정비일이 있으면 created_at과 무관하게 정비일 기준
        { id: 'ord_kst_service', createdAt: Date.UTC(2026, 8, 28, 3, 0), serviceDate: '2026-09-20' },
      ]);

      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const idsFor = async (query: string) => {
        const res = await fetchOrdersPage(adminCookie, query);
        expect(res.status).toBe(200);
        return ((await res.json()) as OrdersResponse).items.map((item) => item.id).sort();
      };

      expect(await idsFor('from=2026-09-28&to=2026-09-28')).toEqual([
        'ord_kst_utc0030',
        'ord_kst_utc1530',
      ]);
      expect(await idsFor('from=2026-09-27&to=2026-09-27')).toEqual([]);
      expect(await idsFor('from=2026-09-20&to=2026-09-20')).toEqual(['ord_kst_service']);
    });

    it('status 필터는 해당 상태 전표만 반환한다', async () => {
      const now = Date.now();
      await clearAllOrders();
      await insertOrders([
        { id: 'ord_status_approved', createdAt: now + 2, status: 'approved' },
        { id: 'ord_status_review', createdAt: now + 1, status: 'review' },
      ]);

      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const res = await fetchOrdersPage(adminCookie, 'status=review');
      const data = (await res.json()) as OrdersResponse;
      expect(data.items.map((item) => item.id)).toEqual(['ord_status_review']);
      expect(data.nextCursor).toBeNull();
    });

    it('child 데이터를 주문별로 매핑하고 다른 organization/shop 행을 제외한다', async () => {
      const { GET: getOrders } = await import('../app/api/orders/route');
      const now = Date.now();
      const otherOrganizationId = 'org:orders-scope-regression';

      await clearAllOrders();
      await d1
        .prepare(
          `INSERT OR IGNORE INTO organizations (id, name, created_at, updated_at)
           VALUES (?1, 'Orders Scope Regression', ?2, ?2)`,
        )
        .bind(otherOrganizationId, now)
        .run();

      await d1.batch([
        d1
          .prepare(
            `INSERT INTO service_orders
               (id, organization_id, shop_id, shop_certainty, service_type, status, total_amount, created_at, updated_at)
             VALUES (?1, ?2, 'yongjeon', 'confirmed', 'regular', 'approved', 30000, ?3, ?3)`,
          )
          .bind('ord_child_a', ORGANIZATION_ID, now + 2),
        d1
          .prepare(
            `INSERT INTO service_orders
               (id, organization_id, shop_id, shop_certainty, service_type, status, total_amount, created_at, updated_at)
             VALUES (?1, ?2, 'yongjeon', 'confirmed', 'regular', 'approved', 0, ?3, ?3)`,
          )
          .bind('ord_child_empty', ORGANIZATION_ID, now + 1),
      ]);

      await d1.batch([
        d1
          .prepare(
            `INSERT INTO service_items
               (id, organization_id, shop_id, service_order_id, normalized_name, quantity, unit_price, amount, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6, ?7, ?7)`,
          )
          .bind(
            'item_child_valid',
            ORGANIZATION_ID,
            'yongjeon',
            'ord_child_a',
            '엔진오일',
            30000,
            now,
          ),
        d1
          .prepare(
            `INSERT INTO service_items
               (id, organization_id, shop_id, service_order_id, normalized_name, quantity, unit_price, amount, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, 1, 1, ?6, ?6)`,
          )
          .bind(
            'item_child_other_org',
            otherOrganizationId,
            'yongjeon',
            'ord_child_a',
            'other-org-item',
            now,
          ),
        d1
          .prepare(
            `INSERT INTO service_items
               (id, organization_id, shop_id, service_order_id, normalized_name, quantity, unit_price, amount, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, 1, 1, ?6, ?6)`,
          )
          .bind(
            'item_child_other_shop',
            ORGANIZATION_ID,
            'jayang',
            'ord_child_a',
            'other-shop-item',
            now,
          ),
        d1
          .prepare(
            `INSERT INTO payments
               (id, organization_id, shop_id, service_order_id, method, amount, paid_at, note, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'card', ?5, ?6, ?7, ?6, ?6)`,
          )
          .bind(
            'payment_child_valid',
            ORGANIZATION_ID,
            'yongjeon',
            'ord_child_a',
            30000,
            now,
            'valid-payment',
          ),
        d1
          .prepare(
            `INSERT INTO payments
               (id, organization_id, shop_id, service_order_id, method, amount, paid_at, note, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'cash', 1, ?5, ?6, ?5, ?5)`,
          )
          .bind(
            'payment_child_other_org',
            otherOrganizationId,
            'yongjeon',
            'ord_child_a',
            now,
            'other-org-payment',
          ),
        d1
          .prepare(
            `INSERT INTO payments
               (id, organization_id, shop_id, service_order_id, method, amount, paid_at, note, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'transfer', 1, ?5, ?6, ?5, ?5)`,
          )
          .bind(
            'payment_child_other_shop',
            ORGANIZATION_ID,
            'jayang',
            'ord_child_a',
            now,
            'other-shop-payment',
          ),
      ]);

      const adminCookie = await createAuthCookie(
        'user:owner:shortsbogo@gmail.com',
        'shortsbogo@gmail.com',
      );
      const res = await getOrders(
        new Request('http://localhost:5173/api/orders', {
          headers: { Cookie: adminCookie },
        }),
      );

      expect(res.status).toBe(200);
      const data = (await res.json()) as OrdersResponse;
      const populatedOrder = data.items.find((order) => order.id === 'ord_child_a');
      const emptyOrder = data.items.find(
        (order) => order.id === 'ord_child_empty',
      );

      expect(populatedOrder?.items).toEqual([
        {
          normalized_name: '엔진오일',
          quantity: 1,
          unit_price: 30000,
          amount: 30000,
        },
      ]);
      expect(populatedOrder?.payments).toEqual([
        {
          method: 'card',
          amount: 30000,
          paid_at: now,
          note: 'valid-payment',
        },
      ]);
      expect(emptyOrder?.items).toEqual([]);
      expect(emptyOrder?.payments).toEqual([]);
    });

    it('지점 권한이 다른 사용자는 자기 지점 전표만 받고 권한 밖 shopId는 빈 결과다 (타 지점 누출 방지)', async () => {
      const { GET: getOrders } = await import('../app/api/orders/route');
      const now = Date.now();

      // 기존 주문 초기화
      await clearAllOrders();

      // 용전센터 10건, 자양센터 5건 생성
      const stmts = [];
      for (let i = 1; i <= 10; i++) {
        stmts.push(
          d1.prepare(
            `INSERT INTO service_orders (id, organization_id, shop_id, shop_certainty, service_type, status, total_amount, created_at, updated_at)
             VALUES (?, ?, 'yongjeon', 'confirmed', 'regular', 'approved', 10000, ?, ?)`,
          ).bind(`ord_scope_yj_${i}`, ORGANIZATION_ID, now + i, now + i),
        );
      }
      for (let i = 1; i <= 5; i++) {
        stmts.push(
          d1.prepare(
            `INSERT INTO service_orders (id, organization_id, shop_id, shop_certainty, service_type, status, total_amount, created_at, updated_at)
             VALUES (?, ?, 'jayang', 'confirmed', 'regular', 'approved', 20000, ?, ?)`,
          ).bind(`ord_scope_jy_${i}`, ORGANIZATION_ID, now + i, now + i),
        );
      }
      await d1.batch(stmts);

      // 용전센터 직원 쿠키로 조회
      const yjCookie = await createAuthCookie('user:ext_yj_staff', 'yongjeon_staff@example.com');
      const yjReq = new Request('http://localhost:5173/api/orders', {
        headers: { Cookie: yjCookie },
      });

      const yjRes = await getOrders(yjReq);
      expect(yjRes.status).toBe(200);
      const yjData = (await yjRes.json()) as OrdersResponse;

      // 전체 15건 중 자기 지점(용전 10건)만 반환되어야 함
      expect(yjData.items).toHaveLength(10);
      expect(yjData.nextCursor).toBeNull();
      expect(yjData.items.every((o) => o.shopId === 'yongjeon')).toBe(true);

      // 권한 없는 지점(자양)을 shopId로 지정해도 빈 결과
      const blockedRes = await fetchOrdersPage(yjCookie, 'shopId=jayang');
      expect(blockedRes.status).toBe(200);
      const blockedData = (await blockedRes.json()) as OrdersResponse;
      expect(blockedData.items).toEqual([]);
      expect(blockedData.nextCursor).toBeNull();

      // 커서 페이지를 넘겨도 타 지점 전표가 섞이지 않는다
      const pagedYj = await traverseAllOrders(yjCookie, 'limit=3');
      expect(pagedYj.ids).toHaveLength(10);
      expect(pagedYj.ids.every((id) => id.startsWith('ord_scope_yj_'))).toBe(true);

      // 관리자의 지점 필터는 해당 지점만 반환
      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const jayangRes = await fetchOrdersPage(adminCookie, 'shopId=jayang');
      const jayangData = (await jayangRes.json()) as OrdersResponse;
      expect(jayangData.items).toHaveLength(5);
      expect(jayangData.items.every((o) => o.shopId === 'jayang')).toBe(true);
    });
  });

  // Scenario 9: dashboard paymentBreakdown·exportableOrders 전체 기준 집계
  describe('시나리오 9: 대시보드 결제수단 합계는 목록 페이지와 무관하게 전체 기준이다', () => {
    it('승인 건 결제를 수단별로 전체 집계하고 3종 외 값은 other, 음수는 상쇄한다', async () => {
      const { GET: getDashboard } = await import('../app/api/dashboard/route');
      const now = Date.now();
      await clearAllOrders();

      // 승인 60건(카드 1,000원씩) — 목록 첫 페이지(limit=10)보다 많다
      const approved: SeedOrder[] = Array.from({ length: 60 }, (_, index) => ({
        id: `ord_pay_${index + 1}`,
        createdAt: now + index,
        totalAmount: 1000,
      }));
      await insertOrders([
        ...approved,
        { id: 'ord_pay_mixed', createdAt: now + 100, totalAmount: 0 },
        { id: 'ord_pay_review', createdAt: now + 101, status: 'review', totalAmount: 9999 },
        { id: 'ord_pay_jayang', shopId: 'jayang', createdAt: now + 102, totalAmount: 700 },
      ]);

      const payment = (id: string, orderId: string, method: string, amount: number, shopId = 'yongjeon') =>
        d1
          .prepare(
            `INSERT INTO payments
               (id, organization_id, shop_id, service_order_id, method, amount, paid_at, note, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?7, ?7)`,
          )
          .bind(id, ORGANIZATION_ID, shopId, orderId, method, amount, now);

      await d1.batch([
        ...approved.map((order) => payment(`p_${order.id}`, order.id, 'card', 1000)),
        payment('p_mixed_cash', 'ord_pay_mixed', 'cash', 3000),
        payment('p_mixed_transfer', 'ord_pay_mixed', 'transfer', 2000),
        payment('p_mixed_rental', 'ord_pay_mixed', 'rental_billing', 4000),
        payment('p_mixed_other', 'ord_pay_mixed', 'other', 600),
        payment('p_mixed_unknown', 'ord_pay_mixed', 'mystery_method', 400),
        payment('p_mixed_negative', 'ord_pay_mixed', 'card', -500),
        payment('p_review_card', 'ord_pay_review', 'card', 9999),
        payment('p_jayang_cash', 'ord_pay_jayang', 'cash', 700, 'jayang'),
      ]);

      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);

      // 목록은 첫 페이지 10건만 받지만 집계는 영향을 받지 않아야 한다
      const pageRes = await fetchOrdersPage(adminCookie, 'limit=10');
      expect(((await pageRes.json()) as OrdersResponse).items).toHaveLength(10);

      const res = await getDashboard(
        new Request('http://localhost:5173/api/dashboard', {
          headers: { Cookie: adminCookie },
        }),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as DashboardResponse;

      expect(data.paymentBreakdown).toEqual({
        card: 60 * 1000 - 500,
        cash: 3000 + 700,
        transfer: 2000,
        rentalBilling: 4000,
        other: 600 + 400,
      });
      // 승인 62건 (review 1건 제외), 관리자는 전 지점 내보내기 가능
      expect(data.totalOrders).toBe(62);
      expect(data.exportableOrders).toBe(62);
    });

    it('지점 직원은 자기 지점 결제만 집계된다', async () => {
      const { GET: getDashboard } = await import('../app/api/dashboard/route');
      const yjCookie = await createAuthCookie('user:ext_yj_staff', 'yongjeon_staff@example.com');

      const res = await getDashboard(
        new Request('http://localhost:5173/api/dashboard', {
          headers: { Cookie: yjCookie },
        }),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as DashboardResponse;

      // 이전 테스트 데이터 중 자양 현금 700원은 제외
      expect(data.paymentBreakdown.cash).toBe(3000);
      expect(data.totalOrders).toBe(61);
    });
  });

  // Scenario 10: 검수 승인 금액 검증 (음수·상한 초과 차단)
  describe('시나리오 10: 검수 승인 시 음수 금액은 저장하지 않는다', () => {
    it('OCR 금액이 음수면 400으로 거절하고 아무것도 저장하지 않으며, 금액 수정 후에는 승인된다', async () => {
      const { PATCH: patchReview } = await import('../app/api/reviews/[id]/route');
      const now = Date.now();
      const docId = 'doc_negative_amount';
      const batchId = 'batch_negative_amount';

      await d1.batch([
        d1
          .prepare(
            `INSERT INTO document_batches (id, organization_id, shop_id, uploaded_by, status, created_at, updated_at)
             VALUES (?1, ?2, 'yongjeon', ?3, 'processed', ?4, ?4)`,
          )
          .bind(batchId, ORGANIZATION_ID, OWNER_USER_ID, now),
        d1
          .prepare(
            `INSERT INTO documents (id, organization_id, shop_id, batch_id, original_object_key, original_file_name, mime_type, sha256, created_at, updated_at)
             VALUES (?1, ?2, 'yongjeon', ?3, 'obj_negative', 'negative.jpg', 'image/jpeg', 'sha_negative_1', ?4, ?4)`,
          )
          .bind(docId, ORGANIZATION_ID, batchId, now),
        d1
          .prepare(
            `INSERT INTO extraction_jobs (id, organization_id, shop_id, document_id, provider, mode, status, created_at, updated_at)
             VALUES ('job_negative', ?1, 'yongjeon', ?2, 'gemini', 'auto', 'completed', ?3, ?3)`,
          )
          .bind(ORGANIZATION_ID, docId, now),
        d1
          .prepare(
            `INSERT INTO review_tasks (id, organization_id, shop_id, document_id, status, reason_codes_json, created_at, updated_at)
             VALUES ('rt_negative', ?1, 'yongjeon', ?2, 'pending', '[]', ?3, ?3)`,
          )
          .bind(ORGANIZATION_ID, docId, now),
        d1
          .prepare(
            `INSERT INTO extracted_fields (id, organization_id, shop_id, document_id, job_id, field_key, raw_value, normalized_value, confidence, bounding_box_json, validation_status, created_at, updated_at)
             VALUES ('fld_negative_amount', ?1, 'yongjeon', ?2, 'job_negative', 'amount', '-50,000', '-50,000', 0.9, '{}', 'review', ?3, ?3),
                    ('fld_negative_date', ?1, 'yongjeon', ?2, 'job_negative', 'service_date', '2026-09-20', '2026-09-20', 0.99, '{}', 'valid', ?3, ?3)`,
          )
          .bind(ORGANIZATION_ID, docId, now),
      ]);

      const adminCookie = await createAuthCookie(OWNER_USER_ID, OWNER_EMAIL);
      const approve = (fields: Array<{ id: string; key: string; correctedValue?: string }>) =>
        patchReview(
          new Request(`http://localhost:5173/api/reviews/${docId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
            body: JSON.stringify({ status: 'approved', fields }),
          }),
          { params: Promise.resolve({ id: docId }) },
        );
      const countFor = async (sql: string) =>
        (await d1.prepare(sql).bind(docId).first<{ n: number }>())?.n ?? 0;

      // 1) OCR 값 그대로 승인 → 400, 저장 0건
      const rejected = await approve([
        { id: 'fld_negative_amount', key: 'amount' },
        { id: 'fld_negative_date', key: 'service_date' },
      ]);
      expect(rejected.status).toBe(400);
      expect(((await rejected.json()) as JsonErrorResponse).error).toContain('음수 금액');

      const task = await d1
        .prepare(`SELECT status FROM review_tasks WHERE id = 'rt_negative'`)
        .first<{ status: string }>();
      expect(task?.status).toBe('pending');
      expect(await countFor(`SELECT COUNT(*) AS n FROM service_orders WHERE document_id = ?1`)).toBe(0);
      expect(
        await countFor(
          `SELECT COUNT(*) AS n FROM payments WHERE service_order_id IN (SELECT id FROM service_orders WHERE document_id = ?1)`,
        ),
      ).toBe(0);
      expect(await countFor(`SELECT COUNT(*) AS n FROM correction_logs WHERE document_id = ?1`)).toBe(0);

      // 2) 검수자가 음수로 수정해 보내도 거절
      const rejectedCorrection = await approve([
        { id: 'fld_negative_amount', key: 'amount', correctedValue: '−30,000' },
      ]);
      expect(rejectedCorrection.status).toBe(400);

      // 3) 양수로 수정하면 승인되고 금액이 그대로 저장된다
      const approved = await approve([
        { id: 'fld_negative_amount', key: 'amount', correctedValue: '50,000' },
        { id: 'fld_negative_date', key: 'service_date' },
      ]);
      expect(approved.status).toBe(200);

      const order = await d1
        .prepare(`SELECT id, total_amount FROM service_orders WHERE document_id = ?1`)
        .bind(docId)
        .first<{ id: string; total_amount: number }>();
      expect(order?.total_amount).toBe(50000);
      const payment = await d1
        .prepare(`SELECT amount FROM payments WHERE service_order_id = ?1`)
        .bind(order!.id)
        .first<{ amount: number }>();
      expect(payment?.amount).toBe(50000);
    });
  });
});
