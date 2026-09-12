import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ERROR_CODES,
  LocalD1ProcessError,
  assertLocalWranglerArgs,
  createRestrictedEnvironment,
  getLifecycleDiagnostic,
  serializeLifecycleDiagnostic,
  superviseProcess,
} from './scripts/local-d1-process-supervisor.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const REPOSITORY_ROOT = path.dirname(SCRIPT_PATH);
export const MANIFEST_PATH = path.join(REPOSITORY_ROOT, 'local-d1.manifest.json');
const EXPECTED_MIGRATIONS = [
  '0000_heavy_apocalypse.sql',
  '0001_add_plate_digits_hash.sql',
  '0002_steep_misty_knight.sql',
  '0003_add_idempotency_key.sql',
  '0004_add_idempotency_fingerprint.sql',
  '0005_add_voice_work_order_drafts.sql',
];

function fail(message, code = ERROR_CODES.MIGRATION_MANIFEST_INVALID) {
  throw new LocalD1ProcessError(code, `Local D1 safety check failed: ${message}`);
}

function failApplyState(message) {
  fail(message, ERROR_CODES.APPLY_STATE_INVALID);
}

function sha256(bytes) {
  const normalized = bytes.toString('utf8').replaceAll('\r\n', '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    fail(`cannot read JSON file ${path.basename(filePath)}`);
  }
}

function assertInsideRepository(repoRoot, target, label) {
  const relative = path.relative(repoRoot, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    fail(`${label} must be a child of the repository root`);
  }
}

function assertNoSymlinkComponents(repoRoot, target) {
  let current = repoRoot;
  for (const part of path.relative(repoRoot, target).split(path.sep)) {
    current = path.join(current, part);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      fail('canonical persistence path cannot contain symbolic links');
    }
  }
}

function configuredNonLocalIdentities(repoRoot) {
  const identities = new Set();
  for (const relativePath of ['wrangler.json']) {
    const configPath = path.join(repoRoot, relativePath);
    if (!fs.existsSync(configPath)) continue;
    const config = readJson(configPath);
    for (const database of config.d1_databases ?? []) {
      if (database.database_id) identities.add(database.database_id);
      if (database.preview_database_id) identities.add(database.preview_database_id);
    }
  }
  return identities;
}

export function loadAndValidatePlan({
  repoRoot = REPOSITORY_ROOT,
  manifestPath = MANIFEST_PATH,
  existsSync = fs.existsSync,
  readBytes = (filePath) => fs.readFileSync(filePath),
} = {}) {
  const manifest = JSON.parse(readBytes(manifestPath).toString('utf8'));
  if (manifest.version !== 1) fail('unsupported manifest version');
  if (manifest.repositoryRoot !== '.') fail('repositoryRoot must be "."');
  if (manifest.binding !== 'DB') fail('binding must be DB');
  if (!/^motoworks-local-[a-z0-9-]+$/.test(manifest.localIdentity)) {
    fail('identity must be a fixed local-only value');
  }

  const persistenceRoot = path.resolve(repoRoot, manifest.persistenceRoot);
  const expectedPersistenceRoot = path.resolve(repoRoot, '.wrangler/local-dev/state');
  if (persistenceRoot !== expectedPersistenceRoot) {
    fail('persistence root is not canonical');
  }
  assertInsideRepository(repoRoot, persistenceRoot, 'persistence root');
  assertNoSymlinkComponents(repoRoot, persistenceRoot);

  if (configuredNonLocalIdentities(repoRoot).has(manifest.localIdentity)) {
    fail('local identity conflicts with a non-local Wrangler configuration');
  }

  const migrationDirectory = path.resolve(repoRoot, manifest.migrationDirectory);
  assertInsideRepository(repoRoot, migrationDirectory, 'migration directory');
  if (!Array.isArray(manifest.migrations)) fail('migrations must be an array');
  const names = manifest.migrations.map((migration) => migration.file);
  if (JSON.stringify(names) !== JSON.stringify(EXPECTED_MIGRATIONS)) {
    fail('migration manifest must contain exactly 0000 through 0005 in order');
  }

  const onDiskSql = fs
    .readdirSync(migrationDirectory)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  if (JSON.stringify(onDiskSql) !== JSON.stringify(EXPECTED_MIGRATIONS)) {
    fail('migration directory and manifest do not match');
  }

  const migrations = manifest.migrations.map((migration, index) => {
    if (migration.number !== String(index).padStart(4, '0')) {
      fail('migration numbers are not strictly ordered');
    }
    const filePath = path.join(migrationDirectory, migration.file);
    if (!existsSync(filePath)) fail(`missing migration ${migration.number}`);
    const actualChecksum = sha256(readBytes(filePath));
    if (actualChecksum !== migration.sha256) {
      fail(`checksum mismatch for migration ${migration.number}`);
    }
    return { ...migration, filePath };
  });

  return {
    repoRoot,
    persistenceRoot,
    binding: manifest.binding,
    databaseName: manifest.databaseName,
    localIdentity: manifest.localIdentity,
    migrationDirectory,
    migrations,
  };
}

