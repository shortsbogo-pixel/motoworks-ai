'use client';

import type { CustomerRecord } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { PanelTitle, StatusBadge } from './common';

export function CustomersView({ customers }: { customers: CustomerRecord[] }) {
  const isDbLive = customers.length > 0;
  const people: Array<[string, string, string, string]> = isDbLive
    ? customers.map((c) => [
        c.name,
        c.phone,
        `${c.vehicles[0]?.model || '차량'} (${c.vehicles[0]?.plate || '번호'}) · ${c.vehicles.length}대 (${c.shopName})`,
        c.status === 'active' ? '확정 연결 (DB)' : '검토 중',
      ])
    : [
        ['김○수', '010-****-2187', 'PCX 125 · 1대', '확정 연결 (참조)'],
        ['박○진', '010-****-7720', 'NMAX 125 · 2대', '연결 후보 (참조)'],
        ['이○호', '010-****-0041', '보이저 후보 · 1대', '연결 후보 (참조)'],
      ];

  return (
    <div className="grid gap-6 xl:grid-cols-[1fr_380px]">
      <section className="panel overflow-hidden">
        <PanelTitle
          eyebrow={isDbLive ? 'DB 등록 고객' : '고객 목록'}
          title={`연결된 차량과 방문 이력 (${isDbLive ? `${customers.length}명 등록됨` : '참조 예시'})`}
        />
        {people.map(([name, phone, vehicle, status]) => (
          <div
            key={phone + vehicle}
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
          전화번호·차량번호·차종의 일치 근거와 충돌을 함께 보여주고, 사람이
          승인한 병합 이력을 보존합니다. (SHA-256 해시 기반 동명이인 분리)
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="flex justify-between">
            <strong className="text-slate-100">박○진 ↔ 박진○</strong>
            <Badge variant="outline" className="border-amber-500/40 text-amber-300">후보 87%</Badge>
          </div>
          <ul className="mt-3 space-y-2 text-xs text-slate-400 font-mono">
            <li className="text-emerald-400">✓ 전화번호 해시 일치</li>
            <li className="text-emerald-400">✓ 차량번호 일치</li>
            <li className="text-amber-400">! 차종 표기 충돌 (확인 필요)</li>
          </ul>
          <div className="mt-4 flex gap-2">
            <Button variant="outline" size="sm" className="flex-1 border-slate-700 text-slate-300 hover:border-slate-600">
              분리 유지
            </Button>
            <Button size="sm" className="flex-1 bg-emerald-500 text-slate-950 font-bold hover:bg-emerald-400 glow-emerald">
              병합 승인
            </Button>
          </div>
        </div>
      </aside>
    </div>
  );
}
