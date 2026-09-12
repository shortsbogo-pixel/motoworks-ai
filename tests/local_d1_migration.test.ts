import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import {
  MANIFEST_PATH,
  REPOSITORY_ROOT,
  assertCommandSucceeded,
  loadAndValidatePlan,
  parseMode,
} from '../migrate-local-d1.mjs';

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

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
    expect(() => parseMode(['--apply'])).toThrow('apply requires --confirm-local-only');
    expect(parseMode(['--apply', '--confirm-local-only'])).toBe('apply');
  });

  it('rejects remote, preview, environment and target overrides', () => {
    for (const flag of ['--remote', '--preview', '--env', '-e', '--config', '-c', '--persist-to']) {
      expect(() => parseMode([flag])).toThrow('target override flags are forbidden');
    }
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
});