export function parseMode(argv) {
  const forbidden = argv.filter((arg) =>
    ['--remote', '--preview', '--env', '-e', '--config', '-c', '--persist-to'].includes(arg),
  );
  if (forbidden.length > 0) fail('remote or target override flags are forbidden');

  const known = new Set([
    '--dry-run',
    '--preflight',
    '--apply',
    '--verify',
    '--confirm-local-only',
  ]);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length > 0) fail('unknown arguments are forbidden');

  const requested = ['--dry-run', '--preflight', '--apply', '--verify'].filter((arg) =>
    argv.includes(arg),
  );
  if (requested.length > 1) fail('choose exactly one operation');
  const mode = requested[0] ?? '--dry-run';
  if (mode === '--apply' && !argv.includes('--confirm-local-only')) {
    fail('apply requires --confirm-local-only');
  }
  if (mode !== '--apply' && argv.includes('--confirm-local-only')) {
    fail('--confirm-local-only is valid only with --apply');
  }
  return mode.slice(2);
}

export function assertCommandSucceeded(result, operation) {
  if (result.error || result.status !== 0) {
    fail(`${operation} did not complete successfully`);
  }
}

function wranglerBin(repoRoot) {
  const packagePath = path.join(repoRoot, 'node_modules/wrangler/package.json');
  const pkg = readJson(packagePath);
  const relativeBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.wrangler;
  if (!relativeBin) fail('local Wrangler executable is unavailable');
  return path.resolve(path.dirname(packagePath), relativeBin);
}

function runtimeConfigPath(plan) {
  return path.join(plan.repoRoot, '.wrangler/local-dev/wrangler.local.json');
}

function controlRootPath(plan) {
  return path.join(plan.repoRoot, '.wrangler/local-dev/control');
}

function digestPlan(plan) {
  return sha256(Buffer.from(JSON.stringify(plan.migrations.map(({ number, file, sha256: checksum }) => ({
    number,
    file,
    checksum,
  })))));
}

export function createApplyStateStore({ repoRoot, controlRoot, manifestDigest, planDigest, now = () => new Date(), runId = crypto.randomUUID() }) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runId) ||
      !/^[0-9a-f]{64}$/i.test(manifestDigest) || !/^[0-9a-f]{64}$/i.test(planDigest)) {
    failApplyState('invalid apply state identity');
  }
  const expectedRoot = path.resolve(repoRoot, '.wrangler/local-dev/control');
  if (path.resolve(controlRoot) !== expectedRoot) fail('apply control path is not canonical');
  assertInsideRepository(repoRoot, expectedRoot, 'apply control path');
  assertNoSymlinkComponents(repoRoot, expectedRoot);
  fs.mkdirSync(expectedRoot, { recursive: true, mode: 0o700 });
  assertNoSymlinkComponents(repoRoot, expectedRoot);
  const lockPath = path.join(expectedRoot, 'apply.lock');
  let lock;
  try { lock = fs.openSync(lockPath, 'wx', 0o600); }
  catch { failApplyState('local apply is already locked'); }

  try {
    const entries = fs.readdirSync(expectedRoot);
    if (entries.some((entry) => entry !== 'apply.lock' && !entry.endsWith('.json'))) {
      failApplyState('unexpected apply control artifact');
    }
    const names = entries.filter((entry) => entry.endsWith('.json')).sort();
    const records = names.map((name) => {
      let record;
      try { record = JSON.parse(fs.readFileSync(path.join(expectedRoot, name), 'utf8')); }
      catch { failApplyState('corrupt apply outcome state'); }
      if (!exactKeys(record, ['schemaVersion', 'sequence', 'manifestDigest', 'migrationPlanDigest',
        'runId', 'status', 'timestamp']) || record.schemaVersion !== 1 ||
          !Number.isInteger(record.sequence) || record.sequence <= 0 ||
          !/^[0-9a-f]{64}$/i.test(record.manifestDigest) || !/^[0-9a-f]{64}$/i.test(record.migrationPlanDigest) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.runId) ||
          !['APPLYING', 'OUTCOME_UNKNOWN', 'VERIFIED'].includes(record.status) ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(record.timestamp) ||
          Number.isNaN(Date.parse(record.timestamp)) || record.manifestDigest !== manifestDigest ||
          record.migrationPlanDigest !== planDigest ||
          name !== `${record.runId}-${String(record.sequence).padStart(2, '0')}-${record.status}.json`) {
        failApplyState('invalid apply outcome state');
      }
      return record;
    });
    if (records.length > 0) {
      if (new Set(records.map((record) => record.runId)).size !== 1) failApplyState('mixed apply runs');
      records.sort((left, right) => left.sequence - right.sequence);
      if (records.some((record, index) => record.sequence !== index + 1) ||
          records.some((record, index) => index > 0 &&
            Date.parse(record.timestamp) < Date.parse(records[index - 1].timestamp))) {
        failApplyState('invalid apply state ordering');
      }
      const history = records.map((record) => record.status).join('>');
      if (!['APPLYING', 'APPLYING>OUTCOME_UNKNOWN', 'APPLYING>VERIFIED'].includes(history)) {
        failApplyState('invalid apply state transition history');
      }
      failApplyState('existing apply outcome blocks migration');
    }
  } catch (error) {
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
    throw error;
  }

  let sequence = 0;
  let released = false;
  let preserveLock = false;
  return {
    write(status) {
      if (released || !['APPLYING', 'OUTCOME_UNKNOWN', 'VERIFIED'].includes(status)) fail('invalid apply state transition');
      const allowed = sequence === 0 ? status === 'APPLYING' :
        sequence === 1 ? ['OUTCOME_UNKNOWN', 'VERIFIED'].includes(status) : false;
      if (!allowed) fail('invalid apply state transition');
      sequence += 1;
      const record = {
        schemaVersion: 1,
        sequence,
        manifestDigest,
        migrationPlanDigest: planDigest,
        runId,
        status,
        timestamp: now().toISOString(),
      };
      const base = `${runId}-${String(sequence).padStart(2, '0')}-${status}`;
      const temporary = path.join(expectedRoot, `.${base}.tmp`);
      const destination = path.join(expectedRoot, `${base}.json`);
      let handle;
      try {
        handle = fs.openSync(temporary, 'wx', 0o600);
        fs.writeFileSync(handle, `${JSON.stringify(record)}\n`, 'utf8');
        fs.fsyncSync(handle);
        fs.closeSync(handle);
        handle = undefined;
        if (fs.existsSync(destination)) fail('apply outcome state already exists');
        fs.renameSync(temporary, destination);
      } catch (error) {
        if (handle !== undefined) fs.closeSync(handle);
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
        throw error;
      }
      return record;
    },
    block() {
      preserveLock = true;
    },
    release() {
      if (released) return;
      released = true;
      fs.closeSync(lock);
      if (!preserveLock) fs.unlinkSync(lockPath);
    },
  };
}

