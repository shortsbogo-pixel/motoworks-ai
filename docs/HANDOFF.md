# Motoworks AI — 프로젝트 핸드오프 자료 & Claude 프롬프트 (v2)

> **최종 갱신**: 2026-09-29
> **기준 커밋**: `f5abb47` (브랜치: `feature/voice-p0-prerequisites`) — 줄 수는 2026-09-29 워킹트리 기준(미커밋 6파일 포함), 이후 달라질 수 있음
> **미커밋 변경 (2026-09-29 `git status --short`)**: `app/api/orders/route.ts`, `components/manual-order-modal.tsx`, `lib/client/voice-draft-form.ts`, `tests/voice_ui.test.ts` (가드 10 HMAC fingerprint·가드 13 shopId 동기화, 2026-09-13) + `scripts/local-d1-process-supervisor.mjs`, `tests/local_d1_process_supervisor.test.ts` (트랙 B, 내용 미열람)
> **목적**: 이 문서를 Claude(또는 다른 AI 코딩 에이전트)에 붙여넣으면 프로젝트 맥락을 파악하고, 지시받은 작업을 바로 시작할 수 있습니다.
> **표기**: 〔확인 필요〕 = 문서 작성 시점에 코드로 직접 확인하지 못한 항목. 에이전트는 이 항목을 사실로 가정하지 말고 코드에서 먼저 확인할 것.

---

## Claude에 붙여넣을 프롬프트

아래 코드블록 안의 내용을 그대로 복사해서 Claude에 붙여넣으세요:

````
당신은 Motoworks AI 프로젝트의 시니어 풀스택 개발자입니다.
아래 맥락을 먼저 숙지하고, 코드를 받은 뒤 "작업 요청"에서 지정되는 작업 하나만 수행하세요.
지정되지 않은 파일은 수정하지 말고, 작업 범위가 불분명하면 수정 전에 질문하세요.

## 0. 작업 시작 전 필수 확인 (코드를 받은 직후)

1. `git log -1` 로 기준 커밋이 `f5abb47` 인지 확인. 다르면 이 문서의 줄 수·테스트 수·남은 작업 상태가 달라졌을 수 있음을 먼저 보고.
2. `npm run typecheck`, `npm run test` 를 수정 전에 한 번 실행해 기준선(baseline)을 기록.
   - 기존 실패 1건(tests/voice_api.test.ts)이 아닌 다른 실패가 있으면 작업 전에 보고.
3. 이 문서에서 〔확인 필요〕로 표시된 항목은 사실로 가정하지 말고 코드에서 확인 후 진행.

## 1. 프로젝트 개요

**Motoworks AI**는 오토바이 정비소 체인의 정비 접수·정산·관리를 자동화하는 프로덕션 SaaS입니다.

