import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const ERROR_CODES = Object.freeze({
  LOCAL_TARGET_REJECTED: 'LOCAL_TARGET_REJECTED',
  MIGRATION_MANIFEST_INVALID: 'MIGRATION_MANIFEST_INVALID',
  CHILD_SPAWN_FAILED: 'CHILD_SPAWN_FAILED',
  QUERY_TIMEOUT: 'QUERY_TIMEOUT',
  QUERY_RESULT_INVALID: 'QUERY_RESULT_INVALID',
  CHILD_CLEANUP_INCOMPLETE: 'CHILD_CLEANUP_INCOMPLETE',
  PREFLIGHT_NOT_EMPTY: 'PREFLIGHT_NOT_EMPTY',
  APPLY_FAILED: 'APPLY_FAILED',
  APPLY_OUTCOME_UNKNOWN: 'APPLY_OUTCOME_UNKNOWN',
  POST_VERIFY_FAILED: 'POST_VERIFY_FAILED',
  APPLY_STATE_INVALID: 'APPLY_STATE_INVALID',
});

export const LIFECYCLE = Object.freeze({
  SPAWNED: 'SPAWNED', OUTPUT_STARTED: 'OUTPUT_STARTED', EXIT_OBSERVED: 'EXIT_OBSERVED',
  STREAMS_CLOSED: 'STREAMS_CLOSED', DESCENDANTS_CLEAR: 'DESCENDANTS_CLEAR',
});

export class LocalD1ProcessError extends Error {
  constructor(code, message = 'Local D1 process failed') {
    super(message);
    this.name = 'LocalD1ProcessError';
    this.code = code;
  }
}

function ignoreLateEmitterError() {
  // Intentionally empty. The supervised helper has already emitted close and settled.
}

function installTerminalErrorSink(emitter) {
  emitter?.on?.('error', ignoreLateEmitterError);
}

const ENVIRONMENT_ALLOWLIST = [
  'PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles',
  'ProgramFiles(x86)', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
];

export function createRestrictedEnvironment(source = process.env) {
  const environment = {};
  for (const name of ENVIRONMENT_ALLOWLIST) {
    if (typeof source[name] === 'string') environment[name] = source[name];
  }
  return {
    ...environment,
    CI: 'true',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_HIDE_BANNER: 'true',
    WRANGLER_WRITE_LOGS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
  };
}

/** @param {string[]} args */
export function assertLocalWranglerArgs(args, { mode, target, expectedQuery }) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string') ||
      args.some((arg) => ['--remote', '--preview', '--env', '-e'].includes(arg))) {
    throw new LocalD1ProcessError(ERROR_CODES.LOCAL_TARGET_REJECTED);
  }
  const applyShape = [target.wranglerBin, 'd1', 'migrations', 'apply', target.databaseName,
    '--local', '--config', target.configPath, '--persist-to', target.persistenceRoot];
  const queryShape = expectedQuery ? [target.wranglerBin, 'd1', 'execute', target.databaseName,
    '--local', '--config', target.configPath, '--persist-to', target.persistenceRoot,
    '--command', expectedQuery.sql, '--json'] : [];
  const expected = mode === 'apply' ? applyShape : queryShape;
  if (expected.length === 0 || JSON.stringify(args) !== JSON.stringify(expected) ||
      (mode !== 'apply' && !/^[A-Z][A-Z0-9_]*$/.test(expectedQuery.id))) {
    throw new LocalD1ProcessError(ERROR_CODES.LOCAL_TARGET_REJECTED);
  }
}

function createCapture(limit) {
  const chunks = [];
  let capturedBytes = 0;
  let totalBytes = 0;
  return {
    write(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (capturedBytes < limit) {
        const kept = buffer.subarray(0, limit - capturedBytes);
        chunks.push(kept);
        capturedBytes += kept.length;
      }
    },
    value: () => Buffer.concat(chunks).toString('utf8'),
    metadata: () => ({ totalBytes, truncated: totalBytes > limit }),
  };
}

