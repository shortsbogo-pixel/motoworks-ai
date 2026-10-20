'use client';

import { useDesignTheme } from '@/lib/client/theme-context';

export const won = new Intl.NumberFormat('ko-KR', {
  style: 'currency',
  currency: 'KRW',
  maximumFractionDigits: 0,
});

export function PanelTitle({ eyebrow, title }: { eyebrow: string; title: string }) {
  return (
    <div className="p-5 sm:p-6">
      <p className="eyebrow">{eyebrow}</p>
      <h2 className="section-title">{title}</h2>
    </div>
  );
}

export function StatusBadge({
  label,
  tone,
}: {
  label: string;
  tone: 'green' | 'amber' | 'blue' | 'rose';
}) {
  const { isEnterprise, isIndustrial } = useDesignTheme();
  const tones = {
    green: isEnterprise
      ? 'bg-emerald-50 text-emerald-700 border border-emerald-300'
      : isIndustrial
        ? 'bg-[#18202F] text-white border border-slate-700 font-black shadow-xs'
        : 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 glow-box-emerald',
    amber: isEnterprise
      ? 'bg-amber-50 text-amber-700 border border-amber-300'
      : isIndustrial
        ? 'bg-amber-500 text-slate-950 border border-amber-600 font-black shadow-xs'
        : 'bg-amber-500/15 text-amber-400 border border-amber-500/30 glow-box-amber',
    blue: isEnterprise
      ? 'bg-blue-50 text-blue-700 border border-blue-300'
      : isIndustrial
        ? 'bg-white text-slate-900 border-2 border-slate-900 font-black shadow-xs'
        : 'bg-sky-500/15 text-sky-400 border border-sky-500/30',
    rose: isEnterprise
      ? 'bg-rose-50 text-rose-700 border border-rose-300'
      : isIndustrial
        ? 'bg-rose-500 text-white border border-rose-600 font-black shadow-xs'
        : 'bg-rose-500/15 text-rose-400 border border-rose-500/30',
  };
  return (
    <span
      className={`inline-flex whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-bold font-mono tracking-tight ${tones[tone]}`}
    >
      {label}
    </span>
  );
}

export function InfoRow({ label, value }: { label: string; value: string }) {
  const { isEnterprise, isIndustrial } = useDesignTheme();
  return (
    <div
      className={`flex items-start justify-between gap-4 border-b py-2.5 text-sm last:border-0 ${
        isEnterprise || isIndustrial ? 'border-slate-200' : 'border-slate-800/80'
      }`}
    >
      <dt
        className={
          isEnterprise || isIndustrial
            ? 'text-slate-500 font-medium'
            : 'text-slate-400'
        }
      >
        {label}
      </dt>
      <dd
        className={`max-w-[70%] text-right font-bold font-mono tabular-nums ${
          isEnterprise || isIndustrial ? 'text-slate-900' : 'text-slate-100'
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

export function EmptyState({ title, text }: { title: string; text: string }) {
  const { isEnterprise, isIndustrial } = useDesignTheme();
  return (
    <div className="grid min-h-[420px] place-items-center p-8 text-center">
      <div>
        <div
          className={`mx-auto grid h-14 w-14 place-items-center rounded-full ${
            isEnterprise
              ? 'bg-blue-50 border border-blue-200 text-blue-600 shadow-sm'
              : isIndustrial
                ? 'bg-amber-500/20 border border-amber-500/40 text-amber-500'
                : 'bg-slate-800/80 border border-slate-700 text-slate-300'
          }`}
        >
          <span className="text-xl font-bold">∅</span>
        </div>
        <h3 className="mt-4 text-base font-extrabold text-slate-100">{title}</h3>
        <p className="mt-2 max-w-sm text-xs leading-5 text-slate-400">{text}</p>
      </div>
    </div>
  );
}

export function PaymentPart({ method, amount }: { method: string; amount: number }) {
  const { isEnterprise, isIndustrial } = useDesignTheme();
  return (
    <div
      className={`flex items-center justify-between rounded-xl border p-3 ${
        isEnterprise
          ? 'border-slate-200 bg-slate-50 text-slate-900'
          : isIndustrial
            ? 'border-2 border-slate-300 bg-white text-slate-950 shadow-xs'
            : 'border border-slate-800 bg-slate-900/60 text-slate-300'
      }`}
    >
      <span className="text-sm font-semibold">{method}</span>
      <strong
        className={`font-mono tabular-nums font-black ${
          isEnterprise
            ? 'text-blue-600'
            : isIndustrial
              ? 'text-amber-600'
              : 'text-emerald-400'
        }`}
      >
        {won.format(amount)}
      </strong>
    </div>
  );
}