function writeRuntimeConfig(plan) {
  const configPath = runtimeConfigPath(plan);
  const configDirectory = path.dirname(configPath);
  fs.mkdirSync(configDirectory, { recursive: true });
  const sourceConfig = readJson(path.join(plan.repoRoot, 'wrangler.json'));
  const config = {
    name: 'motoworks-local-development',
    main: 'vinext/server/fetch-handler',
    compatibility_date: sourceConfig.compatibility_date,
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [
      {
        binding: plan.binding,
        database_name: plan.databaseName,
        database_id: plan.localIdentity,
        migrations_dir: path
          .relative(configDirectory, plan.migrationDirectory)
          .replaceAll(path.sep, '/'),
        migrations_table: 'd1_migrations',
      },
    ],
  };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return configPath;
}

function wranglerArgs(plan, configPath, command) {
  return [
    wranglerBin(plan.repoRoot),
    'd1',
    ...command,
    plan.databaseName,
    '--local',
    '--config',
    configPath,
    '--persist-to',
    plan.persistenceRoot,
  ];
}

async function executeWrangler(plan, args, options) {
  assertLocalWranglerArgs(args, {
    mode: options.mode,
    target: {
      wranglerBin: wranglerBin(plan.repoRoot),
      databaseName: plan.databaseName,
      configPath: options.configPath,
      persistenceRoot: plan.persistenceRoot,
    },
    expectedQuery: options.query,
  });
  const environment = {
    ...createRestrictedEnvironment(),
    WRANGLER_LOG_PATH: path.join(plan.repoRoot, '.wrangler/local-dev/logs'),
  };
  return superviseProcess({
    executable: process.execPath,
    args,
    cwd: plan.repoRoot,
    mode: options.mode,
    timeoutMs: options.timeoutMs,
    parseResult: options.parseResult,
    validateResult: options.validateResult,
    environment,
  });
}

export function parseSingleStatementRows(stdout) {
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error('invalid result cardinality');
  const statement = parsed[0];
  if (!statement || statement.success !== true || !Array.isArray(statement.results)) {
    throw new Error('invalid statement result');
  }
  return statement.results;
}

const PREFLIGHT_QUERY = Object.freeze({
  id: 'PREFLIGHT_SCHEMA',
  sql: "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE type IN ('table','view','trigger','index') ORDER BY type, name",
});
const CONFIRMED_PLATFORM_OBJECTS = new Set(['_cf_METADATA', 'sqlite_sequence']);

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort((left, right) => left.localeCompare(right))) ===
      JSON.stringify([...keys].sort((left, right) => left.localeCompare(right)));
}

export function validatePreflightRows(rows) {
  if (!Array.isArray(rows)) return false;
  return rows.every((row) => {
    if (!validPreflightRow(row)) return false;
    return CONFIRMED_PLATFORM_OBJECTS.has(row.name);
  });
}

