import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import {
  MANIFEST_PATH,
  REPOSITORY_ROOT,
  assertPreflightEmpty,
  assertCommandSucceeded,
  buildExpectedSchemaContract,
  createApplyStateStore,
  executeApplyWorkflow,
  extractCheckExpressions,
  formatLocalFailure,
  loadAndValidatePlan,
  parseSingleStatementRows,
  parseMode,
  validatePostVerifyRows,
  validatePreflightRows,
} from '../migrate-local-d1.mjs';
import { superviseProcess } from '../scripts/local-d1-process-supervisor.mjs';

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
const STATE_MANIFEST_DIGEST = 'a'.repeat(64);
const STATE_PLAN_DIGEST = 'b'.repeat(64);
const INDEPENDENT_VOICE_DRAFT_SQL = `
  CREATE TABLE voice_work_order_drafts (
    id text PRIMARY KEY NOT NULL,
    status text DEFAULT 'review' NOT NULL
      CHECK ((status IN ('review', 'consumed', 'expired', 'discarded'))),
    draft_version integer DEFAULT 1 NOT NULL CHECK (draft_version >= 1)
  )`;

function makeStateStore() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'motoworks-apply-state-'));
  const controlRoot = path.join(repoRoot, '.wrangler/local-dev/control');
  const store = createApplyStateStore({ repoRoot, controlRoot, manifestDigest: 'a'.repeat(64),
    planDigest: 'b'.repeat(64), runId: crypto.randomUUID() });
  return { repoRoot, controlRoot, store };
}

function stateRecord(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    sequence: 1,
    manifestDigest: STATE_MANIFEST_DIGEST,
    migrationPlanDigest: STATE_PLAN_DIGEST,
    runId: crypto.randomUUID(),
    status: 'APPLYING',
    timestamp: '2026-09-13T00:00:00.000Z',
    ...overrides,
  };
}

function stateHistoryFixture(records: Array<Record<string, unknown>>, rawFile?: string) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'motoworks-state-history-'));
  const controlRoot = path.join(repoRoot, '.wrangler/local-dev/control');
  fs.mkdirSync(controlRoot, { recursive: true });
  for (const record of records) {
    const name = `${String(record.runId)}-${String(record.sequence).padStart(2, '0')}-${String(record.status)}.json`;
    fs.writeFileSync(path.join(controlRoot, name), JSON.stringify(record));
  }
  if (rawFile !== undefined) fs.writeFileSync(path.join(controlRoot, 'corrupt.json'), rawFile);
  return { repoRoot, controlRoot };
}

function expectStateHistoryBlocked(records: Array<Record<string, unknown>>, rawFile?: string) {
  const fixture = stateHistoryFixture(records, rawFile);
  try {
    expect(() => createApplyStateStore({ repoRoot: fixture.repoRoot, controlRoot: fixture.controlRoot,
      manifestDigest: STATE_MANIFEST_DIGEST, planDigest: STATE_PLAN_DIGEST }))
      .toThrow(expect.objectContaining({ code: 'APPLY_STATE_INVALID' }));
    expect(fs.existsSync(path.join(fixture.controlRoot, 'apply.lock'))).toBe(false);
    expect(fs.readdirSync(fixture.controlRoot).filter((name) => name.endsWith('.json')))
      .toHaveLength(records.length + (rawFile === undefined ? 0 : 1));
  } finally { fs.rmSync(fixture.repoRoot, { recursive: true, force: true }); }
}

