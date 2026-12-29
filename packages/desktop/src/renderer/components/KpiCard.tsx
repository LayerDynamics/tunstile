export type KpiTone = 'default' | 'emerald' | 'amber' | 'rose' | 'indigo' | 'slate';

export interface KpiCardProps {
  label: string;
  value: string;
  hint?: string;
  tone?: KpiTone;
}

const TONE_CLASSES: Record<KpiTone, string> = {
  default: 'text-slate-100',
  emerald: 'text-emerald-400',
  amber: 'text-amber-400',
  rose: 'text-rose-400',
  indigo: 'text-indigo-300',
  slate: 'text-slate-300',
};

export function KpiCard({ label, value, hint, tone = 'default' }: KpiCardProps) {
  return (
    <div className="panel-card flex flex-col justify-between gap-2 p-4">
      <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
        {label}
      </span>
      <span className={`text-2xl font-semibold tracking-tight tabular-nums ${TONE_CLASSES[tone]}`}>
        {value}
      </span>
      {hint && <span className="text-xs text-slate-400">{hint}</span>}
    </div>
  );
}
