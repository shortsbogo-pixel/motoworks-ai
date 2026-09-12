# MotoWorks AI Voice Work Order P0 — C9 Release Readiness

- 검증일: 2026-09-12 (Asia/Seoul)
- 저장소: `shortsbogo-pixel/motoworks-ai`
- 브랜치: `feature/voice-p0-prerequisites`
- 검증 HEAD: `5684e18b9e2d017ee8be1d696153ccaba2672aeb fix(security): harden voice uploads and login audit`
- 검증 성격: C9 독립 최종 검증 및 C9.1 보안 보완 재검증
- 최종 판정: **CONDITIONAL GO**

## 1. Executive summary

C0~C8 Voice P0 구현은 정적 검수, 전체/집중 회귀 테스트, typecheck, build, 신규 migration의 fresh/forward 적용 검증을 통과했다. Voice Draft의 조직·매장·차량·작성자 scope, 단일 소비, idempotency, 동시 요청 방어, D1 batch rollback, PII masking, 가격 비추론 경계도 코드와 테스트에서 확인됐다.

현재 환경에는 OpenAI API key와 안전한 비식별 음성 fixture가 없어 Live STT를 실행하지 않았고, 인증정보 및 실제 iPhone/Android 기기가 없어 브라우저·모바일 E2E도 실행하지 않았다. 이 항목들은 실패가 아니라 **BLOCKED**이다. C9에서 발견한 multipart 선검증 및 로그인 rate-limit Audit 문제는 C9.1에서 보완됐다. 다만 Content-Length가 없거나 조작된 multipart를 Workers `formData()` 이전에 완전히 streaming 제한할 수 없으므로, 배포 전 Cloudflare edge request-body 제한 확인은 계속 **BLOCKED**로 남는다.

## 2. Preconditions and repository state

| 항목 | 결과 |
|---|---|
| 브랜치 | PASS — `feature/voice-p0-prerequisites` |
| HEAD | PASS — `5684e18b9e2d017ee8be1d696153ccaba2672aeb` |
| C9.2 시작 working tree | PASS — 출시 준비 보고서만 untracked |
| remote | PASS — `shortsbogo-pixel/motoworks-ai` |
| main 변경 | 없음 |
| push / 배포 / Production D1 접근 | 수행하지 않음 |
| Secret 조회·변경 | 수행하지 않음 |

선행 작업 이력은 현재 브랜치에 다음 순서로 존재한다.

| 범위 | 현재 브랜치 커밋 |
|---|---|
| Voice P0 security prerequisites | `0a5c878` |
| Draft schema/storage | `4800772` |
| File-based OpenAI STT | `68b3512` |
| C5 structured extraction | `e64a7f1` |
| C6 secure draft API | `b06ef0a` |
| C6.5 batched order reads | `8f15c5b` |
| C7 PTT review UI | `16e6121` |
| C8 draft consumption | `6f4d88c` |
| C9.1 upload/login Audit hardening | `5684e18` |

원본 prerequisite SHA `038d4c1`, `d54985c`, `3de0bfc`는 cherry-pick 과정에서 현재 dev 설정을 보존하는 충돌 해결 때문에 현재 SHA가 각각 `0a5c878`, `4800772`, `68b3512`로 바뀌었다. `d54985c`와 `4800772`는 patch-id가 동일하며, 나머지 두 커밋은 `wrangler.json`의 승인된 수동 병합 때문에 patch-id가 다르다. 따라서 원본 SHA 자체의 ancestry가 아니라 승인된 resolved cherry-pick 이력으로 추적한다.

## 3. Change-scope and architecture review

`dev...HEAD`에는 Voice P0 선행 작업부터 C9.1까지 36개 파일, 6,030 insertions, 171 deletions이 있다. 검수 결과 Voice P0 범위를 벗어난 신규 Voice 페이지, Voice 전용 주문 저장 endpoint, Agents SDK, Pipecat, LiveKit, Realtime Conversation, GPT-Live, autonomous agent 또는 전화형 AI 구조는 발견되지 않았다.

주요 경계는 다음과 같다.