function validPreflightRow(row) {
  return exactKeys(row, ['type', 'name', 'tbl_name', 'sql']) &&
    ['table', 'view', 'trigger', 'index'].includes(row.type) && typeof row.name === 'string' &&
    (row.tbl_name === null || typeof row.tbl_name === 'string') &&
    (row.sql === null || typeof row.sql === 'string');
}

export function assertPreflightEmpty(rows) {
  if (!Array.isArray(rows) || !rows.every(validPreflightRow)) {
    throw new LocalD1ProcessError(ERROR_CODES.QUERY_RESULT_INVALID);
  }
  if (!validatePreflightRows(rows)) throw new LocalD1ProcessError(ERROR_CODES.PREFLIGHT_NOT_EMPTY);
  return true;
}

export async function runPreflight(plan, configPath = runtimeConfigPath(plan)) {
  const args = wranglerArgs(plan, configPath, ['execute']);
  args.push('--command', PREFLIGHT_QUERY.sql, '--json');
  const execution = await executeWrangler(plan, args, {
    mode: 'query',
    timeoutMs: 15_000,
    parseResult: parseSingleStatementRows,
    validateResult: (rows) => Array.isArray(rows) && rows.every(validPreflightRow),
    configPath,
    query: PREFLIGHT_QUERY,
  });
  assertPreflightEmpty(execution.result);
  return execution.result;
}

const BUSINESS_TABLES = [
  'audit_logs', 'correction_logs', 'customer_merge_candidates', 'customers', 'document_batches',
  'documents', 'extracted_fields', 'extraction_jobs', 'organizations', 'payments', 'price_rules',
  'receivables', 'rental_companies', 'rental_contracts', 'review_tasks', 'service_item_aliases',
  'service_items', 'service_orders', 'shops', 'user_shop_roles', 'roles', 'users',
  'vehicle_type_aliases', 'vehicles', 'security_rate_limits', 'voice_work_order_drafts',
];

const rowCountSql = BUSINESS_TABLES.map((table) =>
  `UNION ALL SELECT 'row_count','${table}',COUNT(*),NULL,NULL,NULL,NULL,NULL,NULL FROM \`${table}\``).join(' ');
const POST_VERIFY_QUERY = Object.freeze({
  id: 'POST_VERIFY_SCHEMA',
  sql: [
    "WITH objects AS (SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type IN ('table','view','trigger','index'))",
    "SELECT 'schema' kind,type a,name b,tbl_name c,sql d,NULL e,NULL f,NULL g,NULL h FROM objects",
    "UNION ALL SELECT 'migration',id,name,applied_at,NULL,NULL,NULL,NULL,NULL FROM d1_migrations",
    "UNION ALL SELECT 'column',s.name,p.cid,p.name,p.type,p.notnull,p.dflt_value,p.pk,NULL FROM sqlite_schema s JOIN pragma_table_info(s.name) p WHERE s.type='table'",
    "UNION ALL SELECT 'fk',s.name,p.id,p.seq,p.[from],p.[table],p.[to],p.on_update,p.on_delete FROM sqlite_schema s JOIN pragma_foreign_key_list(s.name) p WHERE s.type='table'",
    "UNION ALL SELECT 'index',s.name,p.name,p.[unique],p.origin,p.partial,NULL,NULL,NULL FROM sqlite_schema s JOIN pragma_index_list(s.name) p WHERE s.type='table' AND p.origin='c'",
    "UNION ALL SELECT 'index_column',i.name,p.seqno,p.cid,p.name,NULL,NULL,NULL,NULL FROM sqlite_schema i JOIN pragma_index_info(i.name) p WHERE i.type='index' AND i.sql IS NOT NULL",
    "UNION ALL SELECT 'integrity',integrity_check,NULL,NULL,NULL,NULL,NULL,NULL,NULL FROM pragma_integrity_check",
    "UNION ALL SELECT 'fk_violation',[table],rowid,parent,fkid,NULL,NULL,NULL,NULL FROM pragma_foreign_key_check",
    "UNION ALL SELECT 'row_count','__sentinel__',0,NULL,NULL,NULL,NULL,NULL,NULL",
    rowCountSql,
    'ORDER BY kind,a,b,c',
  ].join(' '),
});

function normalizeSql(value) {
  return String(value ?? '').replaceAll(/\s+/g, '').replaceAll('`', '').replaceAll('"', '').toLowerCase();
}