function postVerifyFixture() {
  const plan = loadAndValidatePlan();
  const contract = buildExpectedSchemaContract(plan);
  const empty = { c: null, d: null, e: null, f: null, g: null, h: null };
  const rows: Array<Record<string, unknown>> = [];
  for (const [name, table] of contract.tables) {
    rows.push({ kind: 'schema', a: 'table', b: name, c: name,
      d: name === 'voice_work_order_drafts' ? INDEPENDENT_VOICE_DRAFT_SQL :
        `CREATE TABLE ${name} (placeholder text)`, e: null, f: null, g: null, h: null });
    table.columns.forEach((column: Record<string, unknown>, cid: number) => rows.push({
      kind: 'column', a: name, b: cid, c: column.name, d: column.type, e: column.notnull,
      f: column.defaultValue, g: column.pk, h: null,
    }));
    table.foreignKeys.forEach((foreignKey: Record<string, unknown>, id: number) => rows.push({
      kind: 'fk', a: name, b: id, c: 0, d: foreignKey.from, e: foreignKey.table,
      f: foreignKey.to, g: foreignKey.onUpdate, h: foreignKey.onDelete,
    }));
  }
  for (const [name, index] of contract.indexes) {
    rows.push({ kind: 'schema', a: 'index', b: name, c: index.table,
      d: `CREATE INDEX ${name}`, e: null, f: null, g: null, h: null });
    rows.push({ kind: 'index', a: index.table, b: name, c: index.unique, d: 'c', e: 0,
      f: null, g: null, h: null });
    index.columns.forEach((column: string, seq: number) => rows.push({
      kind: 'index_column', a: name, b: seq, c: seq, d: column, e: null, f: null, g: null, h: null,
    }));
  }
  for (const [name, table] of contract.autoIndexes) rows.push({
    kind: 'schema', a: 'index', b: name, c: table,
    d: null, e: null, f: null, g: null, h: null,
  });
  contract.migrations.forEach((name: string, index: number) => rows.push({
    kind: 'migration', a: index + 1, b: name, c: '2026-01-01T00:00:00Z',
    d: null, e: null, f: null, g: null, h: null,
  }));
  rows.push({ kind: 'integrity', a: 'ok', b: null, ...empty });
  for (const name of ['__sentinel__', ...contract.businessTables]) rows.push({
    kind: 'row_count', a: name, b: 0, ...empty,
  });
  return { contract, rows };
}

