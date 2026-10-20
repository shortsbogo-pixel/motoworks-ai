'use client';

import type { AuditLogRecord } from '@/components/app-shell';
import type { ReviewDocument } from '@/lib/domain';
import { EmptyState, PanelTitle, StatusBadge } from './common';

export function AuditView({
  documents,
  auditLogs,
}: {
  documents: ReviewDocument[];
  auditLogs: AuditLogRecord[];
}) {
  const isDbLive = auditLogs.length > 0;
  const changedDocs = documents.filter(
    (d) =>
      d.status !== 'pending' ||
      d.fields.some((f) => f.correctedValue !== undefined),
  );

  return (
    <section className="panel overflow-hidden">
      <PanelTitle
        eyebrow={isDbLive ? 'DB 영구 감사 이력' : '세션 변경 로그'}
        title={`수정·승인 및 권한 변경 근거 (${isDbLive ? `${auditLogs.length}건 DB 영구 보존됨` : `${changedDocs.length}건`})`}
      />
      {isDbLive ? (
        <div className="divide-y divide-slate-800/80">
          {auditLogs.map((log) => (
            <div
              key={log.id}
              className="grid gap-3 p-5 sm:grid-cols-[200px_1fr_auto] bg-slate-900/20 hover:bg-slate-900/50 transition"
            >
              <div>
                <p className="font-mono text-xs font-bold text-emerald-400">{log.id.slice(0, 16)}...</p>
                <p className="text-xs text-slate-400 font-mono">
                  {new Date(log.createdAt).toLocaleString('ko-KR')}
                </p>
                <p className="text-xs font-semibold text-slate-300">{log.shopName}</p>
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <p className="text-sm font-bold text-slate-100">{log.action}</p>
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-mono text-slate-300">
                    {log.entityType} #{log.entityId.slice(0, 8)}
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-400">
                  수행자: <strong className="text-slate-200">{log.actorName}</strong>
                </p>
                {Boolean(log.detail) && (
                  <pre className="mt-2 max-h-24 overflow-auto rounded-lg bg-slate-950/90 border border-slate-800/80 p-2 text-[11px] text-emerald-400/90 font-mono">
                    {typeof log.detail === 'string' ? log.detail : JSON.stringify(log.detail, null, 2)}
                  </pre>
                )}
              </div>
              <div>
                <StatusBadge
                  label={log.action.includes('approve') ? '승인' : log.action.includes('status') ? '권한변경' : '수정/작업'}
                  tone={log.action.includes('approve') ? 'green' : 'amber'}
                />
              </div>
            </div>
          ))}
        </div>
      ) : changedDocs.length ? (
        <div className="divide-y divide-slate-800/80">
          {changedDocs.map((d) => (
            <div
              key={d.id}
              className="grid gap-3 p-5 sm:grid-cols-[180px_1fr_auto] bg-slate-900/20 hover:bg-slate-900/50 transition"
            >
              <div>
                <p className="font-mono text-xs font-bold text-emerald-400">{d.id}</p>
                <p className="text-xs text-slate-400">세션 기록</p>
              </div>
              <div>
                <p className="text-sm font-bold text-slate-100">
                  {d.status === 'approved'
                    ? '검수 승인'
                    : d.status === 'rejected'
                      ? '문서 반려'
                      : '필드 수정'}
                </p>
                <p className="text-xs text-slate-400">
                  원본값과 최종값을 분리 보존 · {d.shopName}
                </p>
              </div>
              <StatusBadge
                label={
                  d.status === 'approved'
                    ? '승인'
                    : d.status === 'rejected'
                      ? '반려'
                      : '수정 중'
                }
                tone={d.status === 'approved' ? 'green' : 'amber'}
              />
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title="아직 변경 이력이 없습니다"
          text="검수 화면에서 값을 수정하거나 승인하면 DB 감사 로그 테이블에 영구 보존됩니다."
        />
      )}
    </section>
  );
}