- 녹음 및 review UI는 기존 `manual-order-modal.tsx` 안에 통합돼 있다.
- 음성은 기존 차량을 사용자가 명시적으로 선택한 후에만 처리한다.
- C8 주문 저장은 기존 `/api/orders` POST에 Draft 소비 조건을 추가하며 별도 저장 API를 만들지 않는다.
- Voice 적용 항목의 `unitPrice`와 `amount`는 0이며 AI/transcript로 가격을 추론하지 않는다.
- 주문 응답과 audit에 transcript, audio, Draft JSON, upstream response 또는 API key를 포함하지 않는다.

## 4. Automated verification

| 검증 | 결과 |
|---|---|
| 전체 테스트 | PASS — 16 files, 229 tests |
| Voice 집중 테스트 | PASS — 8 files, 149 tests |
| Auth/security/audit 집중 테스트 | PASS — 2 files, 33 tests |
| TypeScript typecheck | PASS |
| Production build | PASS |
| `git diff --check` | PASS |
| C9.1 변경 파일 lint | PASS — 0 errors/warnings |
| 전체 lint | BASELINE FAIL — 72 existing errors |

전체 lint 72건은 C9.1 변경 파일이 아닌 기존 저장소 baseline이다. C9.1 변경 파일 lint 0건과 구분하며, 기존 오류를 skip하거나 규칙을 완화하지 않았다.

주요 회귀 관측값:

- 205건 주문 fixture: HTTP 200, 응답 최대 200건, 로컬 테스트 약 1,224ms.
- 150건 주문 fixture: HTTP 200, 150건 반환, 로컬 테스트 약 569ms로 기본 5초 이내.
- child scope/mapping, shop filtering, PII permission/masking, POST 주문 생성 및 idempotency 회귀 테스트 통과.

## 5. Voice security and privacy verification

### Authorization and scope

- Draft 생성 API는 `edit_extraction` 권한을 검사한다.
- 주문 저장 API는 기존 `upload` 권한을 유지한다.
- Draft 소비는 `organization_id`, `shop_id`, `vehicle_id`, `created_by`, 최신 `version`, `review` 상태, 미만료 조건을 동시에 적용한다.
- 조직·매장·차량·작성자 불일치는 비열거형 404 경계로 처리한다.

### Upload ingress hardening

- Content-Type, 세션 인증, 최소 `edit_extraction` RBAC와 명시적 Content-Length 상한을 `request.formData()` materialization 전에 검사한다.
- 세션 미인증 요청, `edit_extraction` 권한이 전혀 없는 forbidden 요청, 명시적 Content-Length 초과 요청에서는 body에 접근하지 않는다.
- shop ID가 multipart 내부에 있으므로 정확한 shop별 RBAC는 parsing 직후 다시 검사한다.
- `request.formData()`는 한 번만 호출하고 `request.clone()`으로 body를 중복 materialize하지 않는다.
- parsing 후 실제 File의 빈 파일, 설정 크기, 허용 MIME, 선언 duration을 다시 검증한다.
- Content-Length가 없거나 작게 조작돼도 실제 File 크기 초과는 413으로 차단한다.
- Workers 표준 `formData()`에는 parsing 전 완전한 streaming multipart 제한이 없으므로 Cloudflare edge request-body 제한 확인이 배포 전 조건으로 남는다.

### Privacy

- R2/`FILES.put`을 통한 Voice audio 저장 호출 없음.
- audio bytes/base64 DB 저장 없음.
- DB에는 masked transcript만 저장하며 raw transcript는 handler 처리 중 메모리에서만 사용한다.
- raw transcript 또는 audio를 React state, localStorage, sessionStorage, IndexedDB, analytics에 저장하지 않는다.
- transcript/audio console 출력 없음.
- audit에 raw/masked transcript, Draft JSON, audio hash 또는 PII를 저장하지 않는다.
- 강제 메모리 wipe를 보장한다고 판단하지 않는다.

### Extraction integrity