function tokenizeSql(sql) {
  const tokens = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '-' && sql[index + 1] === '-') {
      index += 2;
      while (index < sql.length && !['\r', '\n'].includes(sql[index])) index += 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      if (end < 0) throw new Error('unterminated SQL comment');
      index = end + 2;
      continue;
    }
    if (char === "'") {
      let value = '';
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") { value += "'"; index += 2; continue; }
        if (sql[index] === "'") { index += 1; closed = true; break; }
        value += sql[index]; index += 1;
      }
      if (!closed) throw new Error('unterminated SQL string');
      tokens.push({ type: 'string', value });
      continue;
    }
    if (['`', '"', '['].includes(char)) {
      const close = char === '[' ? ']' : char;
      let value = '';
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === close && sql[index + 1] === close && close !== ']') {
          value += close; index += 2; continue;
        }
        if (sql[index] === close) { index += 1; closed = true; break; }
        value += sql[index]; index += 1;
      }
      if (!closed) throw new Error('unterminated SQL identifier');
      tokens.push({ type: 'word', value: value.toLowerCase() });
      continue;
    }
    const word = sql.slice(index).match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
    if (word) { tokens.push({ type: 'word', value: word.toLowerCase() }); index += word.length; continue; }
    const number = sql.slice(index).match(/^(?:\d+(?:\.\d*)?|\.\d+)/)?.[0];
    if (number) { tokens.push({ type: 'number', value: String(Number(number)) }); index += number.length; continue; }
    const operator = ['>=', '<=', '<>', '!=', '==', '||'].find((value) => sql.startsWith(value, index));
    if (operator) { tokens.push({ type: 'operator', value: operator }); index += operator.length; continue; }
    if ('(),;=<>+-*/%'.includes(char)) {
      tokens.push({ type: 'operator', value: char }); index += 1; continue;
    }
    throw new Error('unsupported SQL token');
  }
  return tokens;
}

function stripOuterParentheses(tokens) {
  let result = tokens;
  while (result[0]?.value === '(' && result.at(-1)?.value === ')') {
    let depth = 0;
    let wrapsAll = true;
    for (let index = 0; index < result.length; index += 1) {
      if (result[index].value === '(') depth += 1;
      if (result[index].value === ')') depth -= 1;
      if (depth === 0 && index < result.length - 1) { wrapsAll = false; break; }
      if (depth < 0) throw new Error('invalid SQL parentheses');
    }
    if (!wrapsAll || depth !== 0) break;
    result = result.slice(1, -1);
  }
  return result;
}

function canonicalCheck(tokens) {
  return stripOuterParentheses(tokens).map((token) => `${token.type}:${JSON.stringify(token.value)}`).join('|');
}

export function extractCheckExpressions(sql) {
  if (typeof sql !== 'string') throw new Error('SQL text is required');
  const tokens = tokenizeSql(sql);
  const checks = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].type !== 'word' || tokens[index].value !== 'check') continue;
    if (tokens[index + 1]?.value !== '(') throw new Error('invalid CHECK clause');
    let depth = 0;
    let end = -1;
    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      if (tokens[cursor].value === '(') depth += 1;
      if (tokens[cursor].value === ')') depth -= 1;
      if (depth === 0) { end = cursor; break; }
      if (depth < 0) throw new Error('invalid CHECK parentheses');
    }
    if (end < 0) throw new Error('unterminated CHECK clause');
    checks.push(canonicalCheck(tokens.slice(index + 2, end)));
    index = end;
  }
  return checks.sort((left, right) => left.localeCompare(right));
}

function splitTopLevel(value) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote) { if (character === quote && value[index - 1] !== '\\') quote = null; continue; }
    if (["'", '"', '`'].includes(character)) { quote = character; continue; }
    if (character === '(') depth += 1;
    if (character === ')') depth -= 1;
    if (character === ',' && depth === 0) { parts.push(value.slice(start, index).trim()); start = index + 1; }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

