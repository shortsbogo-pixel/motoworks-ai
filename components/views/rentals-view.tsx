'use client';

import type { RentalRecord } from '@/components/app-shell';
import { PanelTitle, StatusBadge, won } from './common';

export function RentalsView({ rentals, unavailable = false }: { rentals: RentalRecord[]; unavailable?: boolean }) {
  const rows = rentals.map((r) => ({
    ...r,
    center: r.shopName,
    status: r.status === 'active' ? '정상 대여 (DB)' : '정산 대기',
  }));

  return (
    <section className="panel overflow-hidden">
      <PanelTitle
        eyebrow="렌트·리스 정산 대장"
        title={`업체별 청구와 미수금 관리 (${unavailable ? '미확인' : `${rentals.length}건 등록됨`})`}
      />
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-y border-slate-800 bg-slate-900/60 font-mono text-xs text-slate-400">
            <tr>
              <th className="p-4">대여사</th>
              <th className="p-4">차량</th>
              <th className="p-4">센터</th>
              <th className="p-4 text-right">기준가</th>
              <th className="p-4 text-right">고객결제</th>
              <th className="p-4 text-right">업체청구</th>
              <th className="p-4 text-right">입금액</th>
              <th className="p-4 text-right">미수금</th>
              <th className="p-4 text-center">상태</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/80 font-mono text-xs">
            {!rows.length && <tr><td colSpan={9} className="p-5 text-center text-slate-400">{unavailable ? '정산 데이터 미확인' : '등록된 정산 내역이 없습니다.'}</td></tr>}
            {rows.map((row) => (
              <tr key={row.id} className="hover:bg-slate-900/40">
                <td className="p-4 font-bold text-slate-200">{row.company}</td>
                <td className="p-4 text-slate-300 font-sans">{row.vehicle}</td>
                <td className="p-4 text-slate-400">{row.center}</td>
                <td className="p-4 text-right text-slate-300">{won.format(row.base)}</td>
                <td className="p-4 text-right text-slate-400">{won.format(row.customer)}</td>
                <td className="p-4 text-right font-bold text-slate-200">{won.format(row.billed)}</td>
                <td className="p-4 text-right text-emerald-400 font-bold">{won.format(row.paid)}</td>
                <td className="p-4 text-right font-black text-rose-400">{won.format(row.due)}</td>
                <td className="p-4 text-center font-sans">
                  <StatusBadge
                    label={row.status}
                    tone={row.due === 0 ? 'green' : 'amber'}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
