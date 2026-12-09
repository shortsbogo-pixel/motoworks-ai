import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import {
  ERROR_CODES,
  DIAGNOSTIC_STAGES,
  DIAGNOSTIC_REASONS,
  createLifecycleDiagnostic,
  getLifecycleDiagnostic,
  serializeLifecycleDiagnostic,
  LIFECYCLE,
  assertLocalWranglerArgs,
  cleanupOwnedInvocation,
  createDirectChildLifecycle,
  createIdentityRegistry,
  chooseCleanup,
  createRestrictedEnvironment,
  createSnapshotHelperTransport,
  decodeSnapshotMarkerTransport,
  evaluateSnapshotCleanupContract,
  renderSnapshotCleanupPowerShellSource,
  runBoundedPowerShellJson,
  snapshotCleanupContractOperationIds,
  superviseProcess,
  validateSnapshotCleanupPowerShellSource,
  waitForDirectChildClose,
} from '../scripts/local-d1-process-supervisor.mjs';

const token = `motoworks-h11-${process.pid}`;
const SNAPSHOT_MARKERS: [string, string] = ['repository-marker', 'canonical-marker'];
const childDirectory = fs.mkdtempSync(path.join(os.tmpdir(), `${token}-`));
// All helper lifecycle cases inject synthetic spawn adapters. Provide a
// non-executable file fixture for the path-existence guard; never invoke a
// real PowerShell executable or change the production supervisor's guard.
const fixtureSystemRoot = path.join(childDirectory, 'fixture-system-root');
const fixturePowerShell = path.join(fixtureSystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
fs.mkdirSync(path.dirname(fixturePowerShell), { recursive: true });
fs.writeFileSync(fixturePowerShell, 'test path existence fixture; not executable', { mode: 0o600 });
function syntheticHelperEnvironment() {
  return createRestrictedEnvironment({ ...process.env, SystemRoot: fixtureSystemRoot });
}
const children = new Set<ChildProcess>();
let sequence = 0;
let activeChild: ChildProcess | undefined;

function childFile(source: string) {
  const file = path.join(childDirectory, `child-${sequence += 1}.mjs`);
  fs.writeFileSync(file, source, 'utf8');
  return file;
}

function isRunning(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

async function waitForClose(child: ChildProcess) {
  if (!isRunning(child)) return;
  await Promise.race([
    new Promise((resolve) => child.once('close', resolve)),
    new Promise((resolve) => setTimeout(resolve, 1_000)),
  ]);
}

async function cleanTestChildren() {
  for (const child of children) {
    if (isRunning(child)) child.kill('SIGKILL');
    await waitForClose(child);
    if (isRunning(child)) throw new Error('TEST_CHILD_CLEANUP_INCOMPLETE');
  }
  children.clear();
  activeChild = undefined;
}

afterEach(cleanTestChildren);
afterAll(async () => {
  await cleanTestChildren();
  fs.rmSync(childDirectory, { recursive: true, force: true });
});

function row(pid: number, parentPid: number, startedAt = `start-${pid}`,
  extra: Partial<{ processName: string; repositoryMatch: boolean; canonicalMatch: boolean }> = {}) {
  return { pid, parentPid, startedAt, processName: 'node.exe', repositoryMatch: false,
    canonicalMatch: false, ...extra };
}

function selfRow() {
  return row(process.pid, process.ppid, 'supervisor');
}

function observer(options: { before?: () => Promise<unknown[]>; after?: () => Promise<unknown[]> } = {}) {
  let calls = 0;
  return {
    async snapshot() {
      calls += 1;
      if (calls === 1) {
        if (options.before) return options.before();
        return [selfRow()];
      }
      if (calls === 2) {
        if (options.after) return options.after();
        return [selfRow(), row(activeChild!.pid!, process.pid, 'root')];
      }
      return isRunning(activeChild!) ? [selfRow(), row(activeChild!.pid!, process.pid, 'root')] : [selfRow()];
    },
  };
}

function spawnTracked(executable: string, args: readonly string[], options: Parameters<typeof spawn>[2]) {
  const child = spawn(executable, args, options);
  children.add(child);
  activeChild = child;
  return child;
}

function runChild(source: string, overrides: Record<string, unknown> = {}) {
  return superviseProcess({
    executable: process.execPath,
    args: [childFile(source)],
    cwd: path.resolve('.'),
    mode: 'query',
    timeoutMs: 1_500,
    parseResult: (stdout: string) => JSON.parse(stdout.split(/\r?\n/).find(Boolean) ?? ''),
    spawnImplementation: spawnTracked as typeof spawn,
    observer: observer(),
    ...overrides,
  });
}

function fakeHelper({ closeDelay = 25, close = true } = {}) {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: string[] = [];
  Object.assign(child, {
    pid: 92_000 + sequence,
    stdout,
    stderr,
    stdin: null,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill(signal = 'SIGTERM') {
      signals.push(signal);
      (child as unknown as { killed: boolean }).killed = true;
      if (signals.length === 1) {
        setTimeout(() => {
          (child as unknown as { exitCode: number | null }).exitCode = 1;
          child.emit('exit', 1, signal);
        }, 2);
        if (close) setTimeout(() => {
          stdout.end();
          stderr.end();
          child.emit('close', 1, signal);
        }, closeDelay);
      }
      return true;
    },
  });
  return { child, stdout, stderr, signals };
}

describe('local D1 async process supervisor security', () => {
  it('handles a PID-less asynchronous spawn failure without an unhandled rejection', async () => {
    const fake = new EventEmitter() as ChildProcess;
    Object.assign(fake, { pid: undefined, stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill() {
        (fake as unknown as { exitCode: number | null }).exitCode = 1;
        fake.emit('close', 1, null); return true;
      } });
    activeChild = fake;
    let calls = 0;
    const delayedObserver = { async snapshot() {
      calls += 1;
      if (calls === 2) await new Promise((resolve) => setTimeout(resolve, 40));
      return [selfRow()];
    } };
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      setTimeout(() => fake.emit('error', new Error('private spawn detail')), 10);
      await expect(runChild('', { spawnImplementation: () => fake,
        observer: delayedObserver })).rejects.toMatchObject({ code: ERROR_CODES.CHILD_SPAWN_FAILED,
        message: 'Local D1 process failed' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally { process.off('unhandledRejection', listener); }
  });

  it.each(['stdout', 'stderr'] as const)('settles one %s error during a delayed snapshot and cleans once', async (streamName) => {
    const fake = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let kills = 0;
    Object.assign(fake, { pid: 91_001, stdout, stderr, exitCode: null, signalCode: null, kill() {
      kills += 1; (fake as unknown as { exitCode: number | null }).exitCode = 1;
      fake.emit('close', 1, null); return true;
    } });
    activeChild = fake;
    let calls = 0;
    const delayedObserver = { async snapshot() {
      calls += 1;
      if (calls === 1) return [selfRow()];
      if (calls === 2) { await new Promise((resolve) => setTimeout(resolve, 40));
        return [selfRow(), row(91_001, process.pid, 'root')]; }
      return isRunning(fake) ? [selfRow(), row(91_001, process.pid, 'root')] : [selfRow()];
    } };
    setTimeout(() => (streamName === 'stdout' ? stdout : stderr).emit('error', new Error('private stream detail')), 10);
    await expect(runChild('', { spawnImplementation: () => fake,
      observer: delayedObserver })).rejects.toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
      message: 'Local D1 process failed' });
    expect(kills).toBe(1);
  });

  it('settles one spawn error during a delayed snapshot without leaking its detail', async () => {
    const fake = new EventEmitter() as ChildProcess;
    let kills = 0;
    Object.assign(fake, { pid: 91_002, stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill() { kills += 1;
        (fake as unknown as { exitCode: number | null }).exitCode = 1;
        fake.emit('close', 1, null); return true; } });
    activeChild = fake;
    let calls = 0;
    const delayedObserver = { async snapshot() {
      calls += 1;
      if (calls === 1) return [selfRow()];
      if (calls === 2) { await new Promise((resolve) => setTimeout(resolve, 40));
        return [selfRow(), row(91_002, process.pid, 'root')]; }
      return isRunning(fake) ? [selfRow(), row(91_002, process.pid, 'root')] : [selfRow()];
    } };
    setTimeout(() => fake.emit('error', new Error('private spawn detail')), 10);
    await expect(runChild('', { spawnImplementation: () => fake,
      observer: delayedObserver })).rejects.toMatchObject({ code: ERROR_CODES.CHILD_SPAWN_FAILED,
      message: 'Local D1 process failed' });
    expect(kills).toBe(1);
  });

  it('uses direct spawn, closed stdin and the complete success lifecycle', async () => {
    let spawnOptions: Parameters<typeof spawn>[2];
    const result = await runChild(
      "process.stdin.resume();process.stdin.once('end',()=>console.log(JSON.stringify({eof:true})))",
      { spawnImplementation(executable: string, args: readonly string[], options: Parameters<typeof spawn>[2]) {
        spawnOptions = options;
        return spawnTracked(executable, args, options);
      } },
    );
    expect(result.result).toEqual({ eof: true });
    expect(spawnOptions!).toMatchObject({ shell: false, windowsHide: true, detached: false,
      stdio: ['ignore', 'pipe', 'pipe'] });
    expect(result.lifecycle).toEqual(Object.values(LIFECYCLE));
  });

  it('drains stdout and stderr beyond the capture limit without deadlock', async () => {
    const result = await runChild(
      "console.log(JSON.stringify({ok:true}));process.stdout.write('x'.repeat(600000));process.stderr.write('y'.repeat(600000))",
      { captureLimitBytes: 128, parseResult: (stdout: string) => JSON.parse(stdout.split(/\r?\n/)[0]) },
    );
    expect(result.result).toEqual({ ok: true });
    expect(result.output.stdout).toMatchObject({ truncated: true });
    expect(result.output.stderr).toMatchObject({ truncated: true });
  });

  it('times out a hanging query and terminates only its direct child handle', async () => {
    const startedAt = Date.now();
    await expect(runChild('setInterval(()=>{},1000)', { timeoutMs: 900 })).rejects.toMatchObject({
      code: ERROR_CODES.QUERY_TIMEOUT,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_150);
    expect(isRunning(activeChild!)).toBe(false);
  });

  it('rejects exit zero while a recorded descendant remains', async () => {
    const fakeObserver = observer();
    let calls = 0;
    fakeObserver.snapshot = async () => {
      calls += 1;
      if (calls === 1) return [selfRow()];
      if (calls === 2) return [selfRow(), row(activeChild!.pid!, process.pid, 'root'), row(91_010, activeChild!.pid!, 'child')];
      return [selfRow(), row(91_010, activeChild!.pid!, 'child')];
    };
    await expect(runChild("console.log('{}')", { observer: fakeObserver })).rejects.toMatchObject({
      code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
    });
  });

  it('keeps a recorded grandchild identity after its parent disappears', () => {
    const registry = createIdentityRegistry({ rootPid: 10,
      snapshot: [row(10, 1), row(11, 10), row(12, 11)] });
    expect(registry.remaining([row(12, 11)])).toEqual([
      expect.objectContaining({ pid: 12, parentPid: 11, parentStartedAt: 'start-11' }),
    ]);
  });

  it('marks a new child of a vanished recorded parent as uncertain', () => {
    const registry = createIdentityRegistry({ rootPid: 10, snapshot: [row(10, 1), row(11, 10)] });
    expect(registry.observe([row(12, 11)])).toEqual({ uncertain: true });
  });

  it('fails closed when an unobserved intermediate parent vanishes and a workerd descendant remains', async () => {
    let calls = 0;
    const fakeObserver = { async snapshot() {
      calls += 1;
      if (calls === 1) return [selfRow()];
      if (calls === 2) return [selfRow(), row(activeChild!.pid!, process.pid, 'root')];
      return [selfRow(), row(91_012, 91_011, 'late-child', { processName: 'workerd.exe' })];
    } };
    await expect(runChild("console.log('{}')", { observer: fakeObserver })).rejects.toMatchObject({
      code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
    });
    expect(isRunning(activeChild!)).toBe(false);
  });

  it('does not report success when an unrelated concurrent Node process appears after baseline', async () => {
    let calls = 0;
    const fakeObserver = { async snapshot() {
      calls += 1;
      if (calls === 1) return [selfRow()];
      if (calls === 2) return [selfRow(), row(activeChild!.pid!, process.pid, 'root')];
      return [selfRow(), row(91_014, 1, 'concurrent', { processName: 'node.exe' })];
    } };
    await expect(runChild("console.log('{}')", { observer: fakeObserver })).rejects.toMatchObject({
      code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
    });
  });

  it('never terminates a snapshot PID when root identity changes', async () => {
    let handleKills = 0;
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { pid: 91_020, stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill() { handleKills += 1;
        (child as unknown as { exitCode: number | null }).exitCode = 0;
        child.emit('close', 0, null); return true; } });
    const registry = createIdentityRegistry({ rootPid: 91_020, snapshot: [row(91_020, 1, 'old')] });
    const fakeObserver = { snapshot: async () => [row(91_020, 1, 'reused')] };
    await expect(cleanupOwnedInvocation({ child, registry, observer: fakeObserver,
      deadlineAt: Date.now() + 500, baseline: [selfRow(), row(91_020, 1, 'old')] }))
      .rejects.toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
    expect(handleKills).toBe(0);
  });

  it('does not signal a direct handle when the recorded root vanished before cleanup', async () => {
    let handleKills = 0;
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { pid: 91_021, stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill() { handleKills += 1; return true; } });
    const registry = createIdentityRegistry({ rootPid: 91_021, snapshot: [row(91_021, 1, 'old')] });
    await expect(cleanupOwnedInvocation({ child, registry, observer: { snapshot: async () => [] },
      deadlineAt: Date.now() + 500, baseline: [selfRow(), row(91_021, 1, 'old')] }))
      .rejects.toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
    expect(handleKills).toBe(0);
  });

  it('contains no API that sends signals to snapshot PIDs', () => {
    const source = fs.readFileSync(path.resolve('scripts/local-d1-process-supervisor.mjs'), 'utf8');
    expect(source).not.toContain('process.kill(');
    expect(source).not.toMatch(/taskkill|\/IM|\/T/);
  });

  it('bounds ancestor snapshot failure before spawning the target child', async () => {
    let spawned = 0;
    await expect(runChild('{}', { timeoutMs: 40, observer: { snapshot: () => new Promise(() => {}) },
      spawnImplementation() { spawned += 1; throw new Error('not expected'); } })).rejects.toMatchObject({
      code: ERROR_CODES.QUERY_TIMEOUT,
    });
    expect(spawned).toBe(0);
  });

  it('does not invoke a snapshot helper after its absolute deadline has elapsed', async () => {
    let snapshots = 0;
    await expect(runChild('{}', { timeoutMs: 1, observer: { snapshot() {
      snapshots += 1; return new Promise(() => {});
    } } })).rejects.toMatchObject({ code: ERROR_CODES.QUERY_TIMEOUT });
    expect(snapshots).toBeLessThanOrEqual(1);
  });

  it('cleans the direct child when the first post-spawn snapshot fails', async () => {
    const fakeObserver = observer({ after: async () => { throw new Error('snapshot failed'); } });
    await expect(runChild('setInterval(()=>{},1000)', { observer: fakeObserver })).rejects.toMatchObject({
      code: ERROR_CODES.QUERY_RESULT_INVALID,
    });
    expect(isRunning(activeChild!)).toBe(false);
  });

  it('bounds a hanging post-spawn snapshot and cleans the direct child', async () => {
    const fakeObserver = observer({ after: () => new Promise(() => {}) });
    const startedAt = Date.now();
    await expect(runChild('setInterval(()=>{},1000)', { timeoutMs: 600,
      observer: fakeObserver })).rejects.toMatchObject({ code: ERROR_CODES.QUERY_TIMEOUT });
    expect(Date.now() - startedAt).toBeLessThan(1_250);
    expect(isRunning(activeChild!)).toBe(false);
  });

  it('fails within the single deadline when the cleanup snapshot hangs', async () => {
    const fake = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(fake, { pid: 91_022, stdout, stderr: new PassThrough(), exitCode: null,
      signalCode: null, kill() { return true; } });
    activeChild = fake;
    let calls = 0;
    const fakeObserver = { async snapshot() {
      calls += 1;
      if (calls === 1) return [selfRow()];
      if (calls === 2) return [selfRow(), row(91_022, process.pid, 'root')];
      return new Promise<never>(() => {});
    } };
    setTimeout(() => stdout.emit('error', new Error('private detail')), 10);
    const startedAt = Date.now();
    await expect(runChild('', { timeoutMs: 300, spawnImplementation: () => fake,
      observer: fakeObserver })).rejects.toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
    expect(Date.now() - startedAt).toBeLessThan(650);
    expect(fake.listenerCount('close')).toBe(0);
    expect(fake.listenerCount('exit')).toBe(0);
    expect(fake.listenerCount('error')).toBe(0);
    expect(stdout.listenerCount('data')).toBe(0);
    expect(stdout.listenerCount('error')).toBe(0);
    expect(fake.stderr!.listenerCount('data')).toBe(0);
    expect(fake.stderr!.listenerCount('error')).toBe(0);
  });

  it('cleans the direct child on a stream error without exposing raw details', async () => {
    const fake = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(fake, { pid: 91_030, stdout, stderr: new PassThrough(), exitCode: null,
      signalCode: null, kill() { (fake as unknown as { exitCode: number | null }).exitCode = 0;
        fake.emit('close', 0, null); return true; } });
    setTimeout(() => stdout.emit('error', new Error('fake-sensitive-value')), 10);
    await expect(runChild('', { spawnImplementation() { activeChild = fake; return fake; },
      observer: observer() })).rejects.toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
      message: 'Local D1 process failed' });
  });

  it('does not create an unhandled rejection for an asynchronous spawn error', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const fake = new EventEmitter() as ChildProcess;
      Object.assign(fake, { pid: 91_040, stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, kill() {
          (fake as unknown as { exitCode: number | null }).exitCode = 0;
          fake.emit('close', 0, null); return true; } });
      setTimeout(() => fake.emit('error', new Error('spawn failed')), 10);
      await expect(runChild('', { spawnImplementation() { activeChild = fake; return fake; },
        observer: observer() })).rejects.toMatchObject({ code: ERROR_CODES.CHILD_SPAWN_FAILED });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally { process.off('unhandledRejection', listener); }
  });

  it('preserves the original validation error after the root closed cleanly', async () => {
    await expect(runChild('console.log("not-json")')).rejects.toMatchObject({
      code: ERROR_CODES.QUERY_RESULT_INVALID,
    });
    expect(isRunning(activeChild!)).toBe(false);
  });

  it('does not terminate an unrelated test-owned child', async () => {
    const unrelated = spawnTracked(process.execPath, [childFile('setInterval(()=>{},1000)')], { stdio: 'ignore' });
    const target = await runChild("console.log('{}')");
    expect(target.result).toEqual({});
    expect(isRunning(unrelated)).toBe(true);
  });

  it('does not allow timeout or retry for apply', async () => {
    let spawnCount = 0;
    const result = await runChild("setTimeout(()=>console.log('{}'),60)", { mode: 'apply', timeoutMs: undefined,
      spawnImplementation(executable: string, args: readonly string[], options: Parameters<typeof spawn>[2]) {
        spawnCount += 1; return spawnTracked(executable, args, options);
      } });
    expect(result.result).toEqual({});
    expect(spawnCount).toBe(1);
    await expect(runChild('', { mode: 'apply', timeoutMs: 1 })).rejects.toMatchObject({
      code: ERROR_CODES.LOCAL_TARGET_REJECTED,
    });
  });

  it('does not auto-kill an apply with an uncertain stream result', async () => {
    let kills = 0;
    const fake = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(fake, { pid: 91_050, stdout, stderr: new PassThrough(), exitCode: null,
      signalCode: null, kill() { kills += 1; return true; } });
    setTimeout(() => stdout.emit('error', new Error('uncertain')), 10);
    await expect(runChild('', { mode: 'apply', timeoutMs: undefined,
      spawnImplementation() { activeChild = fake; return fake; }, observer: observer() }))
      .rejects.toMatchObject({ code: ERROR_CODES.APPLY_OUTCOME_UNKNOWN });
    expect(kills).toBe(0);
  });

  it('passes only a restricted environment to children', () => {
    const environment = createRestrictedEnvironment({ PATH: 'safe', SystemRoot: 'safe-root',
      OPENAI_API_KEY: 'fake', CLOUDFLARE_API_TOKEN: 'fake', NODE_OPTIONS: '--inspect' } as unknown as NodeJS.ProcessEnv);
    expect(environment).toMatchObject({ PATH: 'safe', CI: 'true', WRANGLER_SEND_METRICS: 'false' });
    expect(environment).not.toHaveProperty('OPENAI_API_KEY');
    expect(environment).not.toHaveProperty('CLOUDFLARE_API_TOKEN');
    expect(environment).not.toHaveProperty('NODE_OPTIONS');
  });

  describe('encoded snapshot marker transport', () => {
    const repositoryEnvironmentName = 'MOTOWORKS_SNAPSHOT_REPO_MARKER_B64';
    const canonicalEnvironmentName = 'MOTOWORKS_SNAPSHOT_STATE_MARKER_B64';

    it('uses one fixed UTF-16LE EncodedCommand with no trailing marker arguments or BOM', () => {
      const environment = createRestrictedEnvironment({ PATH: 'safe', SystemRoot: 'safe-root' } as unknown as NodeJS.ProcessEnv);
      const first = createSnapshotHelperTransport(['repository one', 'state one'], environment);
      const second = createSnapshotHelperTransport(['저장소 two', 'state two'], environment);
      expect(first.args).toHaveLength(4);
      expect(first.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
      expect(first.args[3]).toBe(second.args[3]);
      expect(createHash('sha256').update(first.args[3]).digest('hex'))
        .toBe(createHash('sha256').update(second.args[3]).digest('hex'));
      const source = Buffer.from(first.args[3], 'base64').toString('utf16le');
      expect(source.charCodeAt(0)).not.toBe(0xFEFF);
      expect(source).not.toContain('-Command');
      expect(source).not.toMatch(/\$args\s*\[/i);
      expect(source).not.toContain('repository one');
      expect(source).not.toContain('state one');
      expect(first.args.join(' ')).not.toContain('repository one');
      expect(first.args.join(' ')).not.toContain('state one');
    });

    it('adds exactly two canonical marker variables after removing case variants', () => {
      const base = { ...createRestrictedEnvironment({ PATH: 'safe', SystemRoot: 'safe-root' } as unknown as NodeJS.ProcessEnv),
        motoworks_snapshot_repo_marker_b64: 'stale', MOTOWORKS_SNAPSHOT_STATE_MARKER_B64: 'stale' };
      const transport = createSnapshotHelperTransport(['repo', 'state'], base);
      const markerKeys = Object.keys(transport.environment)
        .filter((name) => name.toUpperCase().startsWith('MOTOWORKS_SNAPSHOT_'));
      expect(markerKeys.sort()).toEqual([canonicalEnvironmentName, repositoryEnvironmentName].sort());
      expect(decodeSnapshotMarkerTransport(transport.environment[repositoryEnvironmentName])).toBe('repo');
      expect(decodeSnapshotMarkerTransport(transport.environment[canonicalEnvironmentName])).toBe('state');
      expect(transport.environment).not.toHaveProperty('motoworks_snapshot_repo_marker_b64');
      expect(createRestrictedEnvironment({
        [repositoryEnvironmentName]: 'not-forwarded', [canonicalEnvironmentName]: 'not-forwarded',
      } as unknown as NodeJS.ProcessEnv)).not.toHaveProperty(repositoryEnvironmentName);
    });

    it.each([
      'path with spaces', '한글 경로', 'quote\'and"double', 'ampersand&semicolon;',
      '(parentheses)[brackets]', 'hyphen-name', 'C:\\local\\state:path',
      '$env:PATH; Write-Output injected', '`$(Get-Process)', 'emoji-🚗',
    ])('round-trips marker data without changing the fixed source: %s', (marker) => {
      const transport = createSnapshotHelperTransport([marker, `state-${marker}`], createRestrictedEnvironment());
      expect(decodeSnapshotMarkerTransport(transport.environment[repositoryEnvironmentName])).toBe(marker);
      expect(decodeSnapshotMarkerTransport(transport.environment[canonicalEnvironmentName])).toBe(`state-${marker}`);
      expect(Buffer.from(transport.args[3], 'base64').toString('utf16le')).not.toContain(marker);
    });

    it.each([
      null, undefined, '', 'nul\0value', 'line\rreturn', 'line\nfeed', '\u007f', '\u0085',
      '\u2028', '\u2029', 'x'.repeat(4_097), '\uD800', '\uDC00',
    ])('rejects invalid marker data before spawn without exposing it: %#', async (marker) => {
      const spawnImplementation = vi.fn();
      const error = await runBoundedPowerShellJson([marker, 'state-marker'], syntheticHelperEnvironment(),
        Date.now() + 500, spawnImplementation).catch((failure: unknown) => failure);
      expect(error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
        message: 'Local D1 process failed' });
      expect(spawnImplementation).not.toHaveBeenCalled();
      const renderedMarker = typeof marker === 'string' ? marker : String(marker);
      if (renderedMarker.length > 0) expect(String(error)).not.toContain(renderedMarker);
    });

    it('rejects marker cardinality and unexpected transport arguments before building a command', () => {
      expect(() => createSnapshotHelperTransport([], createRestrictedEnvironment())).toThrow();
      expect(() => createSnapshotHelperTransport(['only-one'], createRestrictedEnvironment())).toThrow();
      expect(() => createSnapshotHelperTransport(['one', 'two', 'three'], createRestrictedEnvironment())).toThrow();
      expect(() => createSnapshotHelperTransport(['one', 'two'], createRestrictedEnvironment(), 'extra')).toThrow();
    });

    it.each([
      'A===', 'abc', 'YW Jj', 'YWJj====', 'YWJj\n', 'A'.repeat(5_468),
      Buffer.from([0xC3, 0x28]).toString('base64'), Buffer.from([0x00]).toString('base64'),
    ])('rejects non-canonical or invalid UTF-8 marker Base64: %s', (encoded) => {
      expect(() => decodeSnapshotMarkerTransport(encoded)).toThrow('Local D1 process failed');
    });

    it('keeps the fixed helper source responsible for removal, strict decoding, and marker comparisons', () => {
      const transport = createSnapshotHelperTransport(SNAPSHOT_MARKERS, createRestrictedEnvironment());
      const source = Buffer.from(transport.args[3], 'base64').toString('utf16le');
      expect(source).toContain("GetEnvironmentVariable($repositoryEnvironmentName, 'Process')");
      expect(source).toContain("SetEnvironmentVariable($repositoryEnvironmentName, $null, 'Process')");
      expect(source).toContain("SetEnvironmentVariable($canonicalEnvironmentName, $null, 'Process')");
      expect(source).toContain('[Convert]::FromBase64String($Encoded)');
      expect(source).toContain('[System.Text.UTF8Encoding]::new($false, $true)');
      expect(source).toContain('[Convert]::ToBase64String($bytes) -cne $Encoded');
      expect(source).toContain('.CommandLine.Contains($repositoryMarker)');
      expect(source).toContain('.CommandLine.Contains($canonicalMarker)');
      expect(source).not.toMatch(/Invoke-Expression|iex\b/i);
    });

    function evaluateCleanup(faults: {
      failedRemovals?: string[];
      failedReads?: string[];
      remaining?: string[];
      rawFailure?: string;
    } = {}) {
      const calls: string[] = [];
      let error: unknown;
      try {
        evaluateSnapshotCleanupContract({
          remove(name: string) {
            calls.push(name === repositoryEnvironmentName ? 'REMOVE_REPO' : 'REMOVE_STATE');
            if (faults.failedRemovals?.includes(name)) throw new Error(faults.rawFailure ?? 'raw failure');
          },
          read(name: string) {
            calls.push(name === repositoryEnvironmentName ? 'VERIFY_REPO' : 'VERIFY_STATE');
            if (faults.failedReads?.includes(name)) throw new Error(faults.rawFailure ?? 'raw failure');
            return faults.remaining?.includes(name) ? true : undefined;
          },
          aggregate() { calls.push('AGGREGATE_FAILURE'); },
          decode() { calls.push('DECODE'); },
          cim() { calls.push('CIM'); },
        });
      } catch (caught) { error = caught; }
      return { calls, error };
    }

    it.each([
      { failedRemovals: [repositoryEnvironmentName], label: 'first' },
      { failedRemovals: [canonicalEnvironmentName], label: 'second' },
      { failedRemovals: [repositoryEnvironmentName, canonicalEnvironmentName], label: 'both' },
    ])('uses the production contract when $label removal fails', ({ failedRemovals }) => {
      const result = evaluateCleanup({ failedRemovals });
      expect(result.error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
        message: 'Local D1 process failed' });
      expect(result.calls).toEqual([
        'REMOVE_REPO', 'REMOVE_STATE', 'VERIFY_REPO', 'VERIFY_STATE', 'AGGREGATE_FAILURE',
      ]);
      expect(result.calls.filter((operation) => operation === 'REMOVE_REPO')).toHaveLength(1);
      expect(result.calls.filter((operation) => operation === 'REMOVE_STATE')).toHaveLength(1);
      expect(result.calls).not.toContain('DECODE');
      expect(result.calls).not.toContain('CIM');
    });

    it('uses the production contract to check the second marker after the first verification fails', () => {
      const result = evaluateCleanup({ failedReads: [repositoryEnvironmentName] });
      expect(result.error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
        message: 'Local D1 process failed' });
      expect(result.calls).toEqual([
        'REMOVE_REPO', 'REMOVE_STATE', 'VERIFY_REPO', 'VERIFY_STATE', 'AGGREGATE_FAILURE',
      ]);
    });

    it.each([repositoryEnvironmentName, canonicalEnvironmentName])(
      'blocks decode and CIM through the production contract when %s remains', (remainingName) => {
        const result = evaluateCleanup({ remaining: [remainingName] });
        expect(result.error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
          message: 'Local D1 process failed' });
        expect(result.calls).not.toContain('DECODE');
        expect(result.calls).not.toContain('CIM');
      },
    );

    it('does not expose marker data, encoded data, or raw adapter failures', () => {
      const sensitiveMarker = 'synthetic-marker-private';
      const encodedMarker = Buffer.from(sensitiveMarker).toString('base64');
      const result = evaluateCleanup({ failedRemovals: [repositoryEnvironmentName],
        rawFailure: `raw-${sensitiveMarker}-${encodedMarker}` });
      expect(String(result.error)).toBe('LocalD1ProcessError: Local D1 process failed');
      expect(JSON.stringify(result.error)).not.toContain(sensitiveMarker);
      expect(JSON.stringify(result.error)).not.toContain(encodedMarker);
    });

    it('executes the immutable production contract in the declared normal order', () => {
      const result = evaluateCleanup();
      expect(result.error).toBeUndefined();
      expect(result.calls).toEqual(snapshotCleanupContractOperationIds());
    });

    it('renders the exact production EncodedCommand from the immutable contract', () => {
      const transport = createSnapshotHelperTransport(SNAPSHOT_MARKERS, createRestrictedEnvironment());
      const source = Buffer.from(transport.args[3], 'base64').toString('utf16le');
      expect(source).toBe(renderSnapshotCleanupPowerShellSource());
      expect(validateSnapshotCleanupPowerShellSource(source))
        .toEqual(snapshotCleanupContractOperationIds());
      expect(transport.args.slice(4)).toEqual([]);
    });

    function mutateOperation(source: string, operation: string,
      mutate: (body: string) => string) {
      const begin = `# MOTOWORKS-SNAPSHOT-CONTRACT:${operation}:BEGIN\n`;
      const end = `\n# MOTOWORKS-SNAPSHOT-CONTRACT:${operation}:END`;
      const start = source.indexOf(begin);
      const finish = source.indexOf(end, start + begin.length);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(finish).toBeGreaterThan(start);
      const body = source.slice(start + begin.length, finish);
      const changed = mutate(body);
      expect(changed).not.toBe(body);
      return `${source.slice(0, start + begin.length)}${changed}${source.slice(finish)}`;
    }

    it('rejects structural regressions in every security-critical contract boundary', () => {
      const source = renderSnapshotCleanupPowerShellSource();
      const removeRepoRethrow = mutateOperation(source, 'REMOVE_REPO', (body) =>
        body.replace('catch { $markerTransportFailed = $true }', "catch { throw 'stop' }"));
      const removeStateDeleted = mutateOperation(source, 'REMOVE_STATE', () => '');
      const verifyRepoRethrow = mutateOperation(source, 'VERIFY_REPO', (body) =>
        body.replace('catch { $markerTransportFailed = $true }', "catch { throw 'stop' }"));
      const aggregateDisabled = mutateOperation(source, 'AGGREGATE_FAILURE', (body) =>
        body.replace('if ($markerTransportFailed)', 'if ($false)'));
      const decodeEarly = source.replace(
        /(# MOTOWORKS-SNAPSHOT-CONTRACT:AGGREGATE_FAILURE:BEGIN[\s\S]*?# MOTOWORKS-SNAPSHOT-CONTRACT:AGGREGATE_FAILURE:END)\n(# MOTOWORKS-SNAPSHOT-CONTRACT:DECODE:BEGIN[\s\S]*?# MOTOWORKS-SNAPSHOT-CONTRACT:DECODE:END)/,
        '$2\n$1');
      const cimEarly = source.replace(
        /(# MOTOWORKS-SNAPSHOT-CONTRACT:REMOVE_REPO:BEGIN[\s\S]*?# MOTOWORKS-SNAPSHOT-CONTRACT:REMOVE_REPO:END)\n([\s\S]*)(# MOTOWORKS-SNAPSHOT-CONTRACT:CIM:BEGIN[\s\S]*?# MOTOWORKS-SNAPSHOT-CONTRACT:CIM:END)\n$/,
        '$1\n$3\n$2');
      for (const mutated of [removeRepoRethrow, removeStateDeleted, verifyRepoRethrow,
        aggregateDisabled, decodeEarly, cimEarly]) {
        expect(mutated).not.toBe(source);
        expect(() => validateSnapshotCleanupPowerShellSource(mutated))
          .toThrow('Local D1 process failed');
      }
    });

    it('passes the fixed transport to fake spawn with safe stdio and no shell', async () => {
      const helper = fakeHelper({ close: false });
      const spawnImplementation = vi.fn((_executable: string, _args: readonly string[],
        _options: Parameters<typeof spawn>[2]) => helper.child);
      const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
        Date.now() + 250, spawnImplementation as unknown as typeof spawn);
      helper.stdout.end('[]'); helper.stderr.end();
      helper.child.emit('exit', 0, null); helper.child.emit('close', 0, null);
      await expect(result).resolves.toEqual([]);
      const [, args, options] = spawnImplementation.mock.calls[0]!;
      expect(args).toHaveLength(4);
      expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
      expect(options).toMatchObject({ shell: false, detached: false, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(options).not.toHaveProperty('cwd');
      expect(options?.env).toHaveProperty(repositoryEnvironmentName);
      expect(options?.env).toHaveProperty(canonicalEnvironmentName);
      expect(JSON.stringify(options?.env)).not.toContain('OPENAI_API_KEY');
      expect(JSON.stringify(options?.env)).not.toContain('CLOUDFLARE_API_TOKEN');
    });
  });

  it('requires the exact fixed local query or apply argument vector', () => {
    const target = { wranglerBin: 'bin', databaseName: 'db', configPath: 'config', persistenceRoot: 'state' };
    const query = { id: 'PREFLIGHT_SCHEMA', sql: 'SELECT fixed' };
    const valid = ['bin', 'd1', 'execute', 'db', '--local', '--config', 'config', '--persist-to',
      'state', '--command', 'SELECT fixed', '--json'];
    expect(() => assertLocalWranglerArgs(valid, { mode: 'query', target, expectedQuery: query })).not.toThrow();
    for (const replacement of ['SELECT changed', 'SELECT fixed; DELETE FROM users', '--remote']) {
      const changed = replacement === '--remote' ? [...valid, replacement] : valid.map((value, index) => index === 10 ? replacement : value);
      expect(() => assertLocalWranglerArgs(changed, { mode: 'query', target, expectedQuery: query })).toThrow();
    }
  });

  it('defines every stable public error code', () => {
    expect(Object.keys(ERROR_CODES)).toHaveLength(11);
  });

  it('leaves no test-owned child running after explicit cleanup', async () => {
    await runChild("console.log('{}')");
    await cleanTestChildren();
    expect([...children].filter(isRunning)).toEqual([]);
  });

  it.each(['stdout', 'stderr'] as const)(
    'waits for helper close after a %s error and returns only a sanitized failure', async (streamName) => {
      const helper = fakeHelper({ closeDelay: 45 });
      let settled = false;
      const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
        Date.now() + 250, (() => helper.child) as typeof spawn).catch((error: unknown) => {
        settled = true;
        return error;
      });
      (streamName === 'stdout' ? helper.stdout : helper.stderr)
        .emit('error', new Error('fake-sensitive-value'));
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(settled).toBe(false);
      expect(helper.signals).toEqual(['SIGTERM']);
      const error = await result;
      expect(error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
        message: 'Local D1 process failed' });
      expect(String(error)).not.toContain('fake-sensitive-value');
      expect(helper.child.listenerCount('close')).toBe(0);
      expect(helper.stdout.listenerCount('data')).toBe(0);
      expect(helper.stderr.listenerCount('data')).toBe(0);
      expect(helper.child.listenerCount('error')).toBe(1);
      expect(helper.stdout.listenerCount('error')).toBe(1);
      expect(helper.stderr.listenerCount('error')).toBe(1);
    },
  );

  it('single-settles simultaneous helper stream errors after actual close', async () => {
    const helper = fakeHelper({ closeDelay: 35 });
    let settlements = 0;
    const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
      Date.now() + 250, (() => helper.child) as typeof spawn).catch((error: unknown) => {
      settlements += 1;
      return error;
    });
    helper.stdout.emit('error', new Error('first-private-value'));
    helper.stderr.emit('error', new Error('second-private-value'));
    helper.child.emit('error', new Error('third-private-value'));
    helper.child.emit('exit', 1, 'SIGTERM');
    const error = await result;
    helper.child.emit('close', 1, 'SIGTERM');
    expect(() => helper.stdout.emit('error', new Error('late-stdout-private-value'))).not.toThrow();
    expect(() => helper.stderr.emit('error', new Error('late-stderr-private-value'))).not.toThrow();
    expect(() => helper.child.emit('error', new Error('late-child-private-value'))).not.toThrow();
    expect(error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID });
    expect(settlements).toBe(1);
    expect(helper.signals).toEqual(['SIGTERM']);
  });

  it('preserves invalid JSON as QUERY_RESULT_INVALID after confirmed helper close', async () => {
    const helper = fakeHelper({ close: false });
    const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
      Date.now() + 200, (() => helper.child) as typeof spawn);
    helper.stdout.write('not-json');
    helper.stdout.end();
    helper.stderr.end();
    helper.child.emit('exit', 0, null);
    helper.child.emit('close', 0, null);
    await expect(result).rejects.toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID,
      message: 'Local D1 process failed' });
    expect(() => helper.stdout.emit('error', new Error('late-private-value'))).not.toThrow();
  });

  it('fails safely at the existing helper deadline when close is never observed', async () => {
    const helper = fakeHelper({ close: false });
    const startedAt = Date.now();
    const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
      startedAt + 120, (() => helper.child) as typeof spawn);
    helper.stdout.emit('error', new Error('private'));
    await expect(result).rejects.toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
    expect(Date.now() - startedAt).toBeLessThan(220);
    expect(helper.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(helper.child.listenerCount('close')).toBe(0);
    expect(helper.stdout.listenerCount('error')).toBe(0);
    expect(helper.stderr.listenerCount('error')).toBe(0);
  });

  it('does not treat exit as close and completes only after delayed close', async () => {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: 0, signalCode: null, killed: false });
    const lifecycle = createDirectChildLifecycle(child);
    child.emit('exit', 0, null);
    let settled = false;
    const waiting = waitForDirectChildClose(lifecycle, Date.now() + 200).then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(lifecycle.state).toMatchObject({ exitObserved: true, exitCode: 0,
      closeObserved: false });
    child.emit('close', 0, null);
    await waiting;
    expect(lifecycle.state).toMatchObject({ closeObserved: true, closeCode: 0,
      closeSignal: null });
    lifecycle.dispose();
  });

  it('rejects when only exitCode or killed is set and close never occurs', async () => {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: 0, signalCode: null, killed: true });
    const lifecycle = createDirectChildLifecycle(child);
    await expect(waitForDirectChildClose(lifecycle, Date.now() + 40)).rejects.toMatchObject({
      code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
    });
    expect(lifecycle.state.closeObserved).toBe(false);
    lifecycle.dispose();
  });

  it('uses saved close state when close happened before waiting', async () => {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false });
    let errors = 0;
    const lifecycle = createDirectChildLifecycle(child, { onError: () => { errors += 1; } });
    child.emit('close', 0, null);
    child.emit('close', 0, null);
    child.emit('error', new Error('sanitized-by-callback'));
    await waitForDirectChildClose(lifecycle, Date.now() + 40);
    expect(lifecycle.state.closeObserved).toBe(true);
    expect(errors).toBe(1);
    lifecycle.dispose();
    expect(child.listenerCount('close')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
  });
});

