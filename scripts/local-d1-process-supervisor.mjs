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

export const DIAGNOSTIC_STAGES = Object.freeze([
  'BASELINE_SNAPSHOT', 'DIRECT_SPAWN', 'INITIAL_SNAPSHOT', 'IDENTITY_REGISTRATION',
  'DIRECT_LIFECYCLE', 'FINAL_SNAPSHOT', 'RESULT_VALIDATION',
  'CLEANUP_IDENTITY_SNAPSHOT', 'CLEANUP_CLOSE', 'CLEANUP_FINAL_SNAPSHOT',
]);
export const DIAGNOSTIC_REASONS = Object.freeze([
  'SNAPSHOT_HELPER_UNAVAILABLE', 'SNAPSHOT_DEADLINE_INVALID', 'SNAPSHOT_HELPER_SPAWN_FAILED',
  'SNAPSHOT_HELPER_NONZERO_EXIT', 'SNAPSHOT_HELPER_TIMED_OUT', 'SNAPSHOT_HELPER_CLOSE_UNOBSERVED',
  'SNAPSHOT_INVALID', 'SNAPSHOT_FAILED', 'DIRECT_HANDLE_STOP_FAILED',
  'DIRECT_CHILD_CLOSE_UNOBSERVED', 'DIRECT_CHILD_STREAMS_OPEN', 'DIRECT_HANDLE_UNAVAILABLE',
  'ROOT_IDENTITY_NOT_OBSERVED', 'ROOT_IDENTITY_UNAVAILABLE', 'ROOT_IDENTITY_CHANGED',
  'ROOT_TERMINATION_UNCONFIRMED', 'DESCENDANT_OWNERSHIP_UNCERTAIN',
  'NEW_MARKED_PROCESS_OBSERVED', 'NEW_PROCESS_FAMILY_OBSERVED',
  'RECORDED_ROOT_REMAINING', 'OWNED_DESCENDANT_REMAINING', 'PROTECTED_IDENTITY_IN_REGISTRY',
  'CLEANUP_DEADLINE_EXCEEDED', 'ORIGINAL_ERROR_MASKED',
  'DIRECT_CHILD_PROCESS_ERROR', 'DIRECT_CHILD_STREAM_ERROR',
]);
const DIAGNOSTIC_BOOLEANS = Object.freeze([
  'directSpawnAttempted', 'directHandleOwned', 'exitObserved', 'closeObserved',
  'stdoutEnded', 'stderrEnded', 'deadlineExceeded', 'originalErrorMasked',
]);
const DIAGNOSTIC_COUNTS = Object.freeze([
  'uncertainDescendantCount', 'remainingOwnedDescendantCount', 'newRelevantProcessCount', 'elapsedMs',
]);
const DIAGNOSTIC_FIELDS = Object.freeze([
  'stage', 'reason', 'cleanupStage', 'cleanupReason', ...DIAGNOSTIC_BOOLEANS, ...DIAGNOSTIC_COUNTS,
]);
const diagnosticByError = new WeakMap();
const CLEANUP_REASON_PRIORITY = Object.freeze({
  SNAPSHOT_HELPER_CLOSE_UNOBSERVED: 3,
  DIRECT_CHILD_CLOSE_UNOBSERVED: 3,
  CLEANUP_DEADLINE_EXCEEDED: 3,
  OWNED_DESCENDANT_REMAINING: 3,
  DESCENDANT_OWNERSHIP_UNCERTAIN: 3,
  ROOT_TERMINATION_UNCONFIRMED: 3,
  ROOT_IDENTITY_CHANGED: 2,
  ROOT_IDENTITY_UNAVAILABLE: 2,
  DIRECT_HANDLE_UNAVAILABLE: 2,
  DIRECT_HANDLE_STOP_FAILED: 2,
  PROTECTED_IDENTITY_IN_REGISTRY: 2,
  SNAPSHOT_HELPER_UNAVAILABLE: 1,
  SNAPSHOT_DEADLINE_INVALID: 1,
  SNAPSHOT_HELPER_SPAWN_FAILED: 1,
  SNAPSHOT_HELPER_NONZERO_EXIT: 1,
  SNAPSHOT_HELPER_TIMED_OUT: 1,
  SNAPSHOT_FAILED: 1,
  SNAPSHOT_INVALID: 1,
  DIRECT_CHILD_PROCESS_ERROR: 1,
  DIRECT_CHILD_STREAM_ERROR: 1,
  DIRECT_CHILD_STREAMS_OPEN: 1,
  ROOT_IDENTITY_NOT_OBSERVED: 1,
  RECORDED_ROOT_REMAINING: 1,
  NEW_MARKED_PROCESS_OBSERVED: 1,
  NEW_PROCESS_FAMILY_OBSERVED: 1,
  ORIGINAL_ERROR_MASKED: 1,
});

export function createLifecycleDiagnostic(input) {
  const invalid = () => { throw new LocalD1ProcessError(ERROR_CODES.QUERY_RESULT_INVALID); };
  if (!input || typeof input !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) invalid();
  const output = {};
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !DIAGNOSTIC_FIELDS.includes(key)) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !('value' in descriptor)) invalid();
    const value = descriptor.value;
    // Optional undefined fields are always omitted, never coerced or stringified.
    if (value === undefined) continue;
    if (key === 'stage' || key === 'cleanupStage') {
      if (!DIAGNOSTIC_STAGES.includes(value)) invalid();
    } else if (key === 'reason' || key === 'cleanupReason') {
      if (!DIAGNOSTIC_REASONS.includes(value)) invalid();
    } else if (DIAGNOSTIC_BOOLEANS.includes(key)) {
      if (typeof value !== 'boolean') invalid();
    } else if (!Number.isSafeInteger(value) || value < 0) invalid();
    output[key] = value;
  }
  if (!output.stage) invalid();
  return Object.freeze(output);
}

export function serializeLifecycleDiagnostic(input) {
  return JSON.stringify(createLifecycleDiagnostic(input));
}

export function getLifecycleDiagnostic(error) {
  return error && typeof error === 'object' ? diagnosticByError.get(error) : undefined;
}

function combineDiagnostic(base, updates) {
  const fields = {};
  for (const key of DIAGNOSTIC_FIELDS) {
    if (base && Object.hasOwn(base, key)) fields[key] = base[key];
    if (updates && Object.hasOwn(updates, key)) fields[key] = updates[key];
  }
  return createLifecycleDiagnostic(fields);
}

