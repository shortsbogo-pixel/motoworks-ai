'use client';

import { ChangeEvent, useRef, useState } from 'react';
import { CloudUpload, FileDown, FileSpreadsheet } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import type { DashboardStats } from '@/components/app-shell';
import type { ReviewDocument } from '@/lib/domain';
import { InfoRow, won } from './common';

export function ExcelView({
  documents,
  stats,
  setNotice,
  onRefresh,
}: {
  documents: ReviewDocument[];
  stats: DashboardStats | null;
  setNotice: (value: string) => void;
  onRefresh?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isCommitting, setIsCommitting] = useState(false);
  const [commitResult, setCommitResult] = useState<{
    insertedCount: number;
    skippedCount: number;
    errorCount: number;
  } | null>(null);
  const [result, setResult] = useState<{
    sheetNames: string[];
    missingSheets: string[];
    orderCount: number;
    revenue: number;
  } | null>(null);

  const onImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setSelectedFile(file);
    setCommitResult(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('mode', 'preview');
      const res = await fetch('/api/excel', {
        method: 'POST',
        body: form,
      });
      if (res.ok) {
        const payload = (await res.json()) as Record<string, unknown>;
        const struct = (payload.structure || payload) as {
          sheetNames?: string[];
          missingSheets?: string[];
          orderCount?: number;
          revenue?: number;
        };
        setResult({
          sheetNames: Array.isArray(struct.sheetNames) ? struct.sheetNames : [],
          missingSheets: Array.isArray(struct.missingSheets) ? struct.missingSheets : [],
          orderCount: typeof struct.orderCount === 'number' ? struct.orderCount : 0,
          revenue: typeof struct.revenue === 'number' ? struct.revenue : 0,
        });
        setNotice(
          `${file.name} 서버 구조 검사를 완료했습니다 (${(struct.sheetNames || []).length}개 시트 검증, ${struct.orderCount ?? 0}건). 아래 [DB 저장/적재 확정] 버튼을 누르면 실제 DB에 반영됩니다.`,
        );
      } else {
        const { inspectLegacyWorkbook } = await import('@/lib/excel');
        setResult(inspectLegacyWorkbook(await file.arrayBuffer()));
        setNotice(
          `${file.name} 구조 검사를 완료했습니다. 가져오기는 아직 실행하지 않았습니다.`,
        );
      }
    } catch {
      setNotice('엑셀을 읽지 못했습니다. 파일 형식과 암호 설정을 확인하세요.');
    }
  };

  const handleCommit = async () => {
    if (!selectedFile) return;
    setIsCommitting(true);
    try {
      const form = new FormData();
      form.append('file', selectedFile);
      form.append('mode', 'commit');
      const res = await fetch('/api/excel', {
        method: 'POST',
        body: form,
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (res.ok) {
        const inserted = Number(data.insertedCount) || 0;
        const skipped = Number(data.skippedCount) || 0;
        const errors = Number(data.errorCount) || 0;
        setCommitResult({ insertedCount: inserted, skippedCount: skipped, errorCount: errors });
        setNotice(
          `DB 적재 완료: 신규 ${inserted}건 등록, 중복 ${skipped}건 건너뜀${errors > 0 ? `, 오류 ${errors}건` : ''}.`,
        );
        if (onRefresh) onRefresh();
      } else {
        setNotice(String(data.error || '엑셀 DB 적재 중 오류가 발생했습니다.'));
      }
    } catch {
      setNotice('엑셀 DB 적재 통신에 실패했습니다.');
    } finally {
      setIsCommitting(false);
    }
  };

  const handleExport = async () => {
    try {
      const link = document.createElement('a');
      link.href = '/api/excel';
      link.download = `motoworks_export_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setNotice('DB 승인 데이터 5개 시트(정비내역, 정비항목, 고객목록, 렌트리스, 기준정보) 엑셀 내보내기를 완료했습니다.');
    } catch {
      const { downloadLegacyWorkbook } = await import('@/lib/excel');
      downloadLegacyWorkbook(documents);
    }
  };

  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <section className="panel p-5 sm:p-7">
        <div className="grid h-12 w-12 place-items-center rounded-xl bg-[#e3f6f1] text-[#0c725f]">
          <FileSpreadsheet />
        </div>
        <h2 className="mt-5 text-xl font-extrabold">기존 엑셀 가져오기</h2>
        <p className="mt-2 text-sm leading-6 text-[#657a75]">
          원본을 덮어쓰지 않고 시트 구조·건수·매출을 먼저 검사한 뒤 안전하게 DB에 적재합니다.
        </p>
        <input
          aria-label="기존 엑셀 선택"
          ref={inputRef}
          type="file"
          accept=".xlsx,.xls"
          className="hidden"
          onChange={onImport}
        />
        <Button
          className="mt-6 w-full rounded-xl bg-[#0d6d5d]"
          onClick={() => inputRef.current?.click()}
        >
          <CloudUpload size={17} /> 엑셀 선택 및 서버 검사
        </Button>
        {result && (
          <div className="mt-5 rounded-xl border border-[#d9e6e3] bg-[#f8fbfa] p-4">
            <InfoRow label="시트" value={result.sheetNames.join(', ')} />
            <InfoRow label="정비 건수" value={`${result.orderCount}건`} />
            <InfoRow label="매출 합계" value={won.format(result.revenue)} />
            <InfoRow
              label="누락 시트"
              value={
                result.missingSheets.length
                  ? result.missingSheets.join(', ')
                  : '없음 (5개 표준/실무 시트 매칭 완료)'
              }
            />
            {selectedFile && result.orderCount > 0 && (
              <div className="mt-4 border-t border-[#d9e6e3] pt-4">
                <Button
                  className="w-full rounded-xl bg-amber-500 font-bold text-slate-950 hover:bg-amber-400"
                  disabled={isCommitting}
                  onClick={handleCommit}
                >
                  {isCommitting ? (
                    <div className="flex items-center gap-2">
                      <Spinner className="h-4 w-4" />
                      <span>DB 적재 중...</span>
                    </div>
                  ) : (
                    <span>DB 저장/적재 확정 ({result.orderCount}건)</span>
                  )}
                </Button>
              </div>
            )}
            {commitResult && (
              <div className="mt-3 rounded-lg bg-emerald-500/10 p-2.5 text-xs font-semibold text-emerald-800">
                적재 결과: 신규 {commitResult.insertedCount}건 / 중복 건너뜀 {commitResult.skippedCount}건
                {commitResult.errorCount > 0 && ` / 오류 ${commitResult.errorCount}건`}
              </div>
            )}
          </div>
        )}
      </section>
      <section className="panel p-5 sm:p-7">
        <div className="grid h-12 w-12 place-items-center rounded-xl bg-[#e9edff] text-[#4f65bd]">
          <FileDown />
        </div>
        <h2 className="mt-5 text-xl font-extrabold">기존 형식으로 내보내기</h2>
        <p className="mt-2 text-sm leading-6 text-[#657a75]">
          검수 승인된 영구 DB 데이터만 5개 시트로 완전 호환 출력합니다.
        </p>
        <div className="my-5 rounded-xl bg-[#f5f7ff] p-4">
          <InfoRow
            label="DB 승인 데이터"
            value={`${stats ? stats.exportableOrders : documents.filter((i) => i.status === 'approved').length}건`}
          />
          <InfoRow label="시트 구성" value="정비내역, 정비항목, 고객목록, 렌트리스, 기준정보" />
          <InfoRow label="파일 형식" value="새 XLSX 파일 다운로드" />
        </div>
        <Button
          variant="outline"
          className="w-full rounded-xl border-[#687bd0] text-[#4055ae] hover:bg-[#687bd0]/10"
          onClick={handleExport}
        >
          <FileDown size={17} /> 승인 데이터 5개 시트 내보내기
        </Button>
      </section>
    </div>
  );
}
