'use client';

import type { CustomerRecord } from '@/components/app-shell';
import { PanelTitle, StatusBadge } from './common';

export function CustomersView({ customers, unavailable = false }: { customers: CustomerRecord[]; unavailable?: boolean }) {
  const people = customers.map((c) => ({
    id: c.id,
    name: c.name,
    phone: c.phone,
    vehicle: `${c.vehicles[0]?.model || '차량'} (${c.vehicles[0]?.plate || '번호'}) · ${c.vehicles.length}대 (${c.shopName})`,
    status: c.status === 'active' ? '확정 연결 (DB)' : '검토 중',
  }));

  return (
    <div className="grid gap-6 xl:grid-cols-[1fr_380px]">
      <section className="panel overflow-hidden">
        <PanelTitle
          eyebrow="DB 등록 고객"
          title={`연결된 차량과 방문 이력 (${unavailable ? '미확인' : `${customers.length}명 등록됨`})`}
        />
        {!people.length && <p className="p-5 text-sm text-slate-400">{unavailable ? '고객 데이터 미확인' : '등록된 고객이 없습니다.'}</p>}
        {people.map(({ id, name, phone, vehicle, status }) => (
          <div
            key={id}
            className="flex flex-wrap items-center gap-4 border-t border-slate-800/80 p-5 bg-slate-900/30 hover:bg-slate-900/60 transition"
          >
            <div className="grid h-11 w-11 place-items-center rounded-full bg-emerald-500/20 font-black text-emerald-300 border border-emerald-500/40">
              {name[0] || '고'}
            </div>
            <div className="min-w-[190px] flex-1">
              <p className="font-extrabold text-slate-100">{name}</p>
              <p className="text-sm text-slate-400 font-mono">
                {phone} · {vehicle}
              </p>
            </div>
            <StatusBadge
              label={status}
              tone={status.includes('확정') ? 'green' : 'amber'}
            />
          </div>
        ))}
      </section>
      <aside className="panel p-5 sm:p-6">
        <p className="eyebrow">병합 검토</p>
        <h2 className="section-title">자동 병합하지 않습니다</h2>
        <div className="my-5 rounded-xl bg-sky-500/10 border border-sky-500/20 p-4 text-sm leading-6 text-sky-200">
          병합 승인 기능은 현재 제공하지 않습니다. 고객 정보는 임의 병합하지 않습니다.
        </div>
      </aside>
    </div>
  );
}
