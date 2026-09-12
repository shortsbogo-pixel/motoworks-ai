import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

function fail(message) {
  throw new Error(`Local D1 safety check failed: ${message}`);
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

  const known = new Set(['--dry-run', '--apply', '--verify', '--confirm-local-only']);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length > 0) fail('unknown arguments are forbidden');

  const requested = ['--dry-run', '--apply', '--verify'].filter((arg) => argv.includes(arg));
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

function assertCanonicalStateExists(plan) {
  if (!fs.existsSync(plan.persistenceRoot)) {
    fail('canonical local state does not exist');
  }
  const hasSqlite = fs
    .readdirSync(plan.persistenceRoot, { recursive: true })
    .some((entry) => String(entry).endsWith('.sqlite'));
  if (!hasSqlite) fail('canonical local state contains no D1 database');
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

function executeWrangler(plan, args, options = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: plan.repoRoot,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      WRANGLER_WRITE_LOGS: 'false',
      WRANGLER_LOG_PATH: path.join(plan.repoRoot, '.wrangler/local-dev/logs'),
    },
  });
  assertCommandSucceeded(result, options.operation ?? 'Wrangler command');
  return result;
}

function extractQueryRows(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    fail('cannot parse local D1 verification response');
  }
  const rows = parsed?.[0]?.results ?? parsed?.[0]?.result?.[0]?.results;
  if (!Array.isArray(rows)) fail('local D1 verification response has no rows');
  return rows;
}

export function verifyAppliedState(plan, configPath = runtimeConfigPath(plan)) {
  if (!fs.existsSync(configPath)) fail('local Wrangler runtime config is missing');
  const query = [
    "SELECT 'migration' AS kind, name AS value FROM d1_migrations",
    "UNION ALL SELECT 'table', name FROM sqlite_master WHERE type='table' AND name IN ('security_rate_limits','voice_work_order_drafts')",
    "UNION ALL SELECT 'column', name FROM pragma_table_info('service_orders') WHERE name IN ('idempotency_fingerprint','source_voice_draft_id','source_voice_draft_version')",
    "UNION ALL SELECT 'index', name FROM sqlite_master WHERE type='index' AND name IN ('idx_service_orders_idem','idx_service_orders_voice_draft','idx_voice_drafts_owner_status','idx_voice_drafts_vehicle')",
    'ORDER BY kind, value',
  ].join(' ');
  const args = wranglerArgs(plan, configPath, ['execute']);
  args.push('--command', query, '--json');
  const result = executeWrangler(plan, args, {
    encoding: 'utf8',
    operation: 'post-migration verification',
  });
  const rows = extractQueryRows(result.stdout);
  const values = (kind) => rows.filter((row) => row.kind === kind).map((row) => row.value).sort();
  const expectedMigrations = plan.migrations.map((migration) => migration.file).sort();
  const expectedTables = ['security_rate_limits', 'voice_work_order_drafts'].sort();
  const expectedColumns = [
    'idempotency_fingerprint',
    'source_voice_draft_id',
    'source_voice_draft_version',
  ].sort();
  const expectedIndexes = [
    'idx_service_orders_idem',
    'idx_service_orders_voice_draft',
    'idx_voice_drafts_owner_status',
    'idx_voice_drafts_vehicle',
  ].sort();
  for (const [kind, expected] of [
    ['migration', expectedMigrations],
    ['table', expectedTables],
    ['column', expectedColumns],
    ['index', expectedIndexes],
  ]) {
    if (JSON.stringify(values(kind)) !== JSON.stringify(expected)) {
      fail(`post-migration ${kind} verification failed`);
    }
  }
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

export function run(argv = process.argv.slice(2)) {
  const mode = parseMode(argv);
  const plan = loadAndValidatePlan();
  if (mode === 'dry-run') {
    console.log(JSON.stringify(safePlanOutput(plan), null, 2));
    return;
  }
  if (mode === 'verify') {
    assertCanonicalStateExists(plan);
    const configPath = writeRuntimeConfig(plan);
    verifyAppliedState(plan, configPath);
    console.log('Local D1 verification PASS');
    return;
  }

  const configPath = writeRuntimeConfig(plan);
  const args = wranglerArgs(plan, configPath, ['migrations', 'apply']);
  executeWrangler(plan, args, { operation: 'migration apply' });
  verifyAppliedState(plan, configPath);
  console.log('Local D1 migration apply and verification PASS');
}

const isMain = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
  : false;
if (isMain) {
  try {
    run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Local D1 operation failed');
    process.exitCode = 1;
  }
}