function cleanupDetails(diagnostic) {
  if (!diagnostic) return undefined;
  return diagnostic.cleanupReason
    ? { stage: diagnostic.cleanupStage, reason: diagnostic.cleanupReason }
    : diagnostic.reason ? { stage: diagnostic.stage, reason: diagnostic.reason } : undefined;
}

export function chooseCleanup(first, candidate) {
  if (!candidate) return first;
  if (!first) return candidate;
  return CLEANUP_REASON_PRIORITY[candidate.reason] > CLEANUP_REASON_PRIORITY[first.reason]
    ? candidate : first;
}

function createDiagnosticContext(deadlineAt) {
  const startedAt = Date.now();
  let stage = 'BASELINE_SNAPSHOT';
  let lifecycleState;
  const state = { directSpawnAttempted: false, directHandleOwned: false,
    exitObserved: false, closeObserved: false, stdoutEnded: false, stderrEnded: false };
  return {
    track(values) { lifecycleState = values; },
    currentStage: () => stage,
    stage(next) {
      if (!DIAGNOSTIC_STAGES.includes(next)) throw new LocalD1ProcessError(ERROR_CODES.QUERY_RESULT_INVALID);
      stage = next;
    },
    attachAt(error, sourceStage, reason, counts) {
      const previous = stage;
      this.stage(sourceStage);
      try { return this.attach(error, reason, counts); }
      finally { stage = previous; }
    },
    errorAt(sourceStage, code, reason, counts) {
      return this.attachAt(new LocalD1ProcessError(code), sourceStage, reason, counts);
    },
    update(values) {
      for (const key of DIAGNOSTIC_BOOLEANS) {
        if (Object.hasOwn(values, key)) state[key] = values[key];
      }
    },
    attach(error, reason, counts) {
      if (getLifecycleDiagnostic(error)) return error;
      if (lifecycleState) this.update(lifecycleState);
      let record = createLifecycleDiagnostic({
        stage, reason, directSpawnAttempted: state.directSpawnAttempted,
        directHandleOwned: state.directHandleOwned, exitObserved: state.exitObserved,
        closeObserved: state.closeObserved, stdoutEnded: state.stdoutEnded, stderrEnded: state.stderrEnded,
        deadlineExceeded: deadlineAt !== undefined && Date.now() >= deadlineAt,
        originalErrorMasked: false, elapsedMs: Math.max(0, Date.now() - startedAt),
      });
      if (counts) record = combineDiagnostic(record, counts);
      diagnosticByError.set(error, record);
      return error;
    },
    error(code, reason, counts) {
      return this.attach(new LocalD1ProcessError(code), reason, counts);
    },
    masked(original, cleanup, publicError) {
      const first = getLifecycleDiagnostic(original);
      const last = getLifecycleDiagnostic(cleanup);
      if (first && last) {
        const existingCleanup = first.cleanupReason
          ? { stage: first.cleanupStage, reason: first.cleanupReason } : undefined;
        const selected = chooseCleanup(existingCleanup, cleanupDetails(last));
        const latestLifecycle = {};
        for (const key of DIAGNOSTIC_BOOLEANS) {
          if (key !== 'originalErrorMasked' && Object.hasOwn(last, key)) latestLifecycle[key] = last[key];
        }
        for (const key of DIAGNOSTIC_COUNTS) {
          if (key !== 'elapsedMs' && Object.hasOwn(last, key)) latestLifecycle[key] = last[key];
        }
        diagnosticByError.set(publicError, combineDiagnostic(first, {
          ...latestLifecycle,
          cleanupStage: selected?.stage, cleanupReason: selected?.reason,
          originalErrorMasked: true,
          deadlineExceeded: Boolean(first.deadlineExceeded || last.deadlineExceeded),
          elapsedMs: Math.max(first.elapsedMs ?? 0, last.elapsedMs ?? 0),
        }));
      }
      else this.attach(publicError, 'ORIGINAL_ERROR_MASKED');
      return publicError;
    },
    refresh(error) {
      const record = getLifecycleDiagnostic(error);
      if (!record) return error;
      if (lifecycleState) this.update(lifecycleState);
      diagnosticByError.set(error, combineDiagnostic(record, {
        directSpawnAttempted: state.directSpawnAttempted,
        directHandleOwned: state.directHandleOwned,
        exitObserved: state.exitObserved,
        closeObserved: state.closeObserved,
        stdoutEnded: state.stdoutEnded,
        stderrEnded: state.stderrEnded,
        deadlineExceeded: Boolean(record.deadlineExceeded ||
          (deadlineAt !== undefined && Date.now() >= deadlineAt)),
        elapsedMs: Math.max(record.elapsedMs ?? 0, Date.now() - startedAt),
      }));
      return error;
    },
  };
}

function createFirstObservedFailureRecorder() {
  let primary;
  return Object.freeze({
    record(error) {
      const diagnostic = getLifecycleDiagnostic(error);
      const code = error instanceof LocalD1ProcessError && Object.values(ERROR_CODES).includes(error.code)
        ? error.code : undefined;
      if (!primary && diagnostic && code) primary = Object.freeze({ code, diagnostic });
      return error;
    },
    get: () => primary,
  });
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

const SNAPSHOT_MARKER_ENVIRONMENT = Object.freeze([
  'MOTOWORKS_SNAPSHOT_REPO_MARKER_B64',
  'MOTOWORKS_SNAPSHOT_STATE_MARKER_B64',
]);
const SNAPSHOT_CLEANUP_CONTRACT = Object.freeze([
  Object.freeze({ id: 'REMOVE_REPO', kind: 'remove', markerIndex: 0 }),
  Object.freeze({ id: 'REMOVE_STATE', kind: 'remove', markerIndex: 1 }),
  Object.freeze({ id: 'VERIFY_REPO', kind: 'verify', markerIndex: 0 }),
  Object.freeze({ id: 'VERIFY_STATE', kind: 'verify', markerIndex: 1 }),
  Object.freeze({ id: 'AGGREGATE_FAILURE', kind: 'aggregate' }),
  Object.freeze({ id: 'DECODE', kind: 'decode' }),
  Object.freeze({ id: 'CIM', kind: 'cim' }),
]);
const MAX_SNAPSHOT_MARKER_BYTES = 4_096;
const MAX_SNAPSHOT_MARKER_BASE64_LENGTH = 5_464;
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function invalidSnapshotTransport() {
  return new LocalD1ProcessError(ERROR_CODES.QUERY_RESULT_INVALID);
}

function assertValidSnapshotMarker(value) {
  if (typeof value !== 'string' || value.length === 0) throw invalidSnapshotTransport();
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) throw invalidSnapshotTransport();
      index += 1;
      continue;
    }
    if (code >= 0xDC00 && code <= 0xDFFF) throw invalidSnapshotTransport();
    if (code <= 0x1F || (code >= 0x7F && code <= 0x9F) || code === 0x2028 || code === 0x2029) {
      throw invalidSnapshotTransport();
    }
  }
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length === 0 || bytes.length > MAX_SNAPSHOT_MARKER_BYTES) throw invalidSnapshotTransport();
  return bytes;
}