export function buildExpectedSchemaContract(plan) {
  const tables = new Map();
  const indexes = new Map();
  const source = plan.migrations.map((migration) => fs.readFileSync(migration.filePath, 'utf8')).join('\n');
  for (const match of source.matchAll(/CREATE TABLE\s+`([^`]+)`\s*\(([\s\S]*?)\);/gi)) {
    const [, tableName, body] = match;
    const table = { columns: [], foreignKeys: [], checks: extractCheckExpressions(match[0]) };
    for (const part of splitTopLevel(body)) {
      const foreignKey = part.match(/FOREIGN KEY\s*\(`([^`]+)`\)\s*REFERENCES\s*`([^`]+)`\s*\(`([^`]+)`\)([\s\S]*)/i);
      if (foreignKey) {
        const tail = foreignKey[4];
        table.foreignKeys.push({ from: foreignKey[1], table: foreignKey[2], to: foreignKey[3],
          onUpdate: tail.match(/ON UPDATE\s+(NO ACTION|RESTRICT|SET NULL|SET DEFAULT|CASCADE)/i)?.[1]?.toUpperCase() ?? 'NO ACTION',
          onDelete: tail.match(/ON DELETE\s+(NO ACTION|RESTRICT|SET NULL|SET DEFAULT|CASCADE)/i)?.[1]?.toUpperCase() ?? 'NO ACTION' });
        continue;
      }
      const column = part.match(/^`([^`]+)`\s+([a-z]+)([\s\S]*)$/i);
      if (!column) continue;
      const tail = column[3];
      table.columns.push({ name: column[1], type: column[2].toUpperCase(),
        notnull: /\bNOT NULL\b/i.test(tail) ? 1 : 0,
        defaultValue: tail.match(/\bDEFAULT\s+('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s]+)/i)?.[1] ?? null,
        pk: /\bPRIMARY KEY\b/i.test(tail) ? 1 : 0 });
    }
    tables.set(tableName, table);
  }
  for (const match of source.matchAll(/ALTER TABLE\s+`([^`]+)`\s+ADD\s+`([^`]+)`\s+([a-z]+)([^;]*);/gi)) {
    const table = tables.get(match[1]);
    if (!table) throw new Error('alter target missing');
    const tail = match[4];
    table.columns.push({ name: match[2], type: match[3].toUpperCase(),
      notnull: /\bNOT NULL\b/i.test(tail) ? 1 : 0,
      defaultValue: tail.match(/\bDEFAULT\s+('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s]+)/i)?.[1] ?? null,
      pk: /\bPRIMARY KEY\b/i.test(tail) ? 1 : 0 });
  }
  for (const match of source.matchAll(/CREATE\s+(UNIQUE\s+)?INDEX(?:\s+IF NOT EXISTS)?\s+`([^`]+)`\s+ON\s+`([^`]+)`\s*\(([^)]*)\)/gi)) {
    indexes.set(match[2], { table: match[3], unique: match[1] ? 1 : 0,
      columns: [...match[4].matchAll(/`([^`]+)`/g)].map((column) => column[1]) });
  }
  tables.set('d1_migrations', { columns: [
    { name: 'id', type: 'INTEGER', notnull: 0, defaultValue: null, pk: 1 },
    { name: 'name', type: 'TEXT', notnull: 0, defaultValue: null, pk: 0 },
    { name: 'applied_at', type: 'TIMESTAMP', notnull: 1, defaultValue: 'CURRENT_TIMESTAMP', pk: 0 },
  ], foreignKeys: [], checks: [] });
  const autoIndexes = new Map();
  for (const [tableName, table] of tables) {
    const primaryKey = table.columns.filter((column) => column.pk > 0);
    if (primaryKey.length > 0 && !(primaryKey.length === 1 && primaryKey[0].type === 'INTEGER')) {
      autoIndexes.set(`sqlite_autoindex_${tableName}_1`, tableName);
    }
  }
  return {
    tables,
    indexes,
    autoIndexes,
    migrations: plan.migrations.map((migration) => migration.file),
    businessTables: [...BUSINESS_TABLES],
  };
}

