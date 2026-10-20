'use client';

import type { RentalRecord } from '@/components/app-shell';
import { PanelTitle, StatusBadge, won } from './common';

export function RentalsView({ rentals }: { rentals: RentalRecord[] }) {
  const isDbLive = rentals.length > 0;
  const rows = isDbLive
    ? rentals.map((r) => ({
        company: r.company,
        vehicle: r.vehicle,
        center: r.shopName,
        base: r.base,
        customer: r.customer,
        billed: r.billed,
        paid: r.paid,
        due: r.due,
        status: r.status === 'active' ? '정상 대여 (DB)' : '정산 대기',
      }))
    : [
        {
          company: '코아파트너스 본사',
          vehicle: 'PCX125 (서울 마포 1122)',
          center: '진바이크 용전센터',
          base: 55000,
          customer: 0,
          billed: 55000,
          paid: 0,
          due: 55000,
          status: '청구 대기 (참조)',
        },
        {
          company: '플러스렌트 서초',
          vehicle: 'NMAX (경기 수원 8871)',
          center: '코아바이크 자양센터',
          base: 70000,
          customer: 20000,
          billed: 50000,
          paid: 50000,
          due: 0,
          status: '입금 완료 (참조)',
        },
      ];

  return (
    <section className="panel overflow-hidden">
      <PanelTitle
        eyebrow={isDbLive ? 'DB 실시간 정산' : '렌트·리스 정산 대장'}
        title={`업체별 청구와 미수금 관리 (${isDbLive ? `${rentals.length}건 등록됨` : '참조 예시'})`}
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
            {rows.map((row) => (
              <tr key={row.vehicle + row.company} className="hover:bg-slate-900/40">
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