/** @param {unknown} encoded */
export function decodeSnapshotMarkerTransport(encoded) {
  if (typeof encoded !== 'string' || encoded.length === 0 ||
      encoded.length > MAX_SNAPSHOT_MARKER_BASE64_LENGTH || encoded.length % 4 !== 0 ||
      !CANONICAL_BASE64.test(encoded)) throw invalidSnapshotTransport();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_SNAPSHOT_MARKER_BYTES ||
      bytes.toString('base64') !== encoded) throw invalidSnapshotTransport();
  let value;
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw invalidSnapshotTransport(); }
  const validated = assertValidSnapshotMarker(value);
  if (!validated.equals(bytes)) throw invalidSnapshotTransport();
  return value;
}

function encodeSnapshotMarkerTransport(value) {
  const encoded = assertValidSnapshotMarker(value).toString('base64');
  if (decodeSnapshotMarkerTransport(encoded) !== value) throw invalidSnapshotTransport();
  return encoded;
}

/** Returns the immutable execution order used by both the renderer and synthetic evaluator. */
export function snapshotCleanupContractOperationIds() {
  return Object.freeze(SNAPSHOT_CLEANUP_CONTRACT.map((operation) => operation.id));
}

/**
 * Evaluates the production-owned cleanup contract against a synthetic adapter.
 * This is not connected to the supervisor CLI and cannot change the rendered source.
 * @param {{ remove: (name: string) => void, read: (name: string) => unknown,
 *   aggregate: (failed: boolean) => void, decode: () => void, cim: () => void }} adapter
 */
export function evaluateSnapshotCleanupContract(adapter) {
  if (!adapter || typeof adapter.remove !== 'function' || typeof adapter.read !== 'function' ||
      typeof adapter.aggregate !== 'function' || typeof adapter.decode !== 'function' ||
      typeof adapter.cim !== 'function') {
    throw invalidSnapshotTransport();
  }
  let failed = false;
  for (const operation of SNAPSHOT_CLEANUP_CONTRACT) {
    if (operation.kind === 'remove') {
      try { adapter.remove(SNAPSHOT_MARKER_ENVIRONMENT[operation.markerIndex]); }
      catch { failed = true; }
      continue;
    }
    if (operation.kind === 'verify') {
      try {
        const value = adapter.read(SNAPSHOT_MARKER_ENVIRONMENT[operation.markerIndex]);
        if (value !== undefined && value !== null) failed = true;
      } catch { failed = true; }
      continue;
    }
    if (operation.kind === 'aggregate') {
      try { adapter.aggregate(failed); }
      catch { throw invalidSnapshotTransport(); }
      if (failed) throw invalidSnapshotTransport();
      continue;
    }
    try {
      if (operation.kind === 'decode') adapter.decode();
      else if (operation.kind === 'cim') adapter.cim();
      else throw invalidSnapshotTransport();
    } catch {
      throw invalidSnapshotTransport();
    }
  }
}

function scrubSnapshotMarkerEnvironment(environment) {
  for (const markerName of SNAPSHOT_MARKER_ENVIRONMENT) {
    for (const existingName of Object.keys(environment)) {
      if (existingName.toUpperCase() === markerName.toUpperCase()) delete environment[existingName];
    }
  }
  for (const markerName of SNAPSHOT_MARKER_ENVIRONMENT) {
    if (Object.keys(environment).some((existingName) =>
      existingName.toUpperCase() === markerName.toUpperCase())) throw invalidSnapshotTransport();
  }
}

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

/**
 * @param {unknown} markers
 * @param {Record<string, string>} environment
 * @param {...unknown} unexpected
 * @returns {{ args: readonly string[], environment: Readonly<Record<string, string>> }}
 */
