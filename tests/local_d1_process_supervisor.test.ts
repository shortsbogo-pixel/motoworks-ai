import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import {
  ERROR_CODES,
  LIFECYCLE,
  assertLocalWranglerArgs,
  cleanupOwnedInvocation,
  createDirectChildLifecycle,
  createIdentityRegistry,
  createRestrictedEnvironment,
  runBoundedPowerShellJson,
  superviseProcess,
  waitForDirectChildClose,
} from '../scripts/local-d1-process-supervisor.mjs';

const token = `motoworks-h11-${process.pid}`;
const childDirectory = fs.mkdtempSync(path.join(os.tmpdir(), `${token}-`));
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
      const result = runBoundedPowerShellJson('fixed', [], createRestrictedEnvironment(),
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
    const result = runBoundedPowerShellJson('fixed', [], createRestrictedEnvironment(),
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
    const result = runBoundedPowerShellJson('fixed', [], createRestrictedEnvironment(),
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
    const result = runBoundedPowerShellJson('fixed', [], createRestrictedEnvironment(),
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