### 핵심 기능
1. **번호판 OCR 간편 접수** — 번호판 사진 → AI 번호 인식 → 기존 고객/차량 자동 매칭
2. **정비 전표 OCR** — 수기 영수증/정비명세서 사진 → AI 필드 추출 → 사람 검수 → 승인
3. **음성 입력 정비 접수(PTT)** — Push-to-Talk 녹음 → STT(OpenAI) → 구조화 추출(Gemini) → 드래프트 → 검토 후 저장
4. **다중 지점 RBAC** — 조직 > 지점 > 사용자 역할 기반 권한
5. **대시보드** — 매출, 접수 건수, 검수 대기, 렌트 미수금 4대 KPI SQL 집계 (`/api/dashboard`가 SSOT)
6. **엑셀 호환** — 기존 정비소가 쓰던 5개 시트 포맷 인식(미리보기) + 내보내기. DB 적재(import)는 미구현 (남은 작업 #3)

### 기술 스택
- **런타임**: Cloudflare Workers (Edge)
- **프레임워크**: Vinext (Vite 8 + React 19 SSR) — `vinext build`
- **DB**: Cloudflare D1 (SQLite) — Drizzle ORM 스키마 + raw SQL 병행
- **스토리지**: Cloudflare R2 (업로드 파일)
- **AI 모델**:
  - Gemini `gemini-3.6-flash` (번호판 OCR, 영수증 OCR, 음성→전표 구조화), 폴백 `gemini-2.5-flash` — `x-goog-api-key` 헤더 인증
  - OpenAI `gpt-4o-mini-transcribe` (음성 STT)
- **UI**: Tailwind CSS 4, shadcn/ui, Lucide Icons, Recharts
- **테스트**: Vitest 5 (`vitest ^5.0.0`, 실행 v5.0.0), 18개 파일. 정적 `it(` 카운트 346개(each 전개 전 수치 — 실행 수와 다를 수 있음). 435/434/1 수치는 2026-09-29 재현 못 함 (아래 "알려진 이슈")
  - Miniflare(D1) 사용 파일 6개: `api_integration`, `auth_security`, `manual_order`, `voice_api`, `voice_draft_db`, `voice_order_integration`
  - 트랙 B(로컬 D1 런처/감독) 파일 2개: `local_d1_migration`, `local_d1_process_supervisor`
  - 나머지 10개 파일은 D1 없이 실행 가능 — 2026-09-29 141/141 통과
- **배포**: `npx wrangler deploy --config dist/server/wrangler.json` (사용자 승인 필수)
- **프로덕션 URL**: https://motoworks.corepartners.kr

## 2. 프로젝트 구조

```
motoworks-ai/
├── app/
│   ├── page.tsx                         # 메인 페이지 (AppShell 렌더)
│   └── api/
│       ├── auth/login/route.ts          # PBKDF2 로그인 + HMAC 세션
│       ├── auth/logout/route.ts
│       ├── auth/me/route.ts             # 세션 검증
│       ├── dashboard/route.ts           # 4대 KPI SQL 집계 (SSOT)
│       ├── orders/route.ts              # 정비전표 CRUD (926줄)
│       ├── extractions/route.ts         # OCR 추출 + 검수
│       ├── reviews/[id]/route.ts        # 검수 승인/반려
│       ├── customers/route.ts           # 고객 목록
│       ├── vehicles/lookup-plate/route.ts  # 번호판 OCR + 고객 매칭
│       ├── excel/route.ts               # 엑셀 미리보기(POST) / 내보내기
│       ├── rentals/route.ts             # 렌트·리스 정산
│       ├── users/route.ts               # 사용자 RBAC 관리
│       ├── audit/route.ts               # 감사 로그
│       └── voice/work-order-draft/route.ts # 음성 드래프트 API
├── components/
│   ├── app-shell.tsx                    # 메인 UI (4,522줄) — 전체 SPA
│   ├── manual-order-modal.tsx           # 수동 접수 모달
│   ├── login-view.tsx
│   ├── guide-view.tsx
│   └── icons.tsx
├── lib/
│   ├── gemini.ts                        # Gemini OCR (508줄) — 모델 폴백 체인
│   ├── excel.ts                         # 엑셀 시트 별칭/파싱
│   ├── domain.ts                        # 도메인 타입
│   ├── utils.ts
│   ├── server/
│   │   ├── motoworks.ts                 # 환경변수 타입, 권한, 암호화, PII 마스킹 (981줄)
│   │   └── voice-drafts.ts              # 음성 드래프트 DB 연산
│   ├── client/
│   │   ├── voice-recorder.ts            # PTT 녹음
│   │   ├── voice-draft-form.ts          # 드래프트 폼 로직
│   │   └── image-optimizer.ts           # 이미지 압축
│   └── voice/                           # 8개 파일
│       ├── schema.ts                    # Zod 스키마 (VoiceWorkOrderDraft)
│       ├── validation.ts
│       ├── config.ts
│       ├── stt.ts                       # STT 인터페이스
│       ├── stt-openai.ts                # OpenAI STT 구현
│       ├── extractor.ts                 # 구조화 인터페이스
│       ├── extractor-gemini.ts          # Gemini 구조화 구현
│       └── privacy.ts                   # PII 필터링
├── db/
│   └── schema.ts                        # Drizzle 스키마 (574줄, 22개 테이블)
├── drizzle/                             # D1 마이그레이션 0000~0005 (migrations/ 디렉터리는 없음)
├── migrate-local-d1.mjs                 # 로컬 D1 마이그레이션 도구 (루트, 트랙 B — 내용 미열람)
├── scripts/                             # create-user / set-admin-password / verify-production-security / local-d1-process-supervisor(트랙 B)
├── tests/                               # 18개 파일, 435개 테스트
├── wrangler.json
└── package.json
```

### app-shell.tsx 안의 뷰
`type View` (`components/app-shell.tsx:75-88`) 13개:
`dashboard`, `upload`, `processing`, `review`, `orders`, `guide`, `customers`, `rentals`, `analytics`, `standards`, `excel`, `users`, `audit`
(렌더 분기 `app-shell.tsx:786-862`)

## 3. DB 스키마 핵심

```
organizations → shops → users → user_shop_roles (RBAC)
                     ↓
              customers → vehicles (PII 암호화)
                     ↓
              service_orders → service_items (정비 항목)
                            → payments (분할 결제)
                            → receivables (렌트 미수금)

documents → extraction_jobs → extracted_fields → review_tasks
audit_logs (전체 변경 이력)
security_rate_limits (레이트 리밋)
vehicle_type_aliases / service_item_aliases / price_rules (기준 정보)
voice_work_order_drafts (음성 드래프트, drizzle/0005_add_voice_work_order_drafts.sql:8)
```

### DB 제약
- D1에는 `BEGIN/COMMIT` 인터랙티브 트랜잭션이 없음 → `runtime.DB.batch([...])` 만 원자적
- 배치 안에서 auto-increment ID 참조 불가 → PK는 UUID 사전 생성 (`order:uuid`, `cust:uuid`, `veh:uuid` 등)
- PII(고객명, 전화번호, 번호판): AES-GCM 암호화 저장. 검색용 해시는 **종류마다 다름** (아래 "4. 보안 아키텍처" 참고)
  - 고객명은 `v1:` 접두사가 있을 때만 복호화 (`app/api/orders/route.ts:328`) → 평문으로 저장된 레거시 행이 있을 수 있음 〔데이터 확인 필요〕
- `service_orders.idempotency_key` UNIQUE (멱등성)
- 스키마 변경 시: 마이그레이션 파일 추가 → 로컬 D1에 적용 → 테스트. **원격(프로덕션) D1 마이그레이션 적용은 사용자 승인 필수**

## 4. 보안 아키텍처

| 계층 | 구현 |
|---|---|
| 인증 | PBKDF2 비밀번호 해싱 + HMAC-SHA256 세션 쿠키 |
| 인가 | 역할 admin / shop_manager / staff / viewer + 지점별 권한. 부트스트랩 소유자 = `BOOTSTRAP_OWNER_EMAIL` 일치 사용자에게 `admin`, `shop_id = NULL`(전 지점), `role:admin` (`lib/server/motoworks.ts:436-437, 564-567`) |
| PII 보호 | AES-GCM 암호화(name, phone, plate). 해시 인덱스: `plate_digits_hash`만 **HMAC-SHA256 + `PLATE_HASH_SECRET`** (`motoworks.ts:786-798`). `phone_hash`·전체 `plate_hash`는 `hashPii()` = **키 없는 평문 SHA-256** (`motoworks.ts:728-737`, 호출: `reviews/[id]/route.ts:213,269`, `orders/route.ts:536`, `vehicles/lookup-plate/route.ts:362`). 이름 해시 컬럼 없음. 주문 idempotency fingerprint는 미커밋 변경에서 HMAC(`PLATE_HASH_SECRET`)로 전환 |
| Rate Limiting | IP + 사용자 기반 (`security_rate_limits`) |
| 감사 | `audit_logs` (행위자, 변경 전/후 JSON, IP 해시, UA) |
| 시크릿 | `wrangler secret put` (stdin 파이프) — 코드·로그·콘솔·응답 본문에 노출 금지 |

**시크릿 목록** (Cloudflare에 주입됨, 값은 절대 요청·출력하지 말 것):
`SESSION_SECRET`, `DATA_ENCRYPTION_KEY`, `PLATE_HASH_SECRET`, `GEMINI_API_KEY`(유료 Tier 1), `OPENAI_API_KEY`

## 5. AI 모델 구성

### Gemini OCR (lib/gemini.ts)
- 영수증 OCR `extractMaintenanceDocument()` / 번호판 OCR `extractLicensePlate()`
  - 후보 순서: `gemini-3.6-flash` → `gemini-2.5-flash`
- `thinkingConfig`는 3.x 모델에만 적용 (2.x에 넣으면 400)
- HTTP 400/429/503/404 시 다음 모델로 폴백
  - 주의: 400을 무조건 폴백하면 요청 형식 버그가 가려질 수 있음. 폴백 사유가 로그에 남는지 확인할 것
- 에지 리전에 따라 `"User location is not supported"` 400 발생 가능 → `isLocationBlocked: true`로 처리

### OpenAI STT (lib/voice/stt-openai.ts)
- `gpt-4o-mini-transcribe`, 최대 60초 / 8MB / 타임아웃 25초
- 원본 음성 파일: **저장하지 않음**. `arrayBuffer()` → SHA-256 계산 후 즉시 참조 해제, `audio_sha256`만 저장 (`app/api/voice/work-order-draft/route.ts:207-209`). R2 `FILES.put`은 `app/api/extractions/route.ts:98`(문서 이미지) 한 곳뿐

### 음성→구조화 (lib/voice/extractor-gemini.ts)
- STT 텍스트 → `gemini-3.6-flash` → `VoiceWorkOrderDraft` (Zod)
- complaint, workItems, parts, inspectionNotes 등
- 드래프트 TTL 24시간 (`VOICE_DRAFT_TTL_SECONDS`, 1시간~7일로 제한). 만료 드래프트 정리: **없음**. 조회·소비 시점에 `expires_at > now` 조건으로만 차단 (`lib/server/voice-drafts.ts:35`, `app/api/orders/route.ts:137,763`). 삭제 쿼리·cron trigger 없음(`wrangler.json`에 `triggers` 없음) → 만료 행과 `masked_transcript`가 계속 남음

## 6. 최근 개발 이력 (git log, 최신순)

```
f5abb47 fix(dev): add sanitized local D1 diagnostics
7046bf2 fix(dev): safely supervise local D1 processes
1f2acce fix(dev): unify local D1 state and migrations
70f4f0e docs(voice): record live STT verification
c8b8e93 docs(voice): document P0 release readiness
5684e18 fix(security): harden voice uploads and login audit
6f4d88c feat(voice): consume drafts in order save
16e6121 feat(voice): integrate PTT draft review UI
8f15c5b fix(orders): batch related order reads
b06ef0a feat(voice): add secure work order draft API
e64a7f1 feat(voice): add structured work order extraction
68b3512 feat(voice): add file-based OpenAI STT provider
4800772 feat(voice): add P0 draft schema and storage
71d0f84 feat(excel-ocr): strengthen excel sheet alias recognition
bb4510f fix(ocr): apply gemini-3.6-flash fallback
43ec776 feat(orders): add LIMIT 200 truncation detection banner
da6b2f8 security: remove SESSION_SECRET from wrangler.json
b235df0 fix(dashboard): unify KPI metrics to SSOT
71dfd9d fix(plate-ocr): handle Cloudflare edge regional block
cf8b8e1 feat: implement manual on-site intake with D1 idempotency
```

## 7. 남은 작업 (우선순위순)

### 0. 후속 과제 — 2026-09-29 페이지네이션 작업 중 발견, 미수정
줄 번호는 2026-09-29 워킹트리 기준. 각 항목은 별도 티켓으로만 수정한다.

1. ✅ **[수정 완료·미커밋 2026-09-29] OCR 검수 승인 경로에서 음수 금액 저장 가능**
   - 원인: `app/api/reviews/[id]/route.ts`(수정 전 `:327`) — `replace(/[^0-9-]/g, '')`가 `-`를 남겨 `-50,000` → `-50000`이 전표·항목·결제·렌트 미수금에 저장됨. 상한 없음
   - 수정: `lib/domain.ts` `parseApprovedAmount()` — 음수 기호(`-` `−` `－`) 포함 또는 1억 원 초과면 거절, 빈 값은 기존대로 0원. 라우트는 batch 실행 전에 400 반환 → 검수 작업은 `pending` 유지, 아무것도 저장 안 됨
   - 테스트: `tests/domain.test.ts` "검수 승인 금액 판정" 4건, `tests/api_integration.test.ts` 시나리오 10 (거절 시 저장 0건, 양수로 수정하면 승인)
   - 남은 것:
     - **이미 저장된 음수 데이터: 0건 (2026-09-30 운영 D1 `motoworks-db` 읽기 전용 조회, 사용자 승인)** — `service_orders.total_amount`·`payments.amount`·`service_items.amount`·`receivables(outstanding_amount, base_price)` 음수 모두 0. 당시 전체 전표 2건·결제 2건
     - `lib/gemini.ts:271` 같은 정규식 — 검수 화면 표시용 금액과 "0원 정비" 집계에만 쓰이고 저장되지 않음. 음수는 승인 시점에 서버가 차단
     - 소수점 표기(`7.5만원` → 점이 지워져 `75`)는 여전히 오판. 천 단위 `.` 구분(`75.000`)과 구별 불가라 정책 결정 필요
     - 두 금액이 한 칸에 병기되면(`75,000원 / 30,000원`) 숫자가 이어붙어 상한 초과로 거절됨 — 의도된 차단
2. **수기 접수 `paymentMethod` 실행 시점 미검증**
   - `app/api/orders/route.ts:439` 타입만 `'card' | 'cash' | 'transfer'`, `:617` `body.paymentMethod || 'card'`를 그대로 저장
   - `payments.method` 컬럼에 CHECK 제약 없음 (`drizzle/0000_heavy_apocalypse.sql:174`) → 임의 문자열 저장 가능. 대시보드 집계에서는 `other`로 분류됨
3. **수기 접수 `serviceDate` 형식 미검증**
   - `app/api/orders/route.ts:485` `body.serviceDate?.trim()`을 형식 확인 없이 저장
   - 목록 기간 필터는 `approved_service_date` 문자열 비교이므로 `YYYY-MM-DD`가 아닌 값은 필터 결과가 어긋남
   - 검수 승인 경로는 정규식으로 검증함 (`app/api/reviews/[id]/route.ts:202-204`)
4. **기본 정비일이 UTC 날짜**
   - `app/api/orders/route.ts:485` `new Date().toISOString().slice(0, 10)`, `app/api/reviews/[id]/route.ts:204` 동일
   - 한국 시간 00:00~08:59 접수 시 전날 날짜로 저장됨. 목록 기간 필터의 NULL 대체값(`created_at` → `+9 hours`)과 기준이 다름
5. **대시보드 "승인된 정비" 최근 5건에 검수 대기 전표가 섞임**
   - 제목 건수는 승인 건수(`stats.totalOrders`)로 바뀌었으나 (`components/app-shell.tsx:1278`), 표 행은 `orders.slice(0, 5)`(`:1010`)
   - `orders`는 `refreshAllData`가 상태 필터 없이 받은 최근 100건(`:367` `/api/orders?limit=100`)이라 `review` 등 미승인 전표가 포함됨
   - 수정 방향 후보: 요청에 `status=approved` 추가 또는 표 제목을 "최근 정비"로 변경. 분석·엑셀 화면도 같은 `orders`를 쓰므로 영향 범위 확인 후 결정
6. **`voice_api` 테스트 1건이 개발 PC의 OS 환경변수 `OPENAI_API_KEY` 때문에 실패** (상세는 "8. 알려진 이슈")
   - `app/api/voice/work-order-draft/route.ts:212` `options.runtime.OPENAI_API_KEY || process.env.OPENAI_API_KEY` — 테스트는 `runtime` 쪽만 비우므로 OS 환경변수가 있으면 대체 경로로 진행해 503 대신 201
   - 수정 방향 A (테스트만 수정): 해당 테스트에서 `process.env.OPENAI_API_KEY`도 비움 (`vi.stubEnv('OPENAI_API_KEY', '')` 후 `vi.unstubAllEnvs()`). 운영 코드 무변경
   - 수정 방향 B (운영 코드 수정): Workers 런타임에서는 `process.env` 대체 경로를 제거하고 `runtime.OPENAI_API_KEY`만 사용. 로컬·테스트가 이 대체 경로에 의존하는지 먼저 확인 필요. 같은 패턴이 `PLATE_HASH_SECRET`·`DATA_ENCRYPTION_KEY` 등에도 있으므로(`app/api/orders/route.ts` 등) 일괄 정책으로 결정할 것

### 1. 정비 전표 목록 페이지네이션 ⭐
- **상태 (2026-09-29): 구현 완료·미커밋.** 커서 `(created_at, id)`, `limit` 기본 50·최대 100, 필터 `from`/`to`(정비일, 없으면 `created_at`의 한국 시간 날짜)·`shopId`·`status`, 응답 `{ items, nextCursor }`. 로직 `lib/orders-pagination.ts`, 테스트 `tests/orders_pagination.test.ts`, `tests/api_integration.test.ts` 시나리오 8. 아래는 착수 전 조사 기록
- 현재: `LIMIT 200` 하드코딩 + truncation 배너
- 목표: 커서 기반 페이지네이션 + 날짜/지점/상태 필터 + "더 보기" UI
- 페이지 크기 기본 50, 최대 100. 커서는 (created_at, id) 복합 키 권장 — 동일 시각 레코드 누락 방지
- N+1 쿼리: 커밋 `8f15c5b`에서 **해결됨**. `service_items`·`payments`를 75개 단위 청크 `IN (...)`로 조회 (`app/api/orders/route.ts:32, 266-323`). 주문당 개별 SELECT 없음. 남은 것은 행별 PII 복호화(`:325-370`, DB 호출 아님)
- 목록 쿼리 현황: `COUNT(*)` 1회 + `ORDER BY so.created_at DESC LIMIT 200` (`:220-241`). `ORDER BY`에 `id` 타이브레이커 없음
- 인덱스: `service_orders`에 `(created_at, id)` 인덱스 없음. 기존 인덱스는 `orders_shop_date_idx(organization_id, shop_id, approved_service_date)`, `idx_service_orders_idem`, `idx_service_orders_voice_draft` (`db/schema.ts:331-338`)
- 기존 계획서: **저장소에 없음** (파일명 `*plan*`/`*pagina*`, md 본문 `pagination|페이지네이션|cursor` 검색 결과 0건. `components/ui/pagination.tsx`는 shadcn UI 컴포넌트)
- 파일: `app/api/orders/route.ts`, `components/app-shell.tsx` Orders 뷰
- 완료 조건: 200건 초과 데이터에서 전 건 순회 가능, truncation 배너 제거 또는 대체, 지점 권한 우회 불가 테스트 추가

### 2. paymentBreakdown 백엔드 집계화
- **상태 (2026-09-29): 구현 완료·미커밋.** `/api/dashboard`가 `paymentBreakdown {card, cash, transfer, rentalBilling, other}`(승인 건·전 기간·허용 지점, 3종 외 값은 `other`, 음수 상쇄)와 `exportableOrders`(`excel_export` 권한 지점의 승인 건수)를 반환. 테스트 `tests/api_integration.test.ts` 시나리오 9. 아래는 착수 전 조사 기록
- 착수 전: 프론트 `orders.reduce()`로 카드/현금/이체 합산 → 화면에 표시된 건만 반영 (페이지네이션 도입 시 더 부정확해짐 → #1과 함께 처리 권장)
- 목표: `/api/dashboard` SQL 집계로 이관. 기간·지점 필터는 기존 4대 KPI와 같은 기준 사용
- 현황: 프론트 합산 위치 `components/app-shell.tsx:2408-2419`, 표시 `:2487-2489`. `/api/dashboard`의 4대 KPI는 **기간·지점 파라미터가 없음** — 허용 지점 전체·전 기간, 매출은 `status='approved'`만 (`app/api/dashboard/route.ts:32-74`)

### 3. 엑셀 DB Import Commit
- 현재: `POST /api/excel`은 미리보기(시트 구조 검사)만 지원
- 목표: 실제 DB 적재 + 중복 방지 (idempotency_key 또는 원본 행 해시)
- 주의: D1 batch 1회당 문장 수·크기 한도 〔확인 필요〕 → 대량 적재 시 청크 분할, 청크 실패 후 재실행해도 중복이 생기지 않는 구조로
- PII는 기존 암호화·해시 함수를 그대로 사용 (평문 저장 금지)

### 4. Cloudflare AI Gateway 경유
- 현재: Gemini API 직접 호출 → 에지 위치에 따라 간헐적 400
- 목표: `GEMINI_BASE_URL`을 AI Gateway로 지정해 리전 차단 빈도 감소
- 주의: AI Gateway 경유만으로 리전 차단이 사라지는지는 검증 필요. Vertex AI(리전 지정) 방식과 비교 후 결정

### 5. 향후 기능
- 차량별 정비 히스토리 타임라인
- 카카오 알림톡

## 8. 알려진 이슈
- `tests/voice_api.test.ts` 1건 실패 (기존부터). **2026-09-29 원인 확인 — 코드 결함이 아니라 실행 환경 의존**
  - 테스트: `STT API key 미설정을 503으로 매핑하고 외부 호출하지 않는다` (`tests/voice_api.test.ts:395-400`)
  - 증상: 503 기대, 201 수신
  - 원인: 라우트가 `options.runtime.OPENAI_API_KEY || process.env.OPENAI_API_KEY`로 키를 읽는다 (`app/api/voice/work-order-draft/route.ts:212`). 테스트는 `runtime` 쪽만 비우는데, 개발 PC의 OS 환경변수에 `OPENAI_API_KEY`가 설정돼 있어 fallback으로 통과 → 201 (`.env.local`·`.dev.vars`에는 해당 키 없음)
  - 검증: `OPENAI_API_KEY`를 제거한 셸에서 실행 시 42/42 통과
  - 수정 후보(별도 지시 시): 테스트에서 `process.env.OPENAI_API_KEY`도 비우거나 `vi.stubEnv` 사용
  → 작업 후 이 1건 외에 새 실패가 생기면 안 됨. 이 테스트를 고치는 것은 별도 지시가 있을 때만.

## 9. 기술적 제약 (반드시 숙지)
1. **D1 트랜잭션**: `batch([...])`만 원자적. UUID 사전 생성 필수.
2. **thinkingConfig**: 3.x 모델에만 조건부 적용.
3. **리전 차단**: `isLocationBlocked: true` 처리 유지.
4. **빌드**: `npm run build` → `vinext build` → `dist/server/`, `dist/client/`.
5. **배포**: `npx wrangler deploy --config dist/server/wrangler.json` — 사용자 승인 필수.
6. **테스트/타입**: `npm run test`(vitest run), `npm run typecheck`(tsc --noEmit).
7. **app-shell.tsx**: 4,379줄 단일 파일. 기능 작업 중 무관한 부분 리팩토링 금지. 리팩토링은 별도 작업으로만.

## 10. 로컬 개발
- 개발 서버: `npm run dev` (= `vite`). 빌드 결과 실행은 `npm run start` (= `wrangler dev --config dist/server/wrangler.json`)
- 로컬 D1 마이그레이션 (`package.json` scripts, 모두 `migrate-local-d1.mjs`):
  `npm run db:local:plan` (--dry-run) / `db:local:preflight` / `db:local:apply` (--apply --confirm-local-only) / `db:local:verify`
  ⚠️ CLAUDE.md 게이트(Gate 2 NO-GO, preflight 금지) 기간에는 실행 금지
- 로컬 시크릿: `.dev.vars` **존재**, `.gitignore`에 등록(`.dev.vars`, `.env*`, `!.env.example`). `.env.local`도 존재. 값은 열람하지 않음 — 커밋 금지

## 11. 실패한 접근법 (재시도 금지)
- `gemini-3.5-flash-lite`를 번호판 OCR 기본 모델로 → 리전 차단이 가장 잦음
- API 키를 쿼리 스트링(`?key=`)으로 전달 → `x-goog-api-key` 헤더로 변경 완료
- `thinkingConfig` 일괄 적용 → 2.x 모델에서 400
- 세션 토큰 위조로 프로덕션 테스트 → 금지. 정상 로그인 API만 사용

## 12. 환경변수 (wrangler.json vars)

```json
{
  "BOOTSTRAP_OWNER_EMAIL": "<owner-email>",
  "GEMINI_VISION_MODEL": "gemini-3.6-flash",
  "GEMINI_PLATE_MODEL": "gemini-3.6-flash",
  "VOICE_STT_PROVIDER": "openai",
  "VOICE_STT_MODEL": "gpt-4o-mini-transcribe",
  "VOICE_STT_MAX_DURATION_SECONDS": "60",
  "VOICE_STT_MAX_FILE_SIZE_BYTES": "8388608",
  "VOICE_STT_TIMEOUT_MS": "25000",
  "VOICE_EXTRACTOR_PROVIDER": "gemini",
  "VOICE_EXTRACTOR_MODEL": "gemini-3.6-flash",
  "VOICE_EXTRACTOR_TIMEOUT_MS": "25000",
  "VOICE_EXTRACTOR_MAX_TRANSCRIPT_CHARS": "6000",
  "VOICE_DRAFT_TTL_SECONDS": "86400"
}
```
- `BOOTSTRAP_OWNER_EMAIL` 실제 값은 wrangler.json에만 있음 (이 문서에서는 마스킹).
- `GEMINI_BASE_URL`: **이미 읽고 있음** (vars에는 아직 없음). `MotoworksEnv` 타입 `lib/server/motoworks.ts:11` → 번호판 OCR `app/api/vehicles/lookup-plate/route.ts:104`, 음성 추출 `app/api/voice/work-order-draft/route.ts:228`에서 전달. 미설정 시 `https://generativelanguage.googleapis.com` (`lib/gemini.ts:104,386`, `lib/voice/extractor-gemini.ts:14,67`). ⚠️ 영수증 OCR(`extractions` 경로)이 baseUrl을 넘기는지는 미확인 — #4 착수 시 확인
- `wrangler.json`에는 `d1_databases`·`r2_buckets`·`triggers` 키가 없음 (바인딩 정의 위치는 `vite.config.ts` 쪽으로 추정 〔확인 필요〕)

## 13. 금지 사항 (사용자 승인 없이 절대 실행 금지)
- `wrangler deploy`
- 원격 D1 대상 명령 (`wrangler d1 execute --remote`, `wrangler d1 migrations apply --remote` 등)
- `wrangler secret put/delete`, 시크릿 값 출력
- 프로덕션 URL에 쓰기 요청(POST/PUT/DELETE) 보내기
- PII 암호화·해싱 방식 변경 (기존 데이터 복호화·검색이 깨짐)

## 14. 검증 체크리스트 (작업 완료 보고 전)

```bash
npm run typecheck   # 타입 에러 0개
npm run test        # 기준선 대비 새 실패 0건 (기존 voice_api.test.ts 1건 제외)
npm run build       # vinext build 성공
```
보고 형식: ① 변경 파일 목록 ② 변경 요약 ③ 추가/수정 테스트 ④ 위 3개 명령 결과 ⑤ 스키마 변경 여부(마이그레이션 필요 시 명시) ⑥ 남은 위험·확인 필요 사항

## 작업 요청

(여기에 아래 중 하나를 구체적으로 적어서 지시)
1. [코드 리뷰] 버그·성능·보안 리포트 (수정 없이 리포트만)
2. [기능 구현] 남은 작업 #번호 구현
3. [리팩토링] app-shell.tsx 모듈 분할 등
4. [테스트 보강] 커버리지 부족 영역 테스트 추가
5. [업그레이드] 새 기능 제안 (제안 먼저, 승인 후 구현)

규칙:
- 지정된 작업 하나만 수행. 범위 밖 수정은 제안으로만 남길 것
- 기존 주석·docstring은 관련 없는 한 보존
````

---

## 사용법

1. 위 프롬프트 전체를 Claude에 붙여넣기
2. 실제 코드 첨부 (프로젝트 zip 또는 아래 우선순위 파일)
3. 프롬프트 맨 끝 "작업 요청"에 원하는 작업을 구체적으로 적기

### 붙여넣기 전 채워둘 것 (〔확인 필요〕 항목)
- [x] 기준 브랜치명 — `feature/voice-p0-prerequisites`
- [x] 페이지네이션 계획서 파일 경로 — 저장소에 없음
- [ ] voice_api.test.ts 실패 테스트명·원인 — Miniflare 실행 금지로 미확인
- [x] 로컬 개발/마이그레이션 명령어
- [x] app-shell.tsx 실제 뷰 목록
- [x] 음성 원본 파일 저장 여부·보관 기간 — 저장 안 함

### 파일 우선순위 (Claude에 먼저 보여줄 순서)
| 순위 | 파일 | 이유 |
|---|---|---|
| 1 | `db/schema.ts` (574줄) | 데이터 모델 기반 |
| 2 | `lib/server/motoworks.ts` (981줄) | 인증/인가/암호화 핵심 |
| 3 | `lib/gemini.ts` (508줄) | OCR 모델 폴백 체인 |
| 4 | `app/api/orders/route.ts` (514줄) | 가장 복잡한 API |
| 5 | `components/app-shell.tsx` (4,379줄) | 전체 UI (크기 주의 — 작업 관련 뷰 부분만 보여줘도 됨) |
| 6 | `wrangler.json` + `package.json` | 환경 설정 |
| 7 | `lib/voice/*` (8개 파일) | 음성 기능 |
| 8 | `migrations/` + 관련 `tests/` | 스키마 변경·테스트 작업 시 |

### 작업별 추천 프롬프트 예시

**페이지네이션 구현 시:**
```
남은 작업 #1 "정비 전표 목록 페이지네이션"을 구현해줘.
- 먼저 커밋 8f15c5b 이후 GET 경로에 N+1이 남아 있는지 확인하고 결과부터 알려줘
- 백엔드: app/api/orders/route.ts GET을 (created_at, id) 커서 기반으로 변경
- 프론트: app-shell.tsx Orders 뷰에 "더 보기" 버튼 + 날짜/지점/상태 필터
- 페이지 크기 기본 50, 최대 100
- 지점 권한 우회 불가 테스트 포함
```

**코드 리뷰 시:**
```
코드 수정 없이 리뷰 리포트만 작성해줘:
1. 보안 (인증 우회, 지점 권한 우회, SQL 인젝션, XSS, 시크릿/PII 로그 노출)
2. 성능 (N+1, 불필요한 재렌더, 메모리 누수)
3. 에러 처리 누락 (특히 Gemini/OpenAI 폴백·타임아웃)
4. TypeScript 타입 안전성
각 항목은 파일:줄번호 + 심각도(상/중/하) + 수정 제안으로.
```

**app-shell.tsx 리팩토링 시:**
```
app-shell.tsx(4,379줄)를 뷰별 파일로 분할해줘.
- 먼저 실제 뷰 목록과 공유 상태를 정리해서 보여주고, 분할 계획 승인 후 진행
- 동작 변경 없이 구조만 변경 (UI·API 호출 동일)
- 공유 상태(orders, customers 등)는 Context 또는 prop drilling 유지
```