describe('H2.2 sanitized lifecycle diagnostics (synthetic adapters only)', () => {
  const syntheticPid = 93001;
  type ProcessRow = ReturnType<typeof row>;
  function scenario(options: {
    output?: string;
    snapshot?: (call: number, root: ProcessRow, deadlineAt: number,
      diagnostic: Parameters<typeof runBoundedPowerShellJson>[4],
      firstObserved: Parameters<typeof runBoundedPowerShellJson>[5], snapshotStage: string) =>
      ProcessRow[] | Promise<ProcessRow[]>;
    finish?: (child: ChildProcess, stdout: PassThrough, stderr: PassThrough) => void;
    timeoutMs?: number;
  } = {}) {
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let kills = 0;
    let snapshots = 0;
    Object.assign(child, { pid: syntheticPid, stdout, stderr, kill() {
      kills += 1; stdout.end(); stderr.end(); child.emit('exit', 1, null);
      child.emit('close', 1, null); return true;
    } });
    const root = row(syntheticPid, process.pid, 'synthetic-root');
    const execution = superviseProcess({
      executable: 'unused-test-executable', args: [], cwd: path.resolve('.'),
      mode: 'query', timeoutMs: options.timeoutMs ?? 500,
      parseResult: (value: string) => JSON.parse(value),
      spawnImplementation: (() => child) as typeof spawn,
      observer: { snapshot(deadlineAt, diagnostic, firstObserved, snapshotStage) {
        snapshots += 1;
        if (snapshots === 2) {
          queueMicrotask(() => {
            if (options.finish) options.finish(child, stdout, stderr);
            else { stdout.end(options.output ?? '{}'); stderr.end();
              child.emit('exit', 0, null); child.emit('close', 0, null); }
          });
        }
        if (options.snapshot) {
          const result = options.snapshot(snapshots, root, deadlineAt, diagnostic,
            firstObserved, snapshotStage);
          return result instanceof Promise ? result : Promise.resolve(result);
        }
        return Promise.resolve(snapshots === 2 ? [selfRow(), root] : [selfRow()]);
      } },
    }).catch((error: unknown) => error);
    return { execution, child, stdout, stderr, kills: () => kills };
  }

  async function helperFailure(nonzero: boolean) {
    const helper = fakeHelper({ close: false });
    const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
      Date.now() + 500, (() => helper.child) as typeof spawn).catch((error: unknown) => error);
    helper.stdout.end(nonzero ? '' : 'not-json');
    helper.stderr.end();
    helper.child.emit('exit', nonzero ? 1 : 0, null);
    helper.child.emit('close', nonzero ? 1 : 0, null);
    return { error: await result, helper };
  }

  it('distinguishes closed helper nonzero from invalid JSON without any stop request', async () => {
    const nonzero = await helperFailure(true);
    const invalid = await helperFailure(false);
    expect(getLifecycleDiagnostic(nonzero.error)).toMatchObject({
      stage: 'BASELINE_SNAPSHOT', reason: 'SNAPSHOT_HELPER_NONZERO_EXIT',
      deadlineExceeded: false, directSpawnAttempted: false,
    });
    expect(getLifecycleDiagnostic(invalid.error)).toMatchObject({ reason: 'SNAPSHOT_INVALID' });
    expect(nonzero.error).toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
    expect(invalid.error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID });
    expect(nonzero.helper.signals).toEqual([]);
    expect(invalid.helper.signals).toEqual([]);
  });

  it('preserves a real helper failure through baseline without attempting the direct spawn', async () => {
    const { error } = await helperFailure(true);
    const spawnImplementation = vi.fn();
    const result = await superviseProcess({ executable: 'unused', args: [], cwd: path.resolve('.'),
      mode: 'query', timeoutMs: 500, spawnImplementation, parseResult: undefined,
      observer: { snapshot: async () => { throw error; } } }).catch((failure: unknown) => failure);
    expect(getLifecycleDiagnostic(result)).toMatchObject({
      stage: 'BASELINE_SNAPSHOT', reason: 'SNAPSHOT_HELPER_NONZERO_EXIT', directSpawnAttempted: false,
    });
    expect(spawnImplementation).not.toHaveBeenCalled();
  });

  it('reports a root that closed before its initial identity snapshot', async () => {
    const test = scenario({ snapshot: () => [selfRow()] });
    const error = await test.execution;
    expect(error).toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'IDENTITY_REGISTRATION', reason: 'ROOT_IDENTITY_NOT_OBSERVED',
      directSpawnAttempted: true, directHandleOwned: true,
      exitObserved: true, closeObserved: true, originalErrorMasked: false,
    });
    expect(test.kills()).toBe(0);
  });

  it.each(['node.exe', 'powershell.exe', 'pwsh.exe', 'cmd.exe'])(
    'diagnoses a transient new process family without exposing its identity (%s)', async (processName) => {
      const test = scenario({ snapshot: (call, root) => call === 2 ? [selfRow(), root] :
        call === 3 ? [selfRow(), row(93002, 1, 'private-start', { processName })] : [selfRow()] });
      const error = await test.execution;
      expect(error).toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
      const diagnostic = getLifecycleDiagnostic(error);
      expect(diagnostic).toMatchObject({
        stage: 'FINAL_SNAPSHOT', reason: 'NEW_PROCESS_FAMILY_OBSERVED',
        newRelevantProcessCount: 1, originalErrorMasked: false, deadlineExceeded: false,
      });
      const serialized = serializeLifecycleDiagnostic(diagnostic);
      expect(serialized).not.toContain(processName);
      expect(serialized).not.toContain('93002');
      expect(serialized).not.toContain('private-start');
      expect(test.kills()).toBe(0);
    },
  );

  it('diagnoses a marker match independently of process family', async () => {
    const test = scenario({ snapshot: (call, root) => call === 2 ? [selfRow(), root] :
      call === 3 ? [selfRow(), row(93002, 1, 'private', {
        processName: 'unrelated.exe', repositoryMatch: true,
      })] : [selfRow()] });
    expect(getLifecycleDiagnostic(await test.execution)).toMatchObject({
      stage: 'FINAL_SNAPSHOT', reason: 'NEW_MARKED_PROCESS_OBSERVED', newRelevantProcessCount: 1,
    });
    expect(test.kills()).toBe(0);
  });

  it('preserves RESULT_VALIDATION when a later cleanup snapshot fails', async () => {
    const test = scenario({ output: 'not-json', snapshot: (call, root) => {
      if (call === 4) throw new Error('private adapter output');
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    const error = await test.execution;
    expect(error).toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'RESULT_VALIDATION', cleanupStage: 'CLEANUP_IDENTITY_SNAPSHOT',
      cleanupReason: 'SNAPSHOT_FAILED', originalErrorMasked: true, closeObserved: true,
    });
    expect(serializeLifecycleDiagnostic(getLifecycleDiagnostic(error))).not.toContain('private');
  });

  it('keeps the first direct stream error when the initial snapshot subsequently fails', async () => {
    const test = scenario({ snapshot: (call, root) => {
      if (call === 2) {
        test.stdout.emit('error', new Error('private direct stream detail'));
        throw new Error('private later snapshot detail');
      }
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    const error = await test.execution;
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'DIRECT_LIFECYCLE', reason: 'DIRECT_CHILD_STREAM_ERROR',
      directSpawnAttempted: true, originalErrorMasked: false,
    });
    expect(serializeLifecycleDiagnostic(getLifecycleDiagnostic(error))).not.toContain('private');
  });

  it('keeps an initial snapshot helper stream failure ahead of a later direct child error', async () => {
    let helper: ReturnType<typeof fakeHelper> | undefined;
    const test = scenario({ finish() {}, snapshot: async (call, root, deadlineAt, diagnostic,
      firstObserved, snapshotStage) => {
      if (call === 2) {
        helper = fakeHelper({ closeDelay: 30 });
        const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
          deadlineAt, (() => helper!.child) as typeof spawn, diagnostic,
          firstObserved, snapshotStage);
        helper.stdout.emit('error', new Error('private helper first'));
        setTimeout(() => test.child.emit('error', new Error('private direct later')), 5);
        await result;
      }
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    const error = await test.execution;
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'INITIAL_SNAPSHOT', reason: 'SNAPSHOT_FAILED', directSpawnAttempted: true,
    });
    expect(getLifecycleDiagnostic(error)).not.toMatchObject({ reason: 'DIRECT_CHILD_PROCESS_ERROR' });
    expect(helper?.signals).toEqual(['SIGTERM']);
  });

  it('records snapshot rejection settlement before a later direct error reaches the outer catch', async () => {
    const test = scenario({ finish() {}, snapshot: (call, root) => {
      if (call === 2) {
        return new Promise<ProcessRow[]>((_, reject) => queueMicrotask(() => {
          reject(new Error('private snapshot first'));
          queueMicrotask(() => test.child.emit('error', new Error('private direct later')));
        }));
      }
      return [selfRow(), root];
    } });
    const error = await test.execution;
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'INITIAL_SNAPSHOT', reason: 'SNAPSHOT_FAILED',
    });
    expect(serializeLifecycleDiagnostic(getLifecycleDiagnostic(error))).not.toContain('private');
  });

  it('keeps the first direct process error when root identity is not observed', async () => {
    const test = scenario({ finish() {}, snapshot: (call) => {
      if (call === 2) {
        test.child.emit('error', new Error('private direct process detail'));
        test.stdout.end(); test.stderr.end();
        test.child.emit('exit', 1, null); test.child.emit('close', 1, null);
      }
      return [selfRow()];
    } });
    const error = await test.execution;
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'DIRECT_LIFECYCLE', reason: 'DIRECT_CHILD_PROCESS_ERROR',
      closeObserved: true, originalErrorMasked: false,
    });
  });

  it('does not let consecutive terminal errors overwrite the first direct observation', async () => {
    const test = scenario({ finish() {}, snapshot: (call, root) => {
      if (call === 2) {
        test.stdout.emit('error', new Error('private first stream'));
        test.stderr.emit('error', new Error('private second stream'));
        test.child.emit('error', new Error('private later process'));
        test.stdout.end(); test.stderr.end();
        test.child.emit('exit', 1, null); test.child.emit('close', 1, null);
      }
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    expect(getLifecycleDiagnostic(await test.execution)).toMatchObject({
      stage: 'DIRECT_LIFECYCLE', reason: 'DIRECT_CHILD_STREAM_ERROR',
      closeObserved: true,
    });
  });

  it('attributes a closed cleanup snapshot helper stream failure without changing direct lifecycle facts', async () => {
    let helper: ReturnType<typeof fakeHelper> | undefined;
    const test = scenario({ output: 'not-json', snapshot: async (call, root, deadlineAt, diagnostic) => {
      if (call === 4) {
        helper = fakeHelper();
        const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
          deadlineAt, (() => helper!.child) as typeof spawn, diagnostic);
        queueMicrotask(() => helper!.stdout.emit('error', new Error('private helper stream')));
        await result;
      }
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    const error = await test.execution;
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'RESULT_VALIDATION', cleanupStage: 'CLEANUP_IDENTITY_SNAPSHOT',
      cleanupReason: 'SNAPSHOT_FAILED', originalErrorMasked: true,
      closeObserved: true, stdoutEnded: true, stderrEnded: true,
    });
    expect(helper?.signals).toEqual(['SIGTERM']);
  });

  it('prefers nested helper close uncertainty over the helper stream failure', async () => {
    vi.useFakeTimers();
    try {
      let helper: ReturnType<typeof fakeHelper> | undefined;
      const test = scenario({ output: 'not-json', timeoutMs: 120,
        snapshot: async (call, root, deadlineAt, diagnostic) => {
          if (call === 4) {
            helper = fakeHelper({ close: false });
            const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
              deadlineAt, (() => helper!.child) as typeof spawn, diagnostic);
            queueMicrotask(() => helper!.stdout.emit('error', new Error('private helper stream')));
            await result;
          }
          return call === 2 ? [selfRow(), root] : [selfRow()];
        } });
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(121);
      const error = await test.execution;
      expect(getLifecycleDiagnostic(error)).toMatchObject({
        stage: 'RESULT_VALIDATION', cleanupStage: 'CLEANUP_CLOSE',
        cleanupReason: 'SNAPSHOT_HELPER_CLOSE_UNOBSERVED', originalErrorMasked: true,
        closeObserved: true, stdoutEnded: true, stderrEnded: true,
      });
      expect(helper?.signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('preserves initial snapshot helper close uncertainty through recorder primary selection', async () => {
    vi.useFakeTimers();
    try {
      let helper: ReturnType<typeof fakeHelper> | undefined;
      const test = scenario({ timeoutMs: 150,
        snapshot: async (call, root, deadlineAt, diagnostic, firstObserved, snapshotStage) => {
          if (call === 2) {
            helper = fakeHelper({ close: false });
            const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
              deadlineAt, (() => helper!.child) as typeof spawn, diagnostic,
              firstObserved, snapshotStage);
            helper.stdout.emit('error', new Error('private initial helper stream'));
            await result;
          }
          return call === 2 ? [selfRow(), root] : [selfRow()];
        } });
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(151);
      const error = await test.execution;
      expect(error).toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
      expect(getLifecycleDiagnostic(error)).toMatchObject({
        stage: 'INITIAL_SNAPSHOT', reason: 'SNAPSHOT_FAILED',
        cleanupStage: 'CLEANUP_CLOSE', cleanupReason: 'SNAPSHOT_HELPER_CLOSE_UNOBSERVED',
        originalErrorMasked: true, closeObserved: true, stdoutEnded: true, stderrEnded: true,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('preserves final snapshot helper close uncertainty through recorder primary selection', async () => {
    vi.useFakeTimers();
    try {
      let helper: ReturnType<typeof fakeHelper> | undefined;
      const test = scenario({ timeoutMs: 150,
        snapshot: async (call, root, deadlineAt, diagnostic, firstObserved, snapshotStage) => {
          if (call === 3) {
            helper = fakeHelper({ close: false });
            const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
              deadlineAt, (() => helper!.child) as typeof spawn, diagnostic,
              firstObserved, snapshotStage);
            helper.stdout.emit('error', new Error('private final helper stream'));
            await result;
          }
          return call === 2 ? [selfRow(), root] : [selfRow()];
        } });
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(151);
      const error = await test.execution;
      expect(error).toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
      expect(getLifecycleDiagnostic(error)).toMatchObject({
        stage: 'FINAL_SNAPSHOT', reason: 'SNAPSHOT_FAILED',
        cleanupStage: 'CLEANUP_CLOSE', cleanupReason: 'SNAPSHOT_HELPER_CLOSE_UNOBSERVED',
        originalErrorMasked: true, closeObserved: true, stdoutEnded: true, stderrEnded: true,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a normally closed helper stream failure as an ordinary query failure', async () => {
    let helper: ReturnType<typeof fakeHelper> | undefined;
    const test = scenario({ snapshot: async (call, root, deadlineAt, diagnostic,
      firstObserved, snapshotStage) => {
      if (call === 2) {
        helper = fakeHelper();
        const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
          deadlineAt, (() => helper!.child) as typeof spawn, diagnostic,
          firstObserved, snapshotStage);
        helper.stdout.emit('error', new Error('private closed helper stream'));
        await result;
      }
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    const error = await test.execution;
    expect(error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID });
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'INITIAL_SNAPSHOT', reason: 'SNAPSHOT_FAILED', originalErrorMasked: false,
    });
    expect(getLifecycleDiagnostic(error)).not.toHaveProperty('cleanupReason');
    expect(helper?.signals).toEqual(['SIGTERM']);
  });

  it('keeps invalid JSON public code when subsequent cleanup is certain', async () => {
    const error = await scenario({ output: 'not-json' }).execution;
    expect(error).toMatchObject({ code: ERROR_CODES.QUERY_RESULT_INVALID });
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'RESULT_VALIDATION', originalErrorMasked: false, closeObserved: true,
    });
    expect(getLifecycleDiagnostic(error)).not.toHaveProperty('reason');
  });

  it.each([
    ['SNAPSHOT_INVALID', 'BASELINE_SNAPSHOT', 1, false],
    ['SNAPSHOT_INVALID', 'INITIAL_SNAPSHOT', 2, false],
    ['SNAPSHOT_FAILED', 'BASELINE_SNAPSHOT', 1, true],
    ['SNAPSHOT_FAILED', 'INITIAL_SNAPSHOT', 2, true],
    ['SNAPSHOT_INVALID', 'FINAL_SNAPSHOT', 3, false],
  ] as const)('diagnoses %s in %s', async (reason, stage, failCall, throws) => {
    const test = scenario({ snapshot: (call, root) => {
      if (call === failCall) {
        if (throws) throw new Error('private adapter');
        return [];
      }
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    expect(getLifecycleDiagnostic(await test.execution)).toMatchObject({ stage, reason });
  });

  it('reports owned descendants without signalling them', async () => {
    const descendant = row(93002, syntheticPid, 'owned');
    const test = scenario({ snapshot: (call, root) => call === 1 ? [selfRow()] :
      call === 2 ? [selfRow(), root, descendant] : [selfRow(), descendant] });
    expect(getLifecycleDiagnostic(await test.execution)).toMatchObject({
      reason: 'OWNED_DESCENDANT_REMAINING', remainingOwnedDescendantCount: 1,
    });
    expect(test.kills()).toBe(0);
  });

  it('reports uncertain ownership with a vanished parent', async () => {
    const test = scenario({ snapshot: (call, root) => call === 1 ? [selfRow()] :
      call === 2 ? [selfRow(), root] : [selfRow(), row(93002, syntheticPid, 'late')] });
    expect(getLifecycleDiagnostic(await test.execution)).toMatchObject({
      reason: 'DESCENDANT_OWNERSHIP_UNCERTAIN', uncertainDescendantCount: 1,
    });
    expect(test.kills()).toBe(0);
  });

  it('reports changed root identity during cleanup without signalling it', async () => {
    const test = scenario({ output: 'not-json', snapshot: (call, root) =>
      call === 2 ? [selfRow(), root] :
        call >= 4 ? [selfRow(), row(syntheticPid, process.pid, 'changed')] : [selfRow()] });
    expect(getLifecycleDiagnostic(await test.execution)).toMatchObject({
      stage: 'RESULT_VALIDATION', cleanupReason: 'ROOT_IDENTITY_CHANGED', originalErrorMasked: true,
    });
    expect(test.kills()).toBe(0);
  });

  it.each(['stdout', 'stderr'] as const)('distinguishes a delayed %s end from actual close', async (streamName) => {
    vi.useFakeTimers();
    try {
      const test = scenario({ timeoutMs: 90, finish(child, stdout, stderr) {
        stdout.write('{}');
        if (streamName === 'stdout') stderr.end(); else stdout.end();
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      } });
      await vi.advanceTimersByTimeAsync(61);
      const error = await test.execution;
      expect(getLifecycleDiagnostic(error)).toMatchObject({
        stage: 'DIRECT_LIFECYCLE', reason: 'DIRECT_CHILD_STREAMS_OPEN',
        closeObserved: true, originalErrorMasked: false,
      });
      expect(vi.getTimerCount()).toBe(0);
      test.stdout.end(); test.stderr.end();
    } finally { vi.useRealTimers(); }
  });

  it('distinguishes actual close absence and exhausted cleanup deadline', async () => {
    vi.useFakeTimers();
    try {
      const test = scenario({ timeoutMs: 90, finish(child, stdout, stderr) {
        stdout.end('{}'); stderr.end(); child.emit('exit', 0, null);
      } });
      await vi.advanceTimersByTimeAsync(91);
      expect(getLifecycleDiagnostic(await test.execution)).toMatchObject({
        reason: 'DIRECT_CHILD_CLOSE_UNOBSERVED', closeObserved: false,
        originalErrorMasked: true, deadlineExceeded: true,
      });
      expect(test.kills()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(test.child.listenerCount('close')).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('diagnoses cleanup snapshot deadline exhaustion', async () => {
    vi.useFakeTimers();
    try {
      const child = new EventEmitter() as ChildProcess;
      const kill = vi.fn();
      Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill });
      const lifecycle = createDirectChildLifecycle(child);
      child.emit('exit', 0, null); child.emit('close', 0, null);
      const registry = createIdentityRegistry({ rootPid: syntheticPid, snapshot: [row(syntheticPid, 1)] });
      const result = cleanupOwnedInvocation({ child, childLifecycle: lifecycle, registry,
        baseline: [selfRow()], deadlineAt: Date.now() - 1,
        observer: { snapshot: vi.fn() } }).catch((error: unknown) => error);
      expect(getLifecycleDiagnostic(await result)).toMatchObject({
        reason: 'CLEANUP_DEADLINE_EXCEEDED', deadlineExceeded: true,
      });
      expect(kill).not.toHaveBeenCalled();
      lifecycle.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { stage: 'unknown' }, { stage: 'DIRECT_SPAWN', reason: 'unknown' },
    { stage: 'DIRECT_SPAWN', cleanupStage: 'unknown' },
    { stage: 'DIRECT_SPAWN', cleanupReason: 'unknown' },
    { stage: 'DIRECT_SPAWN', exitObserved: 1 },
    { stage: 'DIRECT_SPAWN', newRelevantProcessCount: -1 },
    { stage: 'DIRECT_SPAWN', elapsedMs: NaN },
    { stage: 'DIRECT_SPAWN', elapsedMs: Infinity },
    { stage: 'DIRECT_SPAWN', elapsedMs: 0.5 },
    { stage: 'DIRECT_SPAWN', pid: 93001 },
    { stage: 'DIRECT_SPAWN', path: 'C:/Users/private' },
    { stage: 'DIRECT_SPAWN', sql: 'SELECT private' },
    { stage: 'DIRECT_SPAWN', key: 'sk-' + 'fake-sensitive-test-only' },
    { stage: 'DIRECT_SPAWN', stdout: 'private output', stderr: 'private error' },
    { stage: 'DIRECT_SPAWN', stack: 'private stack', cause: new Error('private cause') },
    { stage: 'DIRECT_SPAWN', unknown: undefined },
  ])('rejects invalid diagnostic fields without returning their values %#', (input) => {
    expect(() => serializeLifecycleDiagnostic(input)).toThrow('Local D1 process failed');
    try { serializeLifecycleDiagnostic(input); } catch (error) {
      expect(JSON.stringify(error)).not.toContain('private');
      expect(JSON.stringify(error)).not.toContain('93001');
    }
  });

  it('rejects getters and raw Error objects without invoking arbitrary serialization', () => {
    let reads = 0;
    const input = { get stage() { reads += 1; return 'DIRECT_SPAWN'; } };
    expect(() => serializeLifecycleDiagnostic(input)).toThrow();
    expect(reads).toBe(0);
    expect(() => serializeLifecycleDiagnostic(new Error('private'))).toThrow();
  });


  it('preserves helper stream failure and distinguishes a missing helper close at deadline', async () => {
    vi.useFakeTimers();
    try {
      const helper = fakeHelper({ close: false });
      const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
        Date.now() + 120, (() => helper.child) as typeof spawn).catch((error: unknown) => error);
      helper.stdout.emit('error', new Error('private stream'));
      await vi.advanceTimersByTimeAsync(121);
      const error = await result;
      expect(error).toMatchObject({ code: ERROR_CODES.CHILD_CLEANUP_INCOMPLETE });
      expect(getLifecycleDiagnostic(error)).toMatchObject({
        stage: 'BASELINE_SNAPSHOT', reason: 'SNAPSHOT_FAILED', directSpawnAttempted: false,
        cleanupReason: 'SNAPSHOT_HELPER_CLOSE_UNOBSERVED',
        originalErrorMasked: true, deadlineExceeded: true,
      });
      expect(vi.getTimerCount()).toBe(0);
      expect(helper.child.listenerCount('close')).toBe(0);
      expect(helper.stdout.listenerCount('data')).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the first same-priority helper failure when another helper error follows', async () => {
    const helper = fakeHelper();
    const result = runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
      Date.now() + 500, (() => helper.child) as typeof spawn).catch((error: unknown) => error);
    helper.stdout.emit('error', new Error('private first helper stream'));
    helper.child.emit('error', new Error('private later helper process'));
    const error = await result;
    expect(getLifecycleDiagnostic(error)).toMatchObject({
      stage: 'BASELINE_SNAPSHOT', reason: 'SNAPSHOT_FAILED', directSpawnAttempted: false,
      originalErrorMasked: false,
    });
    expect(serializeLifecycleDiagnostic(getLifecycleDiagnostic(error))).not.toContain('private');
  });

  it('applies cleanup priority and first-observed ties through the production selector', () => {
    const lowA = { stage: 'CLEANUP_IDENTITY_SNAPSHOT', reason: 'SNAPSHOT_FAILED' };
    const lowB = { stage: 'CLEANUP_FINAL_SNAPSHOT', reason: 'SNAPSHOT_INVALID' };
    const high = { stage: 'CLEANUP_CLOSE', reason: 'SNAPSHOT_HELPER_CLOSE_UNOBSERVED' };
    expect(chooseCleanup(lowA, lowB)).toBe(lowA);
    expect(chooseCleanup(lowA, high)).toBe(high);
    expect(chooseCleanup(high, lowB)).toBe(high);
  });

  it('isolates first-observed failure state between supervisor invocations', async () => {
    const helperFirst = scenario({ finish() {}, snapshot: (call, root) => {
      if (call === 2) throw new Error('private first invocation');
      return [selfRow(), root];
    } });
    const directFirst = scenario({ snapshot: (call, root) => {
      if (call === 2) directFirst.stdout.emit('error', new Error('private second invocation'));
      return call === 2 ? [selfRow(), root] : [selfRow()];
    } });
    const [firstError, secondError] = await Promise.all([helperFirst.execution, directFirst.execution]);
    expect(getLifecycleDiagnostic(firstError)).toMatchObject({
      stage: 'INITIAL_SNAPSHOT', reason: 'SNAPSHOT_FAILED',
    });
    expect(getLifecycleDiagnostic(secondError)).toMatchObject({
      stage: 'DIRECT_LIFECYCLE', reason: 'DIRECT_CHILD_STREAM_ERROR',
    });
  });

  it('diagnoses helper spawn failure without exposing the thrown error', async () => {
    const error = await runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
      Date.now() + 500, (() => { throw new Error('private spawn'); }) as typeof spawn)
      .catch((failure: unknown) => failure);
    expect(getLifecycleDiagnostic(error)).toMatchObject({ reason: 'SNAPSHOT_HELPER_SPAWN_FAILED' });
    expect(serializeLifecycleDiagnostic(getLifecycleDiagnostic(error))).not.toContain('private');
  });

  it('diagnoses unavailable helper without attempting any executable fallback', async () => {
    const spawnImplementation = vi.fn();
    const error = await runBoundedPowerShellJson(SNAPSHOT_MARKERS, {}, Date.now() + 500,
      spawnImplementation).catch((failure: unknown) => failure);
    expect(getLifecycleDiagnostic(error)).toMatchObject({ reason: 'SNAPSHOT_HELPER_UNAVAILABLE' });
    expect(spawnImplementation).not.toHaveBeenCalled();
  });

  it('diagnoses invalid helper deadline before spawn', async () => {
    const spawnImplementation = vi.fn();
    const error = await runBoundedPowerShellJson(SNAPSHOT_MARKERS, syntheticHelperEnvironment(),
      NaN, spawnImplementation).catch((failure: unknown) => failure);
    expect(getLifecycleDiagnostic(error)).toMatchObject({ reason: 'SNAPSHOT_DEADLINE_INVALID' });
    expect(spawnImplementation).not.toHaveBeenCalled();
  });
  it('omits optional undefined fields and fixes enum and schema cardinality', () => {
    const record = createLifecycleDiagnostic({ stage: 'RESULT_VALIDATION', reason: undefined,
      directSpawnAttempted: true, originalErrorMasked: false, elapsedMs: 0 });
    expect(JSON.parse(serializeLifecycleDiagnostic(record))).toEqual({
      stage: 'RESULT_VALIDATION', directSpawnAttempted: true, originalErrorMasked: false, elapsedMs: 0,
    });
    expect(Object.isFrozen(record)).toBe(true);
    expect(DIAGNOSTIC_STAGES).toHaveLength(10);
    expect(DIAGNOSTIC_REASONS).toHaveLength(26);
  });

  it('keeps synthetic failures handled and removes invocation listeners and timers', async () => {
    const unhandled: unknown[] = [];
    const listener = (value: unknown) => unhandled.push(value);
    process.on('unhandledRejection', listener);
    try {
      const test = scenario({ output: 'not-json' });
      await test.execution;
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      for (const emitter of [test.child, test.stdout, test.stderr]) {
        expect(emitter.listenerCount('data')).toBe(0);
        expect(emitter.listenerCount('end')).toBe(0);
        expect(emitter.listenerCount('close')).toBe(0);
      }
      expect(test.kills()).toBe(0);
    } finally { process.off('unhandledRejection', listener); }
  });
});