export function createSnapshotHelperTransport(markers, environment = createRestrictedEnvironment(),
  ...unexpected) {
  if (!Array.isArray(markers) || markers.length !== 2 || unexpected.length !== 0 ||
      !environment || typeof environment !== 'object') throw invalidSnapshotTransport();
  const helperEnvironment = {};
  for (const [name, value] of Object.entries(environment)) {
    if (typeof value === 'string') helperEnvironment[name] = value;
  }
  scrubSnapshotMarkerEnvironment(helperEnvironment);
  for (let index = 0; index < SNAPSHOT_MARKER_ENVIRONMENT.length; index += 1) {
    helperEnvironment[SNAPSHOT_MARKER_ENVIRONMENT[index]] = encodeSnapshotMarkerTransport(markers[index]);
  }
  const source = renderSnapshotCleanupPowerShellSource();
  validateSnapshotCleanupPowerShellSource(source);
  const encodedCommand = Buffer.from(source, 'utf16le').toString('base64');
  return Object.freeze({
    args: Object.freeze(['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand]),
    environment: Object.freeze(helperEnvironment),
  });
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

export function runBoundedPowerShellJson(markers, environment, deadlineAt,
  spawnImplementation = spawn, diagnostic = createDiagnosticContext(deadlineAt),
  firstObserved = createFirstObservedFailureRecorder(), snapshotStage = diagnostic.currentStage()) {
  return new Promise((resolve, reject) => {
    const failure = (code, reason) => firstObserved.record(
      diagnostic.errorAt(snapshotStage, code, reason));
    const cleanupFailure = (reason) => firstObserved.record(
      diagnostic.errorAt('CLEANUP_CLOSE', ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, reason));
    const executable = safePowerShellPath(environment);
    const available = deadlineAt - Date.now();
    if (!executable || !Number.isFinite(deadlineAt) || available <= 0) {
      reject(failure(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
        !executable ? 'SNAPSHOT_HELPER_UNAVAILABLE' : 'SNAPSHOT_DEADLINE_INVALID'));
      return;
    }
    let transport;
    try { transport = createSnapshotHelperTransport(markers, environment); }
    catch {
      reject(failure(ERROR_CODES.QUERY_RESULT_INVALID, 'SNAPSHOT_INVALID'));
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
      child = spawnImplementation(executable, transport.args, {
        shell: false, windowsHide: true, detached: false, stdio: ['ignore', 'pipe', 'pipe'],
        env: transport.environment,
      });
    } catch {
      reject(failure(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'SNAPSHOT_HELPER_SPAWN_FAILED'));
      return;
    }
    const stdout = createCapture(256 * 1024);
    const stderr = createCapture(16 * 1024);
    const onStdout = (chunk) => stdout.write(chunk);
    const onStderr = (chunk) => stderr.write(chunk);
    function rememberFailure(code = ERROR_CODES.QUERY_RESULT_INVALID, reason = 'SNAPSHOT_FAILED') {
      if (!primaryFailure) primaryFailure = failure(code, reason);
      requestStop();
    }
    function onStreamError() { rememberFailure(); }
    function onError() { rememberFailure(ERROR_CODES.CHILD_SPAWN_FAILED, 'SNAPSHOT_HELPER_SPAWN_FAILED'); }
    function onExit(code, signal) {
      helperState.exitObserved = true;
      helperState.exitCode = code;
      helperState.signalCode = signal;
    }
    function onStdoutEnd() { helperState.stdoutEnded = true; }
    function onStderrEnd() { helperState.stderrEnded = true; }
    function stopFailure() {
      const cleanup = cleanupFailure('DIRECT_HANDLE_STOP_FAILED');
      primaryFailure = primaryFailure ? diagnostic.masked(primaryFailure, cleanup,
        new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE)) : cleanup;
    }
    function onClose(code, signal) {
      helperState.closeObserved = true;
      helperState.closeCode = code;
      helperState.closeSignal = signal;
      if (primaryFailure) return finish(primaryFailure);
      if (timedOut || code !== 0) return finish(failure(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
        timedOut ? 'SNAPSHOT_HELPER_TIMED_OUT' : 'SNAPSHOT_HELPER_NONZERO_EXIT'));
      try { finish(undefined, JSON.parse(stdout.value())); }
      catch { finish(failure(ERROR_CODES.QUERY_RESULT_INVALID, 'SNAPSHOT_INVALID')); }
    }
    function requestStop() {
      if (settled || helperState.closeObserved || timers.stop === null) return;
      if (timers.stop) clearTimeout(timers.stop);
      timers.stop = null;
      timedOut = timedOut || !primaryFailure;
      try { child.kill('SIGTERM'); }
      catch { stopFailure(); }
      if (settled || helperState.closeObserved) return;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        finish(cleanupFailure('CLEANUP_DEADLINE_EXCEEDED'));
        return;
      }
      timers.force = setTimeout(() => {
        if (!settled && !helperState.closeObserved) {
          try { child.kill('SIGKILL'); }
          catch { stopFailure(); }
        }
      }, Math.max(1, Math.floor(remaining / 2)));
      timers.deadline = setTimeout(() => {
        if (!helperState.closeObserved) finish(cleanupFailure('SNAPSHOT_HELPER_CLOSE_UNOBSERVED'));
      }, remaining);
    }
    function finish(error, value) {
      if (settled) return;
      if (error && primaryFailure && error !== primaryFailure) {
        error = diagnostic.masked(primaryFailure, error,
          new LocalD1ProcessError(error.code));
      }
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

const SNAPSHOT_CONTRACT_BLOCK_PREFIX = '# MOTOWORKS-SNAPSHOT-CONTRACT';
const SNAPSHOT_SCRIPT_PREAMBLE = String.raw`$ErrorActionPreference = 'Stop'
$repositoryEnvironmentName = 'MOTOWORKS_SNAPSHOT_REPO_MARKER_B64'
$canonicalEnvironmentName = 'MOTOWORKS_SNAPSHOT_STATE_MARKER_B64'
$repositoryEncoded = $null
$canonicalEncoded = $null
$markerTransportFailed = $false
try { $repositoryEncoded = [Environment]::GetEnvironmentVariable($repositoryEnvironmentName, 'Process') }
catch { $markerTransportFailed = $true }
try { $canonicalEncoded = [Environment]::GetEnvironmentVariable($canonicalEnvironmentName, 'Process') }
catch { $markerTransportFailed = $true }`;

/** @param {{ id: string, kind: string, markerIndex?: number }} operation */
function renderSnapshotCleanupOperation(operation) {
  switch (operation.id) {
    case 'REMOVE_REPO':
      return String.raw`try { [Environment]::SetEnvironmentVariable($repositoryEnvironmentName, $null, 'Process') }
catch { $markerTransportFailed = $true }`;
    case 'REMOVE_STATE':
      return String.raw`try { [Environment]::SetEnvironmentVariable($canonicalEnvironmentName, $null, 'Process') }
catch { $markerTransportFailed = $true }`;
    case 'VERIFY_REPO':
      return String.raw`try {
  if ($null -ne [Environment]::GetEnvironmentVariable($repositoryEnvironmentName, 'Process')) {
    $markerTransportFailed = $true
  }
}
catch { $markerTransportFailed = $true }`;
    case 'VERIFY_STATE':
      return String.raw`try {
  if ($null -ne [Environment]::GetEnvironmentVariable($canonicalEnvironmentName, 'Process')) {
    $markerTransportFailed = $true
  }
}
catch { $markerTransportFailed = $true }`;
    case 'AGGREGATE_FAILURE':
      return String.raw`if ($markerTransportFailed) {
  throw 'Snapshot marker cleanup failed.'
}
function ConvertFrom-SnapshotMarker {
  param([string]$Encoded)
  if ([string]::IsNullOrEmpty($Encoded) -or $Encoded.Length -gt 5464 -or
      ($Encoded.Length % 4) -ne 0 -or
      $Encoded -cnotmatch '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$') {
    throw 'Snapshot marker transport invalid.'
  }
  try { $bytes = [Convert]::FromBase64String($Encoded) }
  catch { throw 'Snapshot marker transport invalid.' }
  if ($bytes.Length -eq 0 -or $bytes.Length -gt 4096 -or
      [Convert]::ToBase64String($bytes) -cne $Encoded) {
    throw 'Snapshot marker transport invalid.'
  }
  $utf8 = [System.Text.UTF8Encoding]::new($false, $true)
  try { $value = $utf8.GetString($bytes) }
  catch { throw 'Snapshot marker transport invalid.' }
  if ([string]::IsNullOrEmpty($value)) { throw 'Snapshot marker transport invalid.' }
  foreach ($character in $value.ToCharArray()) {
    $code = [int]$character
    if ($code -le 0x1f -or ($code -ge 0x7f -and $code -le 0x9f) -or
        $code -eq 0x2028 -or $code -eq 0x2029) {
      throw 'Snapshot marker transport invalid.'
    }
  }
  if ([Convert]::ToBase64String($utf8.GetBytes($value)) -cne $Encoded) {
    throw 'Snapshot marker transport invalid.'
  }
  return $value
}`;
    case 'DECODE':
      return String.raw`$repositoryMarker = ConvertFrom-SnapshotMarker $repositoryEncoded
$canonicalMarker = ConvertFrom-SnapshotMarker $canonicalEncoded`;
    case 'CIM':
      return String.raw`$rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parentPid = [int]$_.ParentProcessId
    startedAt = ([datetime]$_.CreationDate).ToUniversalTime().ToString('o')
    processName = [string]$_.Name
    repositoryMatch = [bool]($_.CommandLine -and $_.CommandLine.Contains($repositoryMarker))
    canonicalMatch = [bool]($_.CommandLine -and $_.CommandLine.Contains($canonicalMarker))
  }
})
ConvertTo-Json -Compress -Depth 3 -InputObject @($rows)`;
    default:
      throw invalidSnapshotTransport();
  }
}

function renderSnapshotContractBlock(operation) {
  return `${SNAPSHOT_CONTRACT_BLOCK_PREFIX}:${operation.id}:BEGIN\n${renderSnapshotCleanupOperation(operation)}\n` +
    `${SNAPSHOT_CONTRACT_BLOCK_PREFIX}:${operation.id}:END`;
}

export function renderSnapshotCleanupPowerShellSource() {
  return `${SNAPSHOT_SCRIPT_PREAMBLE}\n${SNAPSHOT_CLEANUP_CONTRACT.map(renderSnapshotContractBlock).join('\n')}\n`;
}

export function validateSnapshotCleanupPowerShellSource(source) {
  if (typeof source !== 'string') throw invalidSnapshotTransport();
  const blockPattern = /^# MOTOWORKS-SNAPSHOT-CONTRACT:([A-Z_]+):BEGIN\n([\s\S]*?)\n# MOTOWORKS-SNAPSHOT-CONTRACT:\1:END$/gm;
  const observed = [];
  let match;
  while ((match = blockPattern.exec(source)) !== null) {
    const operation = SNAPSHOT_CLEANUP_CONTRACT[observed.length];
    if (!operation || match[1] !== operation.id || match[2] !== renderSnapshotCleanupOperation(operation)) {
      throw invalidSnapshotTransport();
    }
    observed.push(match[1]);
  }
  if (observed.length !== SNAPSHOT_CLEANUP_CONTRACT.length ||
      source !== renderSnapshotCleanupPowerShellSource()) throw invalidSnapshotTransport();
  return Object.freeze(observed);
}

export function createWindowsProcessObserver({ environment = createRestrictedEnvironment(), repositoryMarker = '', canonicalMarker = '' } = {}) {
  return {
    async snapshot(deadlineAt, diagnostic, firstObserved, snapshotStage) {
      if (process.platform !== 'win32') return [];
      const rows = await runBoundedPowerShellJson(
        [repositoryMarker, canonicalMarker], environment, deadlineAt, spawn, diagnostic,
        firstObserved, snapshotStage);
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

function finalSnapshotIsSafe({ baseline, finalSnapshot, registry, diagnostic }) {
  const reject = (reason, counts) => {
    if (diagnostic) throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, reason, counts);
    return false;
  };
  if (!validateCompleteSnapshot(baseline) || !validateCompleteSnapshot(finalSnapshot)) return reject('SNAPSHOT_INVALID');
  const baselineKeys = new Set(baseline.map(identityKey));
  const recorded = registry ? registry.identities() : [];
  const recordedPids = new Set(recorded.map((identity) => identity.pid));
  const processFamily = /^(?:node|workerd|powershell|pwsh|cmd)(?:\.exe)?$/i;
  const newProcesses = finalSnapshot.filter((row) => !baselineKeys.has(identityKey(row)));
  const relevant = newProcesses.filter((row) => recordedPids.has(row.pid) || recordedPids.has(row.parentPid) ||
    row.repositoryMatch || row.canonicalMatch || processFamily.test(row.processName));
  if (relevant.length > 0) {
    const matching = registry ? registry.remaining(finalSnapshot) : [];
    const descendants = matching.filter((identity) => !identity.directRoot);
    const counts = { newRelevantProcessCount: relevant.length,
      remainingOwnedDescendantCount: descendants.length };
    if (matching.some((identity) => identity.directRoot)) return reject('RECORDED_ROOT_REMAINING', counts);
    if (descendants.length) return reject('OWNED_DESCENDANT_REMAINING', counts);
    if (relevant.some((row) => recordedPids.has(row.pid) || recordedPids.has(row.parentPid))) {
      return reject('DESCENDANT_OWNERSHIP_UNCERTAIN', {
        uncertainDescendantCount: relevant.filter((row) => recordedPids.has(row.pid) || recordedPids.has(row.parentPid)).length,
        newRelevantProcessCount: relevant.length,
      });
    }
    return reject(relevant.some((row) => row.repositoryMatch || row.canonicalMatch) ?
      'NEW_MARKED_PROCESS_OBSERVED' : 'NEW_PROCESS_FAMILY_OBSERVED', counts);
  }
  if (!registry) return true;
  const observation = registry.observe(finalSnapshot);
  if (observation.uncertain) return reject('DESCENDANT_OWNERSHIP_UNCERTAIN', {
    uncertainDescendantCount: observation.uncertainCount,
  });
  const remaining = registry.remaining(finalSnapshot);
  if (remaining.length) return reject(remaining.some((identity) => identity.directRoot) ?
    'RECORDED_ROOT_REMAINING' : 'OWNED_DESCENDANT_REMAINING', {
      remainingOwnedDescendantCount: remaining.filter((identity) => !identity.directRoot).length,
    });
  return true;
}

export function createIdentityRegistry({ rootPid, snapshot, observedAt = Date.now(), diagnostic = null }) {
  const rows = snapshot.filter(validIdentity);
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const root = byPid.get(rootPid);
  if (!root) throw diagnostic ? diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'ROOT_IDENTITY_NOT_OBSERVED') :
    new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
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
      const uncertainKeys = new Set();
      for (const identity of identities.values()) {
        const current = nextByPid.get(identity.pid);
        if (current?.startedAt === identity.startedAt) identity.lastObservedAt = at;
        if (current && current.startedAt !== identity.startedAt) { uncertain = true; uncertainKeys.add(identityKey(current)); }
      }
      let discovered = true;
      while (discovered) {
        discovered = false;
        for (const row of nextRows) {
          if ([...identities.values()].some((item) => item.pid === row.pid && item.startedAt === row.startedAt)) continue;
          const parents = [...identities.values()].filter((item) => item.pid === row.parentPid);
          if (parents.length === 1) {
            const currentParent = nextByPid.get(parents[0].pid);
            if (!currentParent || currentParent.startedAt !== parents[0].startedAt) { uncertain = true; uncertainKeys.add(identityKey(row)); continue; }
            add(row, currentParent);
            discovered = true;
          } else if (parents.length > 0) { uncertain = true; uncertainKeys.add(identityKey(row)); }
        }
      }
      return Object.defineProperty({ uncertain }, 'uncertainCount', { value: uncertainKeys.size });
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

async function takeSnapshot(observer, deadlineAt, diagnostic, firstObserved, failureCode) {
  const boundedDeadline = deadlineAt ?? Date.now() + 2_000;
  const snapshotStage = diagnostic.currentStage();
  const recordTimeout = () => {
    const error = diagnostic.errorAt(snapshotStage, ERROR_CODES.QUERY_TIMEOUT,
      'CLEANUP_DEADLINE_EXCEEDED');
    firstObserved?.record(error);
    return error;
  };
  if (boundedDeadline <= Date.now()) throw recordTimeout();
  // Let a bounded snapshot helper report its own terminal lifecycle before the
  // enclosing deadline wins the same timer race. This stays inside the single
  // absolute deadline and does not add a post-deadline grace period.
  const observerDeadline = boundedDeadline - 1;
  if (observerDeadline <= Date.now()) throw recordTimeout();
  let pending;
  try {
    pending = Promise.resolve(observer.snapshot(observerDeadline, diagnostic,
      firstObserved, snapshotStage));
  } catch (error) {
    pending = Promise.reject(error);
  }
  const observed = pending.catch((error) => {
    if (firstObserved) {
      const observedError = getLifecycleDiagnostic(error) ? error :
        diagnostic.errorAt(snapshotStage, failureCode, 'SNAPSHOT_FAILED');
      firstObserved.record(observedError);
    }
    throw error;
  });
  try { return await withDeadline(observed, boundedDeadline); }
  catch (error) {
    if (error?.code === ERROR_CODES.QUERY_TIMEOUT && !getLifecycleDiagnostic(error)) {
      throw recordTimeout();
    }
    throw error;
  }
}

export async function cleanupOwnedInvocation({ child, registry, observer, deadlineAt, baseline,
  childLifecycle = createDirectChildLifecycle(child), diagnostic = createDiagnosticContext(deadlineAt),
  firstObserved = createFirstObservedFailureRecorder(), failureCode = ERROR_CODES.QUERY_RESULT_INVALID }) {
  diagnostic.track(childLifecycle.state);
  diagnostic.update({ directSpawnAttempted: true, directHandleOwned: Boolean(child) });
  diagnostic.stage('CLEANUP_IDENTITY_SNAPSHOT');
  if (!child || typeof child.kill !== 'function') throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'DIRECT_HANDLE_UNAVAILABLE');
  const rootIdentity = registry.identities().find((identity) => identity.directRoot);
  if (!rootIdentity || remainingMillis(deadlineAt) <= 0) {
    throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
      !rootIdentity ? 'ROOT_IDENTITY_UNAVAILABLE' : 'CLEANUP_DEADLINE_EXCEEDED');
  }
  let identitySnapshot;
  try { identitySnapshot = await takeSnapshot(observer, deadlineAt, diagnostic, firstObserved, failureCode); }
  catch (error) {
    const publicError = new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
    const detail = getLifecycleDiagnostic(error);
    if (detail) diagnosticByError.set(publicError, detail);
    throw diagnostic.attach(publicError, Date.now() >= deadlineAt ? 'CLEANUP_DEADLINE_EXCEEDED' : 'SNAPSHOT_FAILED');
  }
  const currentRoot = identitySnapshot.filter(validIdentity).find((row) => row.pid === rootIdentity.pid);
  if (currentRoot && currentRoot.startedAt !== rootIdentity.startedAt) {
    throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'ROOT_IDENTITY_CHANGED');
  }
  if (!currentRoot && !childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved) {
    throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'ROOT_TERMINATION_UNCONFIRMED');
  }
  const identityObservation = registry.observe(identitySnapshot);
  if (identityObservation.uncertain) throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE,
    'DESCENDANT_OWNERSHIP_UNCERTAIN', { uncertainDescendantCount: identityObservation.uncertainCount });
  diagnostic.stage('CLEANUP_CLOSE');
  if (currentRoot && !childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved) {
    try { child.kill('SIGTERM'); }
    catch { throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'DIRECT_HANDLE_STOP_FAILED'); }
  }
  try { await waitForDirectChildClose(childLifecycle, deadlineAt); }
  catch {
    if (!childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved) {
      try { child.kill('SIGKILL'); }
      catch { throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'DIRECT_HANDLE_STOP_FAILED'); }
    }
    try { await waitForDirectChildClose(childLifecycle, deadlineAt); }
    catch { throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'DIRECT_CHILD_CLOSE_UNOBSERVED'); }
  }
  diagnostic.stage('CLEANUP_FINAL_SNAPSHOT');
  let snapshot;
  try { snapshot = await takeSnapshot(observer, deadlineAt, diagnostic, firstObserved, failureCode); }
  catch (error) {
    const publicError = new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
    const detail = getLifecycleDiagnostic(error);
    if (detail) diagnosticByError.set(publicError, detail);
    throw diagnostic.attach(publicError, Date.now() >= deadlineAt ? 'CLEANUP_DEADLINE_EXCEEDED' : 'SNAPSHOT_FAILED');
  }
  if (!finalSnapshotIsSafe({ baseline, finalSnapshot: snapshot, registry, diagnostic })) {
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
  const diagnostic = createDiagnosticContext(deadlineAt);
  const firstObserved = createFirstObservedFailureRecorder();
  const cleanupReserve = timeoutMs === undefined ? 0 : Math.min(1_000, Math.max(25, Math.floor(timeoutMs / 3)));
  const operationDeadline = deadlineAt === undefined ? undefined : deadlineAt - cleanupReserve;
  let baseline;
  try { baseline = await takeSnapshot(observer, operationDeadline, diagnostic, firstObserved,
    modeCode(mode, 'uncertain')); }
  catch (error) {
    if (error?.code === ERROR_CODES.CHILD_CLEANUP_INCOMPLETE) throw diagnostic.attach(error, 'SNAPSHOT_FAILED');
    const failure = new LocalD1ProcessError(modeCode(mode, error?.code === ERROR_CODES.QUERY_TIMEOUT ? 'timeout' : 'uncertain'));
    const detail = getLifecycleDiagnostic(error);
    if (detail) diagnosticByError.set(failure, detail);
    throw diagnostic.attach(failure, error?.code === ERROR_CODES.QUERY_TIMEOUT ? 'CLEANUP_DEADLINE_EXCEEDED' : 'SNAPSHOT_FAILED');
  }
  if (!validateCompleteSnapshot(baseline)) throw diagnostic.error(modeCode(mode, 'uncertain'), 'SNAPSHOT_INVALID');
  const protectedPids = new Set([process.pid, process.ppid]);
  const byPid = new Map(baseline.map((row) => [row.pid, row]));
  let cursor = byPid.get(process.pid);
  while (cursor && !protectedPids.has(cursor.parentPid)) { protectedPids.add(cursor.parentPid); cursor = byPid.get(cursor.parentPid); }

  const lifecycle = [];
  const stdout = createCapture(captureLimitBytes);
  const stderr = createCapture(captureLimitBytes);
  let child;
  diagnostic.stage('DIRECT_SPAWN');
  diagnostic.update({ directSpawnAttempted: true });
  try {
    child = spawnImplementation(executable, args, { cwd, shell: false, windowsHide: true,
      detached: false, stdio: ['ignore', 'pipe', 'pipe'], env: environment });
  } catch { throw diagnostic.error(ERROR_CODES.CHILD_SPAWN_FAILED, 'DIRECT_HANDLE_UNAVAILABLE'); }
  diagnostic.update({ directHandleOwned: Boolean(child && typeof child.kill === 'function') });
  lifecycle.push(LIFECYCLE.SPAWNED);
  let terminalSettled = false;
  let primaryTerminalError;
  let settleTerminal;
  const terminal = new Promise((resolve) => { settleTerminal = (result) => {
    if (!terminalSettled) { terminalSettled = true; resolve(result); }
  }; });
  const recordTerminalError = (code, reason, kind) => {
    if (!primaryTerminalError) {
      primaryTerminalError = diagnostic.errorAt('DIRECT_LIFECYCLE', code, reason);
      firstObserved.record(primaryTerminalError);
    }
    settleTerminal({ kind, error: primaryTerminalError });
  };
  const childLifecycle = createDirectChildLifecycle(child, {
    onError: () => recordTerminalError(ERROR_CODES.CHILD_SPAWN_FAILED,
      'DIRECT_CHILD_PROCESS_ERROR', 'spawn-error'),
    onExit: (code, signal) => {
      lifecycle.push(LIFECYCLE.EXIT_OBSERVED);
      settleTerminal({ kind: 'exit', code, signal });
    },
  });
  diagnostic.track(childLifecycle.state);
  let outputStarted = false;
  const markOutput = () => { if (!outputStarted) { outputStarted = true; lifecycle.push(LIFECYCLE.OUTPUT_STARTED); } };
  const stdoutStream = attachStream(child?.stdout, stdout, markOutput,
    () => recordTerminalError(modeCode(mode, 'uncertain'),
      'DIRECT_CHILD_STREAM_ERROR', 'stream-error'));
  const stderrStream = attachStream(child?.stderr, stderr, markOutput,
    () => recordTerminalError(modeCode(mode, 'uncertain'),
      'DIRECT_CHILD_STREAM_ERROR', 'stream-error'));
  const disposeChildListeners = () => {
    stdoutStream.dispose();
    stderrStream.dispose();
    childLifecycle.dispose();
  };
  if (!child?.once || !child.stdout || !child.stderr || typeof child.pid !== 'number') {
    recordTerminalError(ERROR_CODES.CHILD_SPAWN_FAILED,
      'DIRECT_CHILD_PROCESS_ERROR', 'spawn-error');
  }
  let registry;
  let originalError;
  try {
    diagnostic.stage('INITIAL_SNAPSHOT');
    const snapshot = await takeSnapshot(observer, operationDeadline, diagnostic, firstObserved,
      modeCode(mode, 'uncertain'));
    if (!validateCompleteSnapshot(snapshot) || typeof child.pid !== 'number') {
      throw diagnostic.error(ERROR_CODES.CHILD_SPAWN_FAILED,
        typeof child.pid !== 'number' ? 'DIRECT_HANDLE_UNAVAILABLE' : 'SNAPSHOT_INVALID');
    }
    diagnostic.stage('IDENTITY_REGISTRATION');
    registry = createIdentityRegistry({ rootPid: child.pid, snapshot, diagnostic });
    if (registry.identities().some((identity) => protectedPids.has(identity.pid) && !identity.directRoot)) {
      throw diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'PROTECTED_IDENTITY_IN_REGISTRY');
    }
    diagnostic.stage('DIRECT_LIFECYCLE');
    const result = await withDeadline(terminal, operationDeadline);
    if (result.kind === 'spawn-error' || result.kind === 'stream-error') throw result.error;
    const streamResults = await withDeadline(Promise.all([
      stdoutStream.promise, stderrStream.promise, childLifecycle.closePromise,
    ]), operationDeadline);
    if (streamResults[0] !== 'end' || streamResults[1] !== 'end') {
      throw diagnostic.error(modeCode(mode, 'uncertain'), 'DIRECT_CHILD_STREAMS_OPEN');
    }
    lifecycle.push(LIFECYCLE.STREAMS_CLOSED);
    diagnostic.stage('FINAL_SNAPSHOT');
    const finalSnapshot = await takeSnapshot(observer, operationDeadline, diagnostic, firstObserved,
      modeCode(mode, 'uncertain'));
    if (!finalSnapshotIsSafe({ baseline, finalSnapshot, registry, diagnostic })) {
      throw new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
    }
    lifecycle.push(LIFECYCLE.DESCENDANTS_CLEAR);
    diagnostic.stage('DIRECT_LIFECYCLE');
    if (result.signal !== null || result.code === null) throw diagnostic.error(modeCode(mode, 'uncertain'));
    if (result.code !== 0) throw diagnostic.error(modeCode(mode, 'nonzero'));
    diagnostic.stage('RESULT_VALIDATION');
    let parsedResult;
    try { parsedResult = parseResult ? parseResult(stdout.value()) : undefined; if (!validateResult(parsedResult)) throw new Error('invalid'); }
    catch { throw diagnostic.error(modeCode(mode, 'invalid')); }
    disposeChildListeners();
    return { lifecycle, result: parsedResult, output: { stdout: stdout.metadata(), stderr: stderr.metadata() } };
  } catch (error) {
    const caughtError = error instanceof LocalD1ProcessError ? error :
      new LocalD1ProcessError(modeCode(mode, 'uncertain'));
    diagnostic.attach(caughtError, error?.code === ERROR_CODES.QUERY_TIMEOUT ?
      (diagnostic.currentStage() !== 'DIRECT_LIFECYCLE' ? 'CLEANUP_DEADLINE_EXCEEDED' :
        !childLifecycle.state.closeObserved ? 'DIRECT_CHILD_CLOSE_UNOBSERVED' :
        (!childLifecycle.state.stdoutEnded || !childLifecycle.state.stderrEnded) ?
          'DIRECT_CHILD_STREAMS_OPEN' : 'CLEANUP_DEADLINE_EXCEEDED') : 'SNAPSHOT_FAILED');
    firstObserved.record(caughtError);
    const primary = firstObserved.get();
    if (primary) {
      originalError = new LocalD1ProcessError(primary.code);
      diagnosticByError.set(originalError, primary.diagnostic);
    } else originalError = caughtError;
    const caughtDiagnostic = getLifecycleDiagnostic(caughtError);
    if (caughtError.code === ERROR_CODES.CHILD_CLEANUP_INCOMPLETE &&
        caughtDiagnostic?.cleanupStage && caughtDiagnostic.cleanupReason) {
      originalError = diagnostic.masked(originalError, caughtError,
        new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
    }
    if (mode === 'apply') {
      if (childLifecycle.state.closeObserved) disposeChildListeners();
      throw originalError.code === ERROR_CODES.APPLY_FAILED ? originalError :
        new LocalD1ProcessError(ERROR_CODES.APPLY_OUTCOME_UNKNOWN);
    }
    if (!registry) {
      diagnostic.stage('CLEANUP_CLOSE');
      const stopUnregisteredHandle = (signal) => {
        try { child.kill(signal); }
        catch {
          // Preserve the pre-existing CLI fallback for a raw stop failure.
          const cleanup = diagnostic.error(ERROR_CODES.MIGRATION_MANIFEST_INVALID, 'DIRECT_HANDLE_STOP_FAILED');
          throw diagnostic.masked(originalError, cleanup,
            new LocalD1ProcessError(ERROR_CODES.MIGRATION_MANIFEST_INVALID));
        }
      };
      if (!childLifecycle.state.closeObserved && !childLifecycle.state.exitObserved &&
          typeof child?.kill === 'function') stopUnregisteredHandle('SIGTERM');
      try { if (child && !childLifecycle.state.closeObserved) {
        await waitForDirectChildClose(childLifecycle, deadlineAt);
      } }
      catch {
        if (typeof child?.kill === 'function' && !childLifecycle.state.closeObserved &&
            !childLifecycle.state.exitObserved) stopUnregisteredHandle('SIGKILL');
        try { if (child && !childLifecycle.state.closeObserved) {
          await waitForDirectChildClose(childLifecycle, deadlineAt);
        } } catch {}
      }
      let finalSnapshot;
      diagnostic.stage('CLEANUP_FINAL_SNAPSHOT');
      try { finalSnapshot = await takeSnapshot(observer, deadlineAt, diagnostic, firstObserved,
        modeCode(mode, 'uncertain')); }
      catch (error) {
        disposeChildListeners();
        const cleanup = error instanceof LocalD1ProcessError ? error : new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
        diagnostic.attach(cleanup, Date.now() >= deadlineAt ? 'CLEANUP_DEADLINE_EXCEEDED' : 'SNAPSHOT_FAILED');
        throw diagnostic.masked(originalError, cleanup, new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
      }
      try { finalSnapshotIsSafe({ baseline, finalSnapshot, diagnostic }); }
      catch (cleanup) {
        disposeChildListeners();
        throw diagnostic.masked(originalError, cleanup, new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
      }
      if (!childLifecycle.state.closeObserved) {
        diagnostic.stage('CLEANUP_CLOSE');
        const cleanup = diagnostic.error(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE, 'DIRECT_CHILD_CLOSE_UNOBSERVED');
        disposeChildListeners();
        throw diagnostic.masked(originalError, cleanup, new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
      }
      disposeChildListeners();
      throw diagnostic.refresh(originalError);
    }
    try { await cleanupOwnedInvocation({ child, registry, observer, deadlineAt, baseline,
      childLifecycle, diagnostic, firstObserved, failureCode: modeCode(mode, 'uncertain') }); }
    catch (error) {
      const cleanup = error instanceof LocalD1ProcessError ? error : new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE);
      diagnostic.attach(cleanup, 'SNAPSHOT_FAILED');
      disposeChildListeners();
      throw diagnostic.masked(originalError, cleanup, new LocalD1ProcessError(ERROR_CODES.CHILD_CLEANUP_INCOMPLETE));
    }
    disposeChildListeners();
    throw diagnostic.refresh(originalError);
  }
}