function validPostRow(row) {
  return exactKeys(row, ['kind', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) && typeof row.kind === 'string';
}

function allNull(row, keys) {
  return keys.every((key) => row[key] === null);
}

function validPostRowShape(row) {
  if (row.kind === 'schema') return ['table', 'index'].includes(row.a) &&
    typeof row.b === 'string' && typeof row.c === 'string' &&
    (typeof row.d === 'string' || row.d === null) && allNull(row, ['e', 'f', 'g', 'h']);
  if (row.kind === 'migration') return Number.isInteger(row.a) && typeof row.b === 'string' &&
    typeof row.c === 'string' && allNull(row, ['d', 'e', 'f', 'g', 'h']);
  if (row.kind === 'column') return typeof row.a === 'string' && Number.isInteger(row.b) &&
    typeof row.c === 'string' && typeof row.d === 'string' && [0, 1].includes(row.e) &&
    (row.f === null || typeof row.f === 'string') && Number.isInteger(row.g) && row.g >= 0 && row.h === null;
  if (row.kind === 'fk') return typeof row.a === 'string' && Number.isInteger(row.b) &&
    Number.isInteger(row.c) && ['d', 'e', 'f', 'g', 'h'].every((key) => typeof row[key] === 'string');
  if (row.kind === 'index') return typeof row.a === 'string' && typeof row.b === 'string' &&
    [0, 1].includes(row.c) && typeof row.d === 'string' && [0, 1].includes(row.e) &&
    allNull(row, ['f', 'g', 'h']);
  if (row.kind === 'index_column') return typeof row.a === 'string' && Number.isInteger(row.b) &&
    Number.isInteger(row.c) && typeof row.d === 'string' && allNull(row, ['e', 'f', 'g', 'h']);
  if (row.kind === 'integrity') return typeof row.a === 'string' && allNull(row, ['b', 'c', 'd', 'e', 'f', 'g', 'h']);
  if (row.kind === 'fk_violation') return typeof row.a === 'string' &&
    (row.b === null || Number.isInteger(row.b)) && typeof row.c === 'string' && Number.isInteger(row.d) &&
    allNull(row, ['e', 'f', 'g', 'h']);
  if (row.kind === 'row_count') return typeof row.a === 'string' && Number.isInteger(row.b) &&
    row.b >= 0 && allNull(row, ['c', 'd', 'e', 'f', 'g', 'h']);
  return false;
}

export function validatePostVerifyRows(rows, contract) {
  if (!Array.isArray(rows) || !rows.every(validPostRow)) return false;
  const allowedKinds = new Set(['schema', 'migration', 'column', 'fk', 'index', 'index_column', 'integrity', 'fk_violation', 'row_count']);
  if (rows.some((row) => !allowedKinds.has(row.kind) || !validPostRowShape(row))) return false;
  const migrations = rows.filter((row) => row.kind === 'migration');
  if (migrations.length !== contract.migrations.length || migrations.some((row, index) =>
    !Number.isInteger(row.a) || (index > 0 && row.a <= migrations[index - 1].a) ||
    row.b !== contract.migrations[index] || typeof row.c !== 'string')) return false;
  if (rows.some((row) => row.kind === 'fk_violation')) return false;
  const integrity = rows.filter((row) => row.kind === 'integrity');
  if (integrity.length !== 1 || integrity[0].a !== 'ok') return false;
  const counts = rows.filter((row) => row.kind === 'row_count');
  const compareText = (left, right) => String(left).localeCompare(String(right));
  const countNames = counts.map((row) => row.a).sort(compareText);
  if (JSON.stringify(countNames) !== JSON.stringify(['__sentinel__', ...contract.businessTables].sort(compareText)) ||
      counts.some((row) => !Number.isInteger(row.b) || row.b !== 0)) return false;
  const schemaRows = rows.filter((row) => row.kind === 'schema');
  const autoIndexRows = schemaRows.filter((row) => row.d === null && !CONFIRMED_PLATFORM_OBJECTS.has(row.b));
  if (autoIndexRows.length !== contract.autoIndexes.size || autoIndexRows.some((row) =>
    row.a !== 'index' || contract.autoIndexes.get(row.b) !== row.c)) return false;
  if (schemaRows.some((row) => row.d === null && !CONFIRMED_PLATFORM_OBJECTS.has(row.b) &&
      !contract.autoIndexes.has(row.b))) return false;
  const schema = schemaRows.filter((row) => row.d !== null && !CONFIRMED_PLATFORM_OBJECTS.has(row.b));
  const tableNames = schema.filter((row) => row.a === 'table').map((row) => row.b).sort(compareText);
  if (JSON.stringify(tableNames) !== JSON.stringify([...contract.tables.keys()].sort(compareText))) return false;
  if (schema.some((row) => !['table', 'index'].includes(row.a))) return false;
  const explicitIndexNames = schema.filter((row) => row.a === 'index').map((row) => row.b).sort(compareText);
  if (JSON.stringify(explicitIndexNames) !== JSON.stringify([...contract.indexes.keys()].sort(compareText))) return false;
  if (rows.some((row) => ['column', 'fk', 'index'].includes(row.kind) &&
      !contract.tables.has(row.a) && !CONFIRMED_PLATFORM_OBJECTS.has(row.a))) return false;
  if (rows.some((row) => row.kind === 'index_column' && !contract.indexes.has(row.a))) return false;
  for (const [tableName, expected] of contract.tables) {
    const actualColumns = rows.filter((row) => row.kind === 'column' && row.a === tableName).sort((left, right) => left.b - right.b);
    if (actualColumns.length !== expected.columns.length) return false;
    for (let index = 0; index < expected.columns.length; index += 1) {
      const actual = actualColumns[index];
      const column = expected.columns[index];
      if (actual.b !== index || actual.c !== column.name || String(actual.d).toUpperCase() !== column.type ||
          actual.e !== column.notnull || normalizeSql(actual.f) !== normalizeSql(column.defaultValue) || actual.g !== column.pk) return false;
    }
    const actualFks = rows.filter((row) => row.kind === 'fk' && row.a === tableName)
      .map((row) => `${row.d}|${row.e}|${row.f}|${row.g}|${row.h}`).sort(compareText);
    const expectedFks = expected.foreignKeys.map((fk) =>
      `${fk.from}|${fk.table}|${fk.to}|${fk.onUpdate}|${fk.onDelete}`).sort(compareText);
    if (JSON.stringify(actualFks) !== JSON.stringify(expectedFks)) return false;
    const sql = schema.find((row) => row.a === 'table' && row.b === tableName)?.d;
    let actualChecks;
    try { actualChecks = extractCheckExpressions(sql); }
    catch { return false; }
    if (JSON.stringify(actualChecks) !== JSON.stringify(expected.checks)) return false;
  }
  for (const [name, expected] of contract.indexes) {
    const index = rows.find((row) => row.kind === 'index' && row.b === name);
    if (!index || index.a !== expected.table || index.c !== expected.unique || index.d !== 'c' || index.e !== 0) return false;
    const columns = rows.filter((row) => row.kind === 'index_column' && row.a === name)
      .sort((left, right) => left.b - right.b);
    if (columns.some((row, sequence) => row.b !== sequence) ||
        JSON.stringify(columns.map((row) => row.d)) !== JSON.stringify(expected.columns)) return false;
  }
  return true;
}

export async function executeApplyWorkflow({ plan, stateStore, preflight, apply, verify, now = () => new Date() }) {
  const preflightResult = await preflight();
  const attestation = Object.freeze({
    schemaVersion: 1,
    manifestDigest: sha256(fs.readFileSync(MANIFEST_PATH)),
    migrationPlanDigest: digestPlan(plan),
    verifiedAt: now().toISOString(),
    empty: validatePreflightRows(preflightResult),
  });
  if (!attestation.empty) throw new LocalD1ProcessError(ERROR_CODES.PREFLIGHT_NOT_EMPTY);
  stateStore.write('APPLYING');
  try { await apply(attestation); }
  catch (error) {
    try { stateStore.write('OUTCOME_UNKNOWN'); }
    catch { stateStore.block(); throw new LocalD1ProcessError(ERROR_CODES.APPLY_OUTCOME_UNKNOWN); }
    throw error instanceof LocalD1ProcessError ? error : new LocalD1ProcessError(ERROR_CODES.APPLY_OUTCOME_UNKNOWN);
  }
  try { await verify(attestation); }
  catch {
    try { stateStore.write('OUTCOME_UNKNOWN'); }
    catch { stateStore.block(); }
    throw new LocalD1ProcessError(ERROR_CODES.POST_VERIFY_FAILED);
  }
  stateStore.write('VERIFIED');
}

export async function verifyAppliedState(plan, configPath = runtimeConfigPath(plan)) {
  if (!fs.existsSync(configPath)) fail('local Wrangler runtime config is missing');
  const args = wranglerArgs(plan, configPath, ['execute']);
  args.push('--command', POST_VERIFY_QUERY.sql, '--json');
  const contract = buildExpectedSchemaContract(plan);
  const execution = await executeWrangler(plan, args, {
    mode: 'verify',
    timeoutMs: 15_000,
    parseResult: parseSingleStatementRows,
    validateResult: (rows) => validatePostVerifyRows(rows, contract),
    configPath,
    query: POST_VERIFY_QUERY,
  });
  return execution.result;
}

function safePlanOutput(plan) {
  return {
    canonicalRoot: plan.persistenceRoot,
    binding: plan.binding,
    migrationCount: plan.migrations.length,
    migrationNumbers: plan.migrations.map((migration) => migration.number),
    checksumVerification: 'PASS',
    databaseWrites: 0,
    productionAccesses: 0,
  };
}

export async function run(argv = process.argv.slice(2)) {
  const mode = parseMode(argv);
  const plan = loadAndValidatePlan();
  if (mode === 'dry-run') {
    console.log(JSON.stringify(safePlanOutput(plan), null, 2));
    return;
  }
  if (mode === 'preflight') {
    const configPath = writeRuntimeConfig(plan);
    await runPreflight(plan, configPath);
    console.log('Local D1 preflight PASS');
    return;
  }
  if (mode === 'verify') {
    const configPath = writeRuntimeConfig(plan);
    await verifyAppliedState(plan, configPath);
    console.log('Local D1 verification PASS');
    return;
  }

  const store = createApplyStateStore({
    repoRoot: plan.repoRoot,
    controlRoot: controlRootPath(plan),
    manifestDigest: sha256(fs.readFileSync(MANIFEST_PATH)),
    planDigest: digestPlan(plan),
  });
  try {
    const configPath = writeRuntimeConfig(plan);
    await executeApplyWorkflow({
      plan,
      stateStore: store,
      preflight: () => runPreflight(plan, configPath),
      apply: async () => {
        const args = wranglerArgs(plan, configPath, ['migrations', 'apply']);
        await executeWrangler(plan, args, { mode: 'apply', configPath });
      },
      verify: () => verifyAppliedState(plan, configPath),
    });
    console.log('Local D1 migration apply and verification PASS');
  } finally {
    store.release();
  }
}

export function formatLocalFailure(argv, error) {
  const code = error instanceof LocalD1ProcessError && Object.values(ERROR_CODES).includes(error.code)
    ? error.code : ERROR_CODES.MIGRATION_MANIFEST_INVALID;
  let mode;
  try { mode = parseMode(argv); } catch { return { code }; }
  const diagnostic = getLifecycleDiagnostic(error);
  // Exactly one sanitized JSON object on stdout, only for local preflight failure.
  // The existing stable public code remains the sole stderr line.
  if (mode === 'preflight' && diagnostic) {
    return { code, diagnostic: serializeLifecycleDiagnostic(diagnostic) };
  }
  return { code };
}

const isMain = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
  : false;
if (isMain) {
  try {
    await run();
  } catch (error) {
    const failure = formatLocalFailure(process.argv.slice(2), error);
    if (failure.diagnostic !== undefined) console.log(failure.diagnostic);
    console.error(failure.code);
    process.exitCode = 1;
  }
}