function attachStream(stream, capture, onOutput, onFailure) {
  if (!stream?.on || !stream?.once) {
    return { promise: Promise.resolve('missing'), dispose() {} };
  }
  let dispose = () => {};
  const promise = new Promise((resolve) => {
    let settled = false;
    const onData = (chunk) => { onOutput(); capture.write(chunk); };
    const onError = () => { onFailure(); finish('error'); };
    const onEnd = () => finish('end');
    function finish(result) {
      if (settled) return;
      settled = true;
      stream.removeListener('data', onData);
      stream.removeListener('error', onError);
      stream.removeListener('end', onEnd);
      resolve(result);
    }
    dispose = () => finish('disposed');
    stream.on('data', onData);
    stream.once('error', onError);
    stream.once('end', onEnd);
  });
  return { promise, dispose };
}

function safePowerShellPath(environment) {
  const systemRoot = environment.SystemRoot ?? environment.WINDIR;
  if (!systemRoot) return undefined;
  const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(executable) ? executable : undefined;
}

export function runBoundedPowerShellJson(script, arguments_, environment, deadlineAt,
  spawnImplementation = spawn) {
  return new Promise((resolve, reject) => {
    const executable = safePowerShellPath(environment);
    const available = deadlineAt - Date.now();
    if (!executable || !Number.isFinite(deadlineAt) || available <= 0) {
      reject(new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
      return;
    }
    let settled = false;
    let timedOut = false;
    let primaryFailure;
    const helperState = {
      exitObserved: false, exitCode: null, signalCode: null,
      stdoutEnded: false, stderrEnded: false,
      closeObserved: false, closeCode: null, closeSignal: null,
    };
    const timers = { stop: undefined, force: undefined, deadline: undefined };
    let child;
    try {
      child = spawnImplementation(executable,
        ['-NoProfile', '-NonInteractive', '-Command', script, ...arguments_], {
        shell: false, windowsHide: true, detached: false, stdio: ['ignore', 'pipe', 'pipe'],
        env: environment,
      });
    } catch {
      reject(new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
      return;
    }
    const stdout = createCapture(256 * 1024);
    const stderr = createCapture(16 * 1024);
    const onStdout = (chunk) => stdout.write(chunk);
    const onStderr = (chunk) => stderr.write(chunk);
    function rememberFailure(code = ERROR_CODES.QUERY_RESULT_INVALID) {
      if (!primaryFailure) primaryFailure = new LocalD1ProcessError(code);
      requestStop();
    }
    function onStreamError() { rememberFailure(); }
    function onError() { rememberFailure(ERROR_CODES.CHILD_SPAWN_FAILED); }
    function onExit(code, signal) {
      helperState.exitObserved = true;
      helperState.exitCode = code;
      helperState.signalCode = signal;
    }
    function onStdoutEnd() { helperState.stdoutEnded = true; }
    function onStderrEnd() { helperState.stderrEnded = true; }
    function onClose(code, signal) {
      helperState.closeObserved = true;
      helperState.closeCode = code;
      helperState.closeSignal = signal;
      if (primaryFailure) return finish(primaryFailure);
      if (timedOut || code !== 0) return finish(new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
      try { finish(undefined, JSON.parse(stdout.value())); }
      catch { finish(new LocalD1ProcessError(ERROR_CODES.QUERY_RESULT_INVALID)); }
    }
    function requestStop() {
      if (settled || helperState.closeObserved || timers.stop === null) return;
      if (timers.stop) clearTimeout(timers.stop);
      timers.stop = null;
      timedOut = timedOut || !primaryFailure;
      try { child.kill('SIGTERM'); }
      catch { primaryFailure = new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE); }
      if (settled || helperState.closeObserved) return;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        finish(new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
        return;
      }
      timers.force = setTimeout(() => {
        if (!settled && !helperState.closeObserved) {
          try { child.kill('SIGKILL'); }
          catch { primaryFailure = new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE); }
        }
      }, Math.max(1, Math.floor(remaining / 2)));
      timers.deadline = setTimeout(() => {
        if (!helperState.closeObserved) finish(new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
      }, remaining);
    }
    function finish(error, value) {
      if (settled) return;
      settled = true;
      if (timers.stop) clearTimeout(timers.stop);
      if (timers.force) clearTimeout(timers.force);
      if (timers.deadline) clearTimeout(timers.deadline);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      child.removeListener('close', onClose);
      child.stdout?.removeListener('data', onStdout);
      child.stdout?.removeListener('error', onStreamError);
      child.stdout?.removeListener('end', onStdoutEnd);
      child.stderr?.removeListener('data', onStderr);
      child.stderr?.removeListener('error', onStreamError);
      child.stderr?.removeListener('end', onStderrEnd);
      if (helperState.closeObserved) {
        installTerminalErrorSink(child);
        installTerminalErrorSink(child.stdout);
        installTerminalErrorSink(child.stderr);
      }
      if (error) reject(error);
      else resolve(value);
    }
    child.once('error', onError);
    child.once('exit', onExit);
    child.once('close', onClose);
    child.stdout?.on('data', onStdout);
    child.stdout?.on('error', onStreamError);
    child.stdout?.once('end', onStdoutEnd);
    child.stderr?.on('data', onStderr);
    child.stderr?.on('error', onStreamError);
    child.stderr?.once('end', onStderrEnd);
    const cleanupReserve = Math.min(500, Math.max(25, Math.floor(available / 3)));
    const stopAfter = Math.max(1, available - cleanupReserve);
    timers.stop = setTimeout(requestStop, stopAfter);
  });
}

const PROCESS_SNAPSHOT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$repositoryMarker = $args[0]
$canonicalMarker = $args[1]
$rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parentPid = [int]$_.ParentProcessId
    startedAt = ([datetime]$_.CreationDate).ToUniversalTime().ToString('o')
    processName = [string]$_.Name
    repositoryMatch = [bool]($_.CommandLine -and $_.CommandLine.Contains($repositoryMarker))
    canonicalMatch = [bool]($_.CommandLine -and $_.CommandLine.Contains($canonicalMarker))
  }
})
ConvertTo-Json -Compress -Depth 3 -InputObject @($rows)
`;

export function createWindowsProcessObserver({ environment = createRestrictedEnvironment(), repositoryMarker = '', canonicalMarker = '' } = {}) {
  return {
    async snapshot(deadlineAt) {
      if (process.platform !== 'win32') return [];
      const rows = await runBoundedPowerShellJson(PROCESS_SNAPSHOT_SCRIPT,
        [repositoryMarker, canonicalMarker], environment, deadlineAt);
      return Array.isArray(rows) ? rows : rows ? [rows] : [];
    },
  };
}

function validIdentity(row) {
  return row && Number.isInteger(row.pid) && Number.isInteger(row.parentPid) &&
    typeof row.startedAt === 'string' && row.startedAt.length > 0 &&
    typeof row.processName === 'string' && typeof row.repositoryMatch === 'boolean' &&
    typeof row.canonicalMatch === 'boolean';
}

function identityKey(row) {
  return `${row.pid}:${row.startedAt}`;
}

function validateCompleteSnapshot(snapshot) {
  return Array.isArray(snapshot) && snapshot.length > 0 && snapshot.every(validIdentity) &&
    snapshot.some((row) => row.pid === process.pid);
}

function finalSnapshotIsSafe({ baseline, finalSnapshot, registry }) {
  if (!validateCompleteSnapshot(baseline) || !validateCompleteSnapshot(finalSnapshot)) return false;
  const baselineKeys = new Set(baseline.map(identityKey));
  const recorded = registry ? registry.identities() : [];
  const recordedPids = new Set(recorded.map((identity) => identity.pid));
  const processFamily = /^(?:node|workerd|powershell|pwsh|cmd)(?:\.exe)?$/i;
  const newProcesses = finalSnapshot.filter((row) => !baselineKeys.has(identityKey(row)));
  if (newProcesses.some((row) => recordedPids.has(row.pid) || recordedPids.has(row.parentPid) ||
      row.repositoryMatch || row.canonicalMatch || processFamily.test(row.processName))) return false;
  if (!registry) return true;
  const observation = registry.observe(finalSnapshot);
  return !observation.uncertain && registry.remaining(finalSnapshot).length === 0;
}

export function createIdentityRegistry({ rootPid, snapshot, observedAt = Date.now() }) {
  const rows = snapshot.filter(validIdentity);
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const root = byPid.get(rootPid);
  if (!root) throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  const identities = new Map();
  const add = (row, parent) => identities.set(`${row.pid}:${row.startedAt}`, {
    pid: row.pid,
    startedAt: row.startedAt,
    parentPid: row.parentPid,
    parentStartedAt: parent?.startedAt ?? null,
    firstObservedAt: observedAt,
    lastObservedAt: observedAt,
    directRoot: row.pid === rootPid,
  });
  add(root, byPid.get(root.parentPid));
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if ([...identities.values()].some((item) => item.pid === row.pid && item.startedAt === row.startedAt)) continue;
      const parent = [...identities.values()].find((item) => item.pid === row.parentPid);
      if (parent) { add(row, byPid.get(row.parentPid) ?? parent); changed = true; }
    }
  }
  return {
    observe(nextSnapshot, at = Date.now()) {
      const nextRows = nextSnapshot.filter(validIdentity);
      const nextByPid = new Map(nextRows.map((row) => [row.pid, row]));
      let uncertain = false;
      for (const identity of identities.values()) {
        const current = nextByPid.get(identity.pid);
        if (current?.startedAt === identity.startedAt) identity.lastObservedAt = at;
        if (current && current.startedAt !== identity.startedAt) uncertain = true;
      }
      let discovered = true;
      while (discovered) {
        discovered = false;
        for (const row of nextRows) {
          if ([...identities.values()].some((item) => item.pid === row.pid && item.startedAt === row.startedAt)) continue;
          const parents = [...identities.values()].filter((item) => item.pid === row.parentPid);
          if (parents.length === 1) {
            const currentParent = nextByPid.get(parents[0].pid);
            if (!currentParent || currentParent.startedAt !== parents[0].startedAt) { uncertain = true; continue; }
            add(row, currentParent);
            discovered = true;
          } else if (parents.length > 0) uncertain = true;
        }
      }
      return { uncertain };
    },
    remaining(nextSnapshot) {
      const nextByPid = new Map(nextSnapshot.filter(validIdentity).map((row) => [row.pid, row]));
      return [...identities.values()].filter((identity) =>
        nextByPid.get(identity.pid)?.startedAt === identity.startedAt);
    },
    identities: () => [...identities.values()].map((identity) => ({ ...identity })),
  };
}

function modeCode(mode, reason) {
  if (mode === 'apply') return reason === 'nonzero' ? ERROR_CODES.APPLY_FAILED : ERROR_CODES.APPLY_OUTCOME_UNKNOWN;
  if (mode === 'verify') return ERROR_CODES.POST_VERIFY_FAILED;
  return reason === 'timeout' ? ERROR_CODES.QUERY_TIMEOUT : ERROR_CODES.QUERY_RESULT_INVALID;
}

function remainingMillis(deadlineAt, ceiling = 2_000) {
  if (deadlineAt === undefined) return ceiling;
  return Math.max(0, Math.min(ceiling, deadlineAt - Date.now()));
}

async function withDeadline(promise, deadlineAt) {
  if (deadlineAt === undefined) return await promise;
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new LocalD1ProcessError(ERROR_CODES.QUERY_TIMEOUT);
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new LocalD1ProcessError(ERROR_CODES.QUERY_TIMEOUT)), remaining);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export function createDirectChildLifecycle(child, { onError = () => {}, onExit = () => {} } = {}) {
  const state = {
    exitObserved: false, exitCode: null, signalCode: null,
    stdoutEnded: false, stderrEnded: false,
    closeObserved: false, closeCode: null, closeSignal: null,
  };
  let settleClose;
  const closePromise = new Promise((resolve) => { settleClose = resolve; });
  const listeners = {
    error: () => onError(),
    exit: (code, signal) => {
      state.exitObserved = true;
      state.exitCode = code;
      state.signalCode = signal;
      onExit(code, signal);
    },
    close: (code, signal) => {
      state.closeObserved = true;
      state.closeCode = code;
      state.closeSignal = signal;
      settleClose();
    },
    stdoutEnd: () => { state.stdoutEnded = true; },
    stderrEnd: () => { state.stderrEnded = true; },
  };
  child?.once?.('error', listeners.error);
  child?.once?.('exit', listeners.exit);
  child?.once?.('close', listeners.close);
  child?.stdout?.once?.('end', listeners.stdoutEnd);
  child?.stderr?.once?.('end', listeners.stderrEnd);
  return {
    state,
    closePromise,
    dispose() {
      child?.removeListener?.('error', listeners.error);
      child?.removeListener?.('exit', listeners.exit);
      child?.removeListener?.('close', listeners.close);
      child?.stdout?.removeListener?.('end', listeners.stdoutEnd);
      child?.stderr?.removeListener?.('end', listeners.stderrEnd);
    },
  };
}

export async function waitForDirectChildClose(childLifecycle, deadlineAt) {
  if (childLifecycle.state.closeObserved) return;
  try { await withDeadline(childLifecycle.closePromise, deadlineAt); }
  catch { throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE); }
  if (!childLifecycle.state.closeObserved) {
    throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  }
}

async function takeSnapshot(observer, deadlineAt) {
  const boundedDeadline = deadlineAt ?? Date.now() + 2_000;
  if (boundedDeadline <= Date.now()) throw new LocalD1ProcessError(ERROR_CODES.QUERY_TIMEOUT);
  return withDeadline(observer.snapshot(boundedDeadline), boundedDeadline);
}

export async function cleanupOwnedInvocation({ child, registry, observer, deadlineAt, baseline,
  childLifecycle = createDirectChildLifecycle(child) }) {
  if (!child || typeof child.kill !== 'function') throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  const rootIdentity = registry.identities().find((identity) => identity.directRoot);
  if (!rootIdentity || remainingMillis(deadlineAt) <= 0) {
    throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  }
  let identitySnapshot;
  try { identitySnapshot = await takeSnapshot(observer, deadlineAt); }
  catch { throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE); }
  const currentRoot = identitySnapshot.filter(validIdentity).find((row) => row.pid === rootIdentity.pid);
  if (currentRoot && currentRoot.startedAt !== rootIdentity.startedAt) {
    throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  }
  if (!currentRoot && !childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved) {
    throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  }
  const identityObservation = registry.observe(identitySnapshot);
  if (identityObservation.uncertain) throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  if (currentRoot && !childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved) child.kill('SIGTERM');
  try { await waitForDirectChildClose(childLifecycle, deadlineAt); }
  catch {
    if (!childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved) child.kill('SIGKILL');
    try { await waitForDirectChildClose(childLifecycle, deadlineAt); }
    catch { throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE); }
  }
  let snapshot;
  try { snapshot = await takeSnapshot(observer, deadlineAt); }
  catch { throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE); }
  if (!finalSnapshotIsSafe({ baseline, finalSnapshot: snapshot, registry })) {
    throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
  }
}

export async function superviseProcess({
  executable, args, cwd, mode, timeoutMs, captureLimitBytes = 256 * 1024,
  parseResult, validateResult = () => true, environment = createRestrictedEnvironment(),
  spawnImplementation = spawn, observer = createWindowsProcessObserver({ environment,
    repositoryMarker: cwd, canonicalMarker: path.join(cwd, '.wrangler/local-dev/state') }),
}) {
  if (typeof executable !== 'string' || !Array.isArray(args) || typeof cwd !== 'string' ||
      !['query', 'apply', 'verify'].includes(mode) || (mode === 'apply' && timeoutMs !== undefined) ||
      (mode !== 'apply' && (!Number.isInteger(timeoutMs) || timeoutMs <= 0))) {
    throw new LocalD1ProcessError(ERROR_CODES.LOCAL_TARGET_REJECTED);
  }
  const deadlineAt = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  const cleanupReserve = timeoutMs === undefined ? 0 : Math.min(1_000, Math.max(25, Math.floor(timeoutMs / 3)));
  const operationDeadline = deadlineAt === undefined ? undefined : deadlineAt - cleanupReserve;
  let baseline;
  try { baseline = await takeSnapshot(observer, operationDeadline); }
  catch (error) {
    if (error?.code === ERROR_CODES.CHILD_CLEANUP_INCOMPLETE) throw error;
    throw new LocalD1ProcessError(modeCode(mode, error?.code === ERROR_CODES.QUERY_TIMEOUT ? 'timeout' : 'uncertain'));
  }
  if (!validateCompleteSnapshot(baseline)) throw new LocalD1ProcessError(modeCode(mode, 'uncertain'));
  const protectedPids = new Set([process.pid, process.ppid]);
  const byPid = new Map(baseline.map((row) => [row.pid, row]));
  let cursor = byPid.get(process.pid);
  while (cursor && !protectedPids.has(cursor.parentPid)) { protectedPids.add(cursor.parentPid); cursor = byPid.get(cursor.parentPid); }

  const lifecycle = [];
  const stdout = createCapture(captureLimitBytes);
  const stderr = createCapture(captureLimitBytes);
  let child;
  try {
    child = spawnImplementation(executable, args, { cwd, shell: false, windowsHide: true,
      detached: false, stdio: ['ignore', 'pipe', 'pipe'], env: environment });
  } catch { throw new LocalD1ProcessError(ERROR_CODES.CHILD_SPAWN_FAILED); }
  lifecycle.push(LIFECYCLE.SPAWNED);
  let terminalSettled = false;
  let settleTerminal;
  const terminal = new Promise((resolve) => { settleTerminal = (result) => {
    if (!terminalSettled) { terminalSettled = true; resolve(result); }
  }; });
  const childLifecycle = createDirectChildLifecycle(child, {
    onError: () => settleTerminal({ kind: 'spawn-error' }),
    onExit: (code, signal) => {
      lifecycle.push(LIFECYCLE.EXIT_OBSERVED);
      settleTerminal({ kind: 'exit', code, signal });
    },
  });
  let outputStarted = false;
  const markOutput = () => { if (!outputStarted) { outputStarted = true; lifecycle.push(LIFECYCLE.OUTPUT_STARTED); } };
  const stdoutStream = attachStream(child?.stdout, stdout, markOutput,
    () => settleTerminal({ kind: 'stream-error' }));
  const stderrStream = attachStream(child?.stderr, stderr, markOutput,
    () => settleTerminal({ kind: 'stream-error' }));
  const disposeChildListeners = () => {
    stdoutStream.dispose();
    stderrStream.dispose();
    childLifecycle.dispose();
  };
  if (!child?.once || !child.stdout || !child.stderr || typeof child.pid !== 'number') {
    settleTerminal({ kind: 'spawn-error' });
  }
  let registry;
  let originalError;
  try {
    const snapshot = await takeSnapshot(observer, operationDeadline);
    if (!validateCompleteSnapshot(snapshot) || typeof child.pid !== 'number') {
      throw new LocalD1ProcessError(ERROR_CODES.CHILD_SPAWN_FAILED);
    }
    registry = createIdentityRegistry({ rootPid: child.pid, snapshot });
    if (registry.identities().some((identity) => protectedPids.has(identity.pid) && !identity.directRoot)) {
      throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
    }
    const result = await withDeadline(terminal, operationDeadline);
    if (result.kind === 'spawn-error') throw new LocalD1ProcessError(ERROR_CODES.CHILD_SPAWN_FAILED);
    if (result.kind === 'stream-error') throw new LocalD1ProcessError(modeCode(mode, 'uncertain'));
    const streamResults = await withDeadline(Promise.all([
      stdoutStream.promise, stderrStream.promise, childLifecycle.closePromise,
    ]), operationDeadline);
    if (streamResults[0] !== 'end' || streamResults[1] !== 'end') {
      throw new LocalD1ProcessError(modeCode(mode, 'uncertain'));
    }
    lifecycle.push(LIFECYCLE.STREAMS_CLOSED);
    const finalSnapshot = await takeSnapshot(observer, operationDeadline);
    if (!finalSnapshotIsSafe({ baseline, finalSnapshot, registry })) {
      throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
    }
    lifecycle.push(LIFECYCLE.DESCENDANTS_CLEAR);
    if (result.signal !== null || result.code === null) throw new LocalD1ProcessError(modeCode(mode, 'uncertain'));
    if (result.code !== 0) throw new LocalD1ProcessError(modeCode(mode, 'nonzero'));
    let parsedResult;
    try { parsedResult = parseResult ? parseResult(stdout.value()) : undefined; if (!validateResult(parsedResult)) throw new Error('invalid'); }
    catch { throw new LocalD1ProcessError(modeCode(mode, 'invalid')); }
    disposeChildListeners();
    return { lifecycle, result: parsedResult, output: { stdout: stdout.metadata(), stderr: stderr.metadata() } };
  } catch (error) {
    originalError = error instanceof LocalD1ProcessError ? error :
      new LocalD1ProcessError(modeCode(mode, 'uncertain'));
    if (mode === 'apply') {
      if (childLifecycle.state.closeObserved) disposeChildListeners();
      throw originalError.code === ERROR_CODES.APPLY_FAILED ? originalError :
        new LocalD1ProcessError(ERROR_CODES.APPLY_OUTCOME_UNKNOWN);
    }
    if (!registry) {
      if (!childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved &&
          typeof child?.kill === 'function') child.kill('SIGTERM');
      try { if (child && !childLifecycle.state.closeObserved) {
        await waitForDirectChildClose(childLifecycle, deadlineAt);
      } }
      catch {
        if (typeof child?.kill === 'function' && !childLifecycle.state.closeObserved &&
            !childLifecycle.state.exitObserved) child.kill('SIGKILL');
        try { if (child && !childLifecycle.state.closeObserved) {
          await waitForDirectChildClose(childLifecycle, deadlineAt);
        } } catch {}
      }
      let finalSnapshot;
      try { finalSnapshot = await takeSnapshot(observer, deadlineAt); }
      catch {
        disposeChildListeners();
        throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
      }
      if (!finalSnapshotIsSafe({ baseline, finalSnapshot })) {
        disposeChildListeners();
        throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
      }
      if (!childLifecycle.state.closeObserved) {
        disposeChildListeners();
        throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
      }
      disposeChildListeners();
      throw originalError;
    }
    try { await cleanupOwnedInvocation({ child, registry, observer, deadlineAt, baseline, childLifecycle }); }
    catch {
      disposeChildListeners();
      throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
    }
    disposeChildListeners();
    throw originalError;
  }
}