describe('canonical local D1 migration tooling', () => {
  it('uses one manifest for the Vite and migration configuration', () => {
    const plan = loadAndValidatePlan();
    const viteConfig = fs.readFileSync(path.join(REPOSITORY_ROOT, 'vite.config.ts'), 'utf8');

    expect(plan.binding).toBe('DB');
    expect(plan.persistenceRoot).toBe(
      path.resolve(REPOSITORY_ROOT, '.wrangler/local-dev/state'),
    );
    expect(viteConfig).toContain("'local-d1.manifest.json'");
    expect(viteConfig).toContain("command === 'serve'");
    expect(viteConfig).toContain('productionBindingConfig');
    expect(viteConfig).toContain('persistState: { path: localD1PersistenceRoot }');
    expect(viteConfig).toContain('database_id: localD1Manifest.localIdentity');
  });

  it('resolves the same canonical root when invoked from another cwd', () => {
    const result = spawnSync(
      process.execPath,
      [path.join(REPOSITORY_ROOT, 'migrate-local-d1.mjs'), '--dry-run'],
      { cwd: os.tmpdir(), encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).canonicalRoot).toBe(
      path.resolve(REPOSITORY_ROOT, '.wrangler/local-dev/state'),
    );
  });

  it('contains exactly migrations 0000 through 0005 in order', () => {
    const plan = loadAndValidatePlan();
    expect(plan.migrations.map((migration: { number: string }) => migration.number)).toEqual([
      '0000',
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
    ]);
  });

  it('fails closed when a migration file is missing', () => {
    const missing = path.join(REPOSITORY_ROOT, 'drizzle', manifest.migrations[3].file);
    expect(() =>
      loadAndValidatePlan({
        existsSync: (filePath) => filePath !== missing && fs.existsSync(filePath),
      }),
    ).toThrow('missing migration 0003');
  });

  it('fails closed when a migration checksum changes', () => {
    const altered = structuredClone(manifest);
    altered.migrations[4].sha256 = crypto.createHash('sha256').update('changed').digest('hex');
    const manifestBytes = Buffer.from(JSON.stringify(altered));

    expect(() =>
      loadAndValidatePlan({
        readBytes: (filePath: string) =>
          filePath === MANIFEST_PATH ? manifestBytes : fs.readFileSync(filePath),
      }),
    ).toThrow('checksum mismatch for migration 0004');
  });

  it('normalizes checkout line endings before checksum verification', () => {
    expect(() =>
      loadAndValidatePlan({
        readBytes: (filePath: string) => {
          const bytes = fs.readFileSync(filePath);
          if (!filePath.endsWith('.sql')) return bytes;
          return Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'));
        },
      }),
    ).not.toThrow();
  });

  it('does not treat a Wrangler or SQL execution error as success', () => {
    expect(() =>
      assertCommandSucceeded({ status: 1, error: undefined }, 'migration apply'),
    ).toThrow('migration apply did not complete successfully');
  });

  it('requires an explicit local-only confirmation before apply', () => {
    expect(parseMode([])).toBe('dry-run');
    expect(parseMode(['--dry-run'])).toBe('dry-run');
    expect(parseMode(['--preflight'])).toBe('preflight');
    expect(() => parseMode(['--apply'])).toThrow('apply requires --confirm-local-only');
    expect(parseMode(['--apply', '--confirm-local-only'])).toBe('apply');
  });

  it('accepts only exact confirmed platform objects during preflight', () => {
    expect(validatePreflightRows([])).toBe(true);
    expect(validatePreflightRows([{ type: 'table', name: '_cf_METADATA', tbl_name: '_cf_METADATA', sql: 'CREATE TABLE' }])).toBe(true);
    expect(validatePreflightRows([{ type: 'table', name: 'acfx_orders', tbl_name: 'acfx_orders', sql: 'CREATE TABLE' }])).toBe(false);
    expect(validatePreflightRows([{ type: 'table', name: '_cf_UNKNOWN', tbl_name: '_cf_UNKNOWN', sql: 'CREATE TABLE' }])).toBe(false);
  });

  it('distinguishes a non-empty business schema from an invalid preflight result', () => {
    expect(() => assertPreflightEmpty([
      { type: 'table', name: 'users', tbl_name: 'users', sql: 'CREATE TABLE users (id text)' },
    ])).toThrow(expect.objectContaining({ code: 'PREFLIGHT_NOT_EMPTY' }));
    expect(() => assertPreflightEmpty([{ type: 'table' }]))
      .toThrow(expect.objectContaining({ code: 'QUERY_RESULT_INVALID' }));
  });

  it('strictly validates Wrangler JSON cardinality, success and row fields', () => {
    const valid = JSON.stringify([{ success: true, results: [] }]);
    expect(parseSingleStatementRows(valid)).toEqual([]);
    for (const value of ['[]', '[{"success":false,"results":[]}]',
      '[{"success":true,"results":[]},{"success":true,"results":[]}]',
      '[{"success":true,"results":null}]']) {
      expect(() => parseSingleStatementRows(value)).toThrow();
    }
    expect(validatePreflightRows([{ type: 'table', name: '_cf_METADATA', tbl_name: null, sql: null, extra: 1 }])).toBe(false);
  });

  it('rejects remote, preview, environment and target overrides', () => {
    for (const flag of ['--remote', '--preview', '--env', '-e', '--config', '-c', '--persist-to']) {
      expect(() => parseMode([flag])).toThrow('target override flags are forbidden');
    }
  });

  it('propagates CLI validation errors with a non-zero exit code and stable output', () => {
    const result = spawnSync(
      process.execPath,
      [path.join(REPOSITORY_ROOT, 'migrate-local-d1.mjs'), '--unsupported'],
      { cwd: REPOSITORY_ROOT, encoding: 'utf8' },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('MIGRATION_MANIFEST_INVALID');
  });

  it('does not hardcode a Miniflare SQLite hash path', () => {
    const source = fs.readFileSync(path.join(REPOSITORY_ROOT, 'migrate-local-d1.mjs'), 'utf8');
    expect(source).not.toContain('miniflare-D1DatabaseObject');
    expect(source).not.toMatch(/[0-9a-f]{64}\.sqlite/i);
    expect(source).not.toContain('DatabaseSync');
  });

  it('keeps canonical local state and backups outside Git', () => {
    const gitignore = fs.readFileSync(path.join(REPOSITORY_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^\/\.wrangler\/\s*$/m);
    expect(
      spawnSync('git', ['check-ignore', '.wrangler/local-dev/state/example.sqlite'], {
        cwd: REPOSITORY_ROOT,
      }).status,
    ).toBe(0);
    expect(
      spawnSync('git', ['check-ignore', '.wrangler/local-dev/backups/example.sqlite'], {
        cwd: REPOSITORY_ROOT,
      }).status,
    ).toBe(0);
  });

  it('runs preflight before apply and never applies when preflight fails', async () => {
    const calls: string[] = [];
    const stateStore = { write: (status: string) => calls.push(`state:${status}`), block() {}, release() {} };
    await expect(executeApplyWorkflow({ plan: loadAndValidatePlan(), stateStore,
      preflight: async () => { calls.push('preflight'); throw new Error('not empty'); },
      apply: async () => calls.push('apply'), verify: async () => calls.push('verify') })).rejects.toThrow();
    expect(calls).toEqual(['preflight']);
  });

  it('cannot spawn apply when no same-process preflight function is supplied', async () => {
    let applies = 0;
    await expect(executeApplyWorkflow({ plan: loadAndValidatePlan(),
      stateStore: { write() {}, block() {}, release() {} }, preflight: undefined as never,
      apply: async () => { applies += 1; }, verify: async () => {} })).rejects.toThrow();
    expect(applies).toBe(0);
  });

  it('persists APPLYING then VERIFIED around one apply and verify', async () => {
    const calls: string[] = [];
    const stateStore = { write: (status: string) => calls.push(`state:${status}`), block() {}, release() {} };
    await executeApplyWorkflow({ plan: loadAndValidatePlan(), stateStore,
      preflight: async () => { calls.push('preflight'); return []; },
      apply: async () => calls.push('apply'), verify: async () => calls.push('verify') });
    expect(calls).toEqual(['preflight', 'state:APPLYING', 'apply', 'verify', 'state:VERIFIED']);
  });

  it('persists OUTCOME_UNKNOWN and blocks interpretation after verify failure', async () => {
    const calls: string[] = [];
    const stateStore = { write: (status: string) => calls.push(status), block() {}, release() {} };
    await expect(executeApplyWorkflow({ plan: loadAndValidatePlan(), stateStore,
      preflight: async () => [], apply: async () => {}, verify: async () => { throw new Error('bad'); } }))
      .rejects.toMatchObject({ code: 'POST_VERIFY_FAILED' });
    expect(calls).toEqual(['APPLYING', 'OUTCOME_UNKNOWN']);
  });

  it('blocks reapply after a persisted post-verify failure', async () => {
    const first = makeStateStore();
    await expect(executeApplyWorkflow({ plan: loadAndValidatePlan(), stateStore: first.store,
      preflight: async () => [], apply: async () => {}, verify: async () => { throw new Error('bad'); } }))
      .rejects.toMatchObject({ code: 'POST_VERIFY_FAILED' });
    first.store.release();
    expect(() => createApplyStateStore({ repoRoot: first.repoRoot, controlRoot: first.controlRoot,
      manifestDigest: 'a'.repeat(64), planDigest: 'b'.repeat(64) })).toThrow('existing apply outcome');
    fs.rmSync(first.repoRoot, { recursive: true, force: true });
  });

  it.each(['APPLYING', 'OUTCOME_UNKNOWN'])('blocks a later apply while %s is unresolved', (status) => {
    const first = makeStateStore();
    first.store.write('APPLYING');
    if (status === 'OUTCOME_UNKNOWN') first.store.write('OUTCOME_UNKNOWN');
    first.store.release();
    expect(() => createApplyStateStore({ repoRoot: first.repoRoot, controlRoot: first.controlRoot,
      manifestDigest: 'a'.repeat(64), planDigest: 'b'.repeat(64) })).toThrow('existing apply outcome');
    fs.rmSync(first.repoRoot, { recursive: true, force: true });
  });

  it('uses an exclusive lock and append-only atomic state files', () => {
    const first = makeStateStore();
    expect(() => createApplyStateStore({ repoRoot: first.repoRoot, controlRoot: first.controlRoot,
      manifestDigest: 'a'.repeat(64), planDigest: 'b'.repeat(64) })).toThrow('already locked');
    first.store.write('APPLYING');
    first.store.write('VERIFIED');
    expect(fs.readdirSync(first.controlRoot).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(fs.readdirSync(first.controlRoot).filter((name) => name.endsWith('.json'))).toHaveLength(2);
    first.store.release();
    fs.rmSync(first.repoRoot, { recursive: true, force: true });
  });

  it('accepts only a complete APPLYING to VERIFIED history and still blocks reapply', () => {
    const runId = crypto.randomUUID();
    expectStateHistoryBlocked([
      stateRecord({ runId }),
      stateRecord({ runId, sequence: 2, status: 'VERIFIED', timestamp: '2026-09-13T00:00:01.000Z' }),
    ]);
  });

  it('rejects standalone terminal states and UNKNOWN followed by VERIFIED', () => {
    expectStateHistoryBlocked([stateRecord({ status: 'VERIFIED' })]);
    expectStateHistoryBlocked([stateRecord({ status: 'OUTCOME_UNKNOWN' })]);
    const runId = crypto.randomUUID();
    expectStateHistoryBlocked([
      stateRecord({ runId }),
      stateRecord({ runId, sequence: 2, status: 'OUTCOME_UNKNOWN', timestamp: '2026-09-13T00:00:01.000Z' }),
      stateRecord({ runId, sequence: 3, status: 'VERIFIED', timestamp: '2026-09-13T00:00:02.000Z' }),
    ]);
  });

  it('rejects duplicate, missing, reversed and mixed-run state histories', () => {
    const runId = crypto.randomUUID();
    expectStateHistoryBlocked([stateRecord({ runId }),
      stateRecord({ runId, status: 'VERIFIED' })]);
    expectStateHistoryBlocked([stateRecord({ runId }),
      stateRecord({ runId, sequence: 3, status: 'VERIFIED' })]);
    expectStateHistoryBlocked([stateRecord({ runId, sequence: 2 }),
      stateRecord({ runId, sequence: 1, status: 'VERIFIED' })]);
    expectStateHistoryBlocked([stateRecord(), stateRecord()]);
  });

  it('rejects state digest, timestamp, JSON, extra-field and status corruption without deleting it', () => {
    expectStateHistoryBlocked([stateRecord({ manifestDigest: 'c'.repeat(64) })]);
    expectStateHistoryBlocked([stateRecord({ migrationPlanDigest: 'not-a-digest' })]);
    expectStateHistoryBlocked([stateRecord({ timestamp: 'not-a-time' })]);
    const runId = crypto.randomUUID();
    expectStateHistoryBlocked([stateRecord({ runId, timestamp: '2026-09-13T00:00:02.000Z' }),
      stateRecord({ runId, sequence: 2, status: 'VERIFIED', timestamp: '2026-09-13T00:00:01.000Z' })]);
    expectStateHistoryBlocked([stateRecord({ extra: true })]);
    expectStateHistoryBlocked([stateRecord({ status: 'UNKNOWN' })]);
    expectStateHistoryBlocked([], '{invalid');
  });

  it('rejects and preserves an unexpected or incomplete control artifact', () => {
    const fixture = stateHistoryFixture([]);
    const artifact = path.join(fixture.controlRoot, '.interrupted.tmp');
    fs.writeFileSync(artifact, 'incomplete');
    try {
      expect(() => createApplyStateStore({ repoRoot: fixture.repoRoot, controlRoot: fixture.controlRoot,
        manifestDigest: STATE_MANIFEST_DIGEST, planDigest: STATE_PLAN_DIGEST }))
        .toThrow(expect.objectContaining({ code: 'APPLY_STATE_INVALID' }));
      expect(fs.readFileSync(artifact, 'utf8')).toBe('incomplete');
    } finally { fs.rmSync(fixture.repoRoot, { recursive: true, force: true }); }
  });

  it('rejects control path escape and symlink components', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'motoworks-state-path-'));
    expect(() => createApplyStateStore({ repoRoot, controlRoot: path.join(repoRoot, '..', 'outside'),
      manifestDigest: 'a'.repeat(64), planDigest: 'b'.repeat(64) })).toThrow('not canonical');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'motoworks-state-target-'));
    fs.symlinkSync(outside, path.join(repoRoot, '.wrangler'), 'junction');
    expect(() => createApplyStateStore({ repoRoot,
      controlRoot: path.join(repoRoot, '.wrangler/local-dev/control'), manifestDigest: 'a'.repeat(64),
      planDigest: 'b'.repeat(64) })).toThrow('cannot contain symbolic links');
    fs.rmSync(repoRoot, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('validates complete schema, tracking order, integrity and zero business rows', () => {
    const fixture = postVerifyFixture();
    expect(validatePostVerifyRows(fixture.rows, fixture.contract)).toBe(true);
    const migration = fixture.rows.find((row) => row.kind === 'migration' && row.a === 2)!;
    migration.a = 1;
    expect(validatePostVerifyRows(fixture.rows, fixture.contract)).toBe(false);
  });

  it.each([
    ['null row count', (rows: Array<Record<string, unknown>>) => { rows.find((row) => row.kind === 'row_count')!.b = null; }],
    ['string row count', (rows: Array<Record<string, unknown>>) => { rows.find((row) => row.kind === 'row_count')!.b = '0'; }],
    ['NaN row count', (rows: Array<Record<string, unknown>>) => { rows.find((row) => row.kind === 'row_count')!.b = Number.NaN; }],
    ['unknown kind', (rows: Array<Record<string, unknown>>) => { rows.push({ kind: 'unknown', a: null, b: null, c: null, d: null, e: null, f: null, g: null, h: null }); }],
    ['foreign key mismatch', (rows: Array<Record<string, unknown>>) => { rows.find((row) => row.kind === 'fk')!.h = 'CASCADE'; }],
    ['unique mismatch', (rows: Array<Record<string, unknown>>) => { rows.find((row) => row.kind === 'index' && row.c === 1)!.c = 0; }],
    ['index sequence type mismatch', (rows: Array<Record<string, unknown>>) => { rows.find((row) => row.kind === 'index_column')!.b = '0'; }],
    ['unexpected autoindex', (rows: Array<Record<string, unknown>>) => { rows.push({ kind: 'schema', a: 'index', b: 'sqlite_autoindex_extra_1', c: 'service_orders', d: null, e: null, f: null, g: null, h: null }); }],
    ['check mismatch', (rows: Array<Record<string, unknown>>) => { rows.find((row) => row.kind === 'schema' && row.b === 'voice_work_order_drafts')!.d = 'CREATE TABLE voice_work_order_drafts'; }],
  ])('rejects post-verify contract mismatch: %s', (_name, mutate) => {
    const fixture = postVerifyFixture();
    mutate(fixture.rows);
    expect(validatePostVerifyRows(fixture.rows, fixture.contract)).toBe(false);
  });

  it('extracts CHECK expressions while ignoring comments and string literals', () => {
    const normal = extractCheckExpressions("CREATE TABLE x (v integer CHECK ((v >= 1)), note text DEFAULT 'CHECK (v >= 1)' /* CHECK (v >= 1) */)");
    const varied = extractCheckExpressions('create table x (v integer check ( V >= 1 ))');
    expect(normal).toEqual(varied);
    expect(normal).toHaveLength(1);
  });

  it.each([
    ['OR suffix', "CREATE TABLE voice_work_order_drafts (status text CHECK (status IN ('review','consumed','expired','discarded')), draft_version integer CHECK (draft_version >= 1 OR 1))"],
    ['OR prefix', "CREATE TABLE voice_work_order_drafts (status text CHECK (1 OR status IN ('review','consumed','expired','discarded')), draft_version integer CHECK (draft_version >= 1))"],
    ['comment disguise', "CREATE TABLE voice_work_order_drafts (status text, draft_version integer CHECK (draft_version >= 1)) /* CHECK (status IN ('review','consumed','expired','discarded')) */"],
    ['string disguise', "CREATE TABLE voice_work_order_drafts (status text DEFAULT 'CHECK (status IN (review))', draft_version integer CHECK (draft_version >= 1))"],
    ['expanded status', "CREATE TABLE voice_work_order_drafts (status text CHECK (status IN ('review','consumed','expired','discarded','other')), draft_version integer CHECK (draft_version >= 1))"],
    ['missing status', 'CREATE TABLE voice_work_order_drafts (status text, draft_version integer CHECK (draft_version >= 1))'],
    ['operator changed', "CREATE TABLE voice_work_order_drafts (status text CHECK (status IN ('review','consumed','expired','discarded')), draft_version integer CHECK (draft_version > 1))"],
    ['extra check', "CREATE TABLE voice_work_order_drafts (status text CHECK (status IN ('review','consumed','expired','discarded')) CHECK (1), draft_version integer CHECK (draft_version >= 1))"],
  ])('rejects independently authored CHECK mutation: %s', (_name, sql) => {
    const fixture = postVerifyFixture();
    fixture.rows.find((row) => row.kind === 'schema' && row.b === 'voice_work_order_drafts')!.d = sql;
    expect(validatePostVerifyRows(fixture.rows, fixture.contract)).toBe(false);
  });

  it('accepts independent CHECK SQL with safe case, whitespace and outer-parenthesis differences', () => {
    const fixture = postVerifyFixture();
    fixture.rows.find((row) => row.kind === 'schema' && row.b === 'voice_work_order_drafts')!.d =
      "create table voice_work_order_drafts (status text check (((STATUS in ('review', 'consumed', 'expired', 'discarded')))), draft_version integer check (((DRAFT_VERSION >= 1))))";
    expect(validatePostVerifyRows(fixture.rows, fixture.contract)).toBe(true);
  });
});

describe('H2.2 local diagnostic output boundary', () => {
  async function baselineFailure() {
    return superviseProcess({ executable: 'unused', args: [], cwd: REPOSITORY_ROOT,
      mode: 'query', timeoutMs: 500, parseResult: undefined,
      spawnImplementation() { throw new Error('test must not spawn'); },
      observer: { snapshot: async () => [] } }).catch((error: unknown) => error);
  }

  it('emits one strict JSON object only for a local preflight failure', async () => {
    const failure = formatLocalFailure(['--preflight'], await baselineFailure());
    expect(failure.code).toBe('QUERY_RESULT_INVALID');
    const diagnostic = JSON.parse(failure.diagnostic!);
    expect(Array.isArray(diagnostic)).toBe(false);
    expect(diagnostic).toMatchObject({
      stage: 'BASELINE_SNAPSHOT', reason: 'SNAPSHOT_INVALID', directSpawnAttempted: false,
    });
    expect(failure.diagnostic).not.toContain(REPOSITORY_ROOT);
    expect(failure.diagnostic).not.toContain('test must not spawn');
  });

  it.each([[], ['--dry-run'], ['--verify'], ['--apply', '--confirm-local-only'],
    ['--preflight', '--remote'], ['--preflight', '--apply']].map((argv) => ({ argv })))(
    'does not expose details outside valid local preflight %#', async ({ argv }) => {
      const failure = formatLocalFailure(argv, await baselineFailure());
      expect(failure).toEqual({ code: 'QUERY_RESULT_INVALID' });
    },
  );

  it('never serializes raw errors, causes, paths or arbitrary objects', () => {
    const error = new Error('private-path private-output', { cause: new Error('private-secret') });
    expect(formatLocalFailure(['--preflight'], error)).toEqual({
      code: 'MIGRATION_MANIFEST_INVALID',
    });
    expect(formatLocalFailure(['--preflight'], { code: 'private', diagnostic: { pid: 93001 } }))
      .toEqual({ code: 'MIGRATION_MANIFEST_INVALID' });
  });
});