- canonical JSON Schema는 Zod v4 `toJSONSchema`에서 생성한다.
- strict Zod validation 후 business validation 순서를 유지한다.
- system instruction과 prompt-injection 방어 테스트가 통과한다.
- transcript, API key 또는 upstream body를 오류 응답에 노출하지 않는다.
- AI가 전달한 가격 필드는 거부하며, UI에 적용되는 Voice 항목 가격은 항상 0이다.

## 6. Draft consumption, idempotency, concurrency, and atomicity

다음 조건을 코드와 테스트에서 확인했다.

- order conditional INSERT가 0행이면 성공으로 처리하지 않는다.
- Draft conditional consume UPDATE가 0행이면 성공으로 처리하지 않는다.
- guard 실패 시 order/items/payment/audit/Draft 변경은 같은 D1 batch에서 rollback된다.
- 같은 Draft로 두 주문을 생성할 수 없다.
- same idempotency key + same fingerprint는 Draft 소비 후에도 기존 주문을 반환한다.
- same key + different fingerprint는 409이다.
- different key + same Draft는 409이다.
- fingerprint에 `voiceDraftId`와 `voiceDraftVersion`이 포함된다.

Cloudflare 공식 문서는 D1 `batch()`가 transaction으로 실행되고 한 statement가 실패하면 전체 sequence를 rollback한다고 설명한다. 본 검증은 이 의미를 사용해 guard 실패 원자성을 평가했다: [D1 database API](https://developers.cloudflare.com/d1/worker-api/d1-database/).

## 7. Migration verification

Production D1 또는 프로젝트의 실제 local DB에는 접근하지 않았다. 두 개의 disposable in-memory Miniflare D1 DB에서만 검증했다.

### Fresh apply

- `0000`~`0005`의 52개 statement 적용 성공.
- 필수 테이블, Voice Draft source unique 제약, consumed-order FK 확인.

### Forward apply

- `0000`~`0004` 46개 statement 적용.
- 기존 organization/shop/customer/vehicle/order 대표 row 삽입.
- `0005` 6개 statement 적용 성공.
- 기존 order 보존, 신규 source column 기본값 NULL, unique constraint 및 consumed-order FK 확인.
- Drizzle schema와 migration의 Voice column/index 정의 일치 확인.

Migration은 순서가 보장되는 번호 기반 파일로 관리해야 하며, 적용 전에 대상 환경과 migration 상태를 확인해야 한다: [Cloudflare D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/).

### Production apply checklist — 미실행

1. 승인된 유지보수 창과 담당자를 지정한다.
2. 대상 D1 database/binding이 의도한 Production 리소스인지 이중 확인한다.
3. 적용 전 복구 가능한 backup/restore 지점을 확보하고 검증한다.
4. migration list와 현재 schema version을 확인한다.
5. `0005`만 pending인지 확인한 뒤 승인된 절차로 적용한다.
6. column, unique index, FK와 기존 주문 count/integrity를 read-only로 검증한다.
7. 애플리케이션 배포 후 Draft 생성·소비 smoke test 및 audit를 확인한다.

### Rollback runbook — 문서화만 수행

1. Voice 진입 또는 관련 트래픽을 중지한다.
2. 실패 시점과 배포 버전, D1 복구 지점을 기록한다.
3. 임의의 reverse `DROP` SQL을 실행하지 않는다.
4. 승인된 D1 backup/restore 절차로 migration 전 상태를 복원하거나 forward-fix 계획을 승인받는다.
5. 애플리케이션을 호환되는 이전 버전으로 되돌린다.
6. 주문/Draft/audit 무결성과 중복 주문 부재를 검증한 뒤 트래픽 재개 여부를 결정한다.

## 8. Dependency and configuration verification

- 새 direct dependency는 root `zod ^4.6.2` 하나이며 lockfile root 설치본은 4.6.2이다.
- shadcn의 nested Zod 3.25.76은 독립 dependency로 유지된다.
- `npm ci --dry-run --ignore-scripts`는 성공했고 package files를 변경하지 않았다.
- `npm ls --depth=0`에서 lockfile에도 존재하는 WASM helper 5개가 local `node_modules`에서 extraneous로 표시됐다. dry-run과 build가 통과했으므로 현재 lock mismatch로 판단하지 않지만, clean CI에서도 동일 결과를 재확인하는 것이 좋다.
- `wrangler.json` JSON 문법, `name`, `main`, `compatibility_date`를 확인했다.
- `compatibility_date`는 `2026-05-15`이며 build가 통과했다.
- `wrangler.json`에는 D1 binding 선언이 없다. Production 배포 파이프라인에서 `DB` binding이 별도로 정확한 D1에 연결되는지 배포 전에 확인해야 한다.
- C9.1에는 신규 migration, dependency, lockfile, Secret 또는 config 변경이 없다.

허용된 Voice non-secret 설정은 STT provider/model/duration/file-size/timeout, extractor provider/model/timeout/transcript limit, Draft TTL이다.

## 9. Secret-safety verification

값을 출력하지 않고 이름과 위치만 검사했다.

| Secret 이름 | `wrangler.json` vars | 코드/템플릿 참조 | 판정 |
|---|---:|---:|---|
| `OPENAI_API_KEY` | 없음 | 있음 | PASS — runtime binding/template reference |
| `GEMINI_API_KEY` | 없음 | 있음 | PASS — runtime binding/template reference |
| `PLATE_HASH_SECRET` | 없음 | 있음 | PASS — runtime binding/template reference |
| `SESSION_SECRET` | 없음 | 있음 | PASS — runtime binding/template reference |
| `DATA_ENCRYPTION_KEY` | 없음 | 있음 | PASS — runtime binding/template reference |

의심되는 실제 credential literal 패턴은 발견되지 않았다. `.env.example`은 이름만 제공하는 template이며 실제 Secret 값을 포함하지 않는다. Secret 원문은 검증 출력이나 이 문서에 기록하지 않았다.

## 10. Live STT verification

**BLOCKED — credential unavailable.**

현재 환경에서 OpenAI API key를 사용할 수 없고, 안전한 5~15초 한국어 비식별 audio fixture도 없다. 사용자의 지시에 따라 key를 요청·생성·저장하지 않았고 Live STT 호출을 시도하지 않았다. Mock/contract 기반 STT 테스트는 통과했다.

해제 조건:

- 승인된 non-production 환경에 runtime Secret이 사전 구성돼 있을 것.
- 비식별 한국어 test audio를 사용할 것.
- 성공, timeout, unsupported MIME, oversized file, upstream 오류의 응답과 로그 비노출을 관찰할 것.
- audio/transcript가 DB, object storage, client storage, analytics에 남지 않는지 확인할 것.

## 11. Browser and device verification

| 항목 | 상태 | 사유 |
|---|---|---|
| Authenticated desktop browser E2E | BLOCKED | 인증정보/실행 가능한 안전한 test account 미제공 |
| iPhone Safari PTT | BLOCKED | 실기기 미제공 |
| Android Chrome PTT | BLOCKED | 실기기 미제공 |

추측으로 PASS 처리하지 않았다. 자동 테스트에서 차량 선택 전 녹음 금지, PTT/Tap fallback, MIME runtime 감지, 60초 종료, pointercancel upload 금지, 중복 요청 방지, AbortController/track/timer/blob 참조 정리, stale Draft 폐기, 명시적 “입력폼에 적용” 전 기존 폼 불변을 확인했다.

실기기 해제 기준은 권한 허용/거부, press-hold/release, tap start/stop fallback, pointercancel, 60초 자동 종료, 매장/차량 변경 및 modal close 중 요청 취소, background/foreground 복귀, 지원 MIME 선택, 동일 Draft 중복 저장 방지를 포함한다.

## 12. Findings, risks, and minimum follow-up

### R1 — multipart application boundary 보완 완료; edge limit 확인 잔여

- 상태: **애플리케이션 보완 완료 / 운영 환경 확인 BLOCKED**
- 완료: Content-Type, 인증/최소 RBAC, 명시적 Content-Length 상한을 `formData()` 전에 검사한다. parsing 후 실제 File 크기/MIME/duration/빈 파일 검증도 유지한다.
- 테스트: unauthorized, 권한 없는 forbidden, 명시적 Content-Length 초과 요청에서 `formData()` 미호출을 확인했다. Content-Length 누락 및 작은 값 조작 뒤 실제 File 초과도 413으로 차단된다.
- 잔여 한계: Content-Length가 없거나 조작된 요청을 Workers `formData()` 이전에 애플리케이션 코드만으로 완전히 streaming 제한할 수 없다.
- 배포 전 조건: Cloudflare edge request-body 제한을 확인하고 P0 설정 한도와 일치하는지 검증한다.
- 참고: Cloudflare는 Workers memory limit 내에서 unbounded body buffering을 피하고 streaming을 권장한다: [Workers best practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/).

### R2 — rate-limited unauthenticated login Audit FK 오류

- 상태: **해결 완료**
- 인증 전 Audit의 `actor_user_id`는 NULL이며 존재하지 않는 사용자 ID를 FK에 넣지 않는다.
- 비식별 entity 상수를 사용하고 email, IP, User-Agent, password 또는 token을 저장하지 않는다.
- 알려진 계정과 알 수 없는 계정의 차단 response 및 Audit 형식이 동일해 사용자 존재 여부를 노출하지 않는다.
- Audit 저장 실패에도 로그인 차단과 HTTP 429를 유지하고, 로그에는 고정 문구만 남기며 오류 객체나 DB message를 출력하지 않는다.
- 기존 schema의 `actor_user_id`가 이미 nullable이므로 migration은 필요하지 않다.
- 기존 인증된 Audit actor FK 동작은 유지된다.

### Remaining BLOCKED

- OpenAI Live STT
- 인증된 desktop browser E2E
- iPhone Safari PTT
- Android Chrome PTT
- Cloudflare edge request-body size 제한 확인

### R3 — 전체 lint baseline 72건

- 심각도: Low (maintainability)
- 영향: 신규 회귀와 기존 debt를 전체 lint 결과만으로 구분하기 어렵다.
- 최소 후속 작업: 별도 debt ticket으로 baseline을 고정하고 점진 감축한다. C9.1 변경 파일 lint 0건은 유지한다.

### R4 — Production DB binding 검증 불가

- 심각도: Medium (deployment configuration)
- 근거: 저장소 `wrangler.json`에는 D1 binding 선언이 없고, 이번 검증은 Production 환경 접근을 금지했다.
- 최소 후속 작업: 배포 승인 전에 실제 runtime의 `DB` binding이 올바른 Production D1을 가리키는지 이름/ID를 값 노출 없이 운영자가 확인한다.

### R5 — prerequisite SHA 추적성

- 심각도: Low
- 근거: 승인된 `wrangler.json` 충돌 해결로 원본 prerequisite 두 커밋과 현재 커밋의 patch-id가 동일하지 않다.
- 최소 후속 작업: PR/release notes에 원본 SHA와 resolved SHA mapping 및 충돌 해결 원칙을 남긴다.

## 13. Release decision

# CONDITIONAL GO

코드·테스트·typecheck·build·disposable D1 migration·Voice security/privacy/atomicity 검증은 통과했고 PII/Secret 노출, cross-scope 접근, 중복 Draft 소비, rollback 실패 또는 migration 파괴 같은 즉시 **NO-GO** 사유는 확인되지 않았다.

다만 다음 조건을 충족하기 전에는 Production 배포를 승인하지 않는다.

1. 승인된 non-production 환경에서 Live STT를 통과한다.
2. 인증된 desktop browser E2E와 실제 iPhone Safari/Android Chrome PTT 검증을 통과한다.
3. Cloudflare edge request-body 제한이 애플리케이션 한도와 일치하는지 확인한다.
4. Production `DB` binding과 migration backup/restore 절차를 운영자가 확인한다.

코드·자동 테스트·disposable local migration·보안 P0 검증은 통과했다. OpenAI Live STT, 인증된 browser E2E, iPhone Safari, Android Chrome 및 Cloudflare edge body-size 확인이 완료되기 전에는 Production 배포를 승인하지 않는다. 이 검증에서는 push, 배포, Production migration, Production 데이터 접근, Secret 변경 또는 main 변경을 수행하지 않았다.
