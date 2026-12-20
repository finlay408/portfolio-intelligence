/**
 * Exit watch on screen: where each watched stock sits between its trailing
 * stop line and the high of the current holding.
 *
 * Amber, not red, for anything that needs a look. Red and green stay reserved
 * for direction (§12), and "past the line" is a prompt to decide, not a loss.
 */
import Link from 'next/link';
import { Badge, cn } from '@/components/ui/primitives';
import { EXIT_RULE, type ExitStatus, type ExitWatch } from '@/lib/engine/exit-watch';
import { currency, directionClass, percent, shortDate } from '@/lib/format';

const LABEL: Record<ExitStatus, string> = {
  past: 'Past the line',
  near: 'Near the line',
  'giving-back': 'Giving back',
  clear: 'Clear',
};

export const exitRuleLabel = `${EXIT_RULE.trailPct.times(100).toFixed(0)}% below the high since you opened it`;
export const exitRuleShort = `${EXIT_RULE.trailPct.times(100).toFixed(0)}% trailing`;

export function ExitBadge({ status }: { status: ExitStatus }) {
  return <Badge tone={status === 'clear' ? 'neutral' : 'warn'}>{LABEL[status]}</Badge>;
}

/** The stop line on the left, the high on the right, today's price as a tick. */
export function ExitGauge({ w }: { w: ExitWatch }) {
  const span = w.high.minus(w.stopLine);
  const at = span.isZero() ? 1 : Math.min(1, Math.max(0, w.price.minus(w.stopLine).div(span).toNumber()));
  const alert = w.status === 'past' || w.status === 'near';
  return (
    <div className="relative h-1.5 rounded-full bg-surface-2" aria-hidden>
      <div
        className={cn('absolute inset-y-0 left-0 rounded-full', alert ? 'bg-warn/70' : 'bg-accent/50')}
        style={{ width: `${at * 100}%` }}
      />
      <div
        className={cn('absolute -top-1 h-3.5 w-0.5 rounded-full', alert ? 'bg-warn' : 'bg-ink')}
        style={{ left: `calc(${at * 100}% - 1px)` }}
      />
    </div>
  );
}

export interface ExitWatchRow {
  instrumentId: number;
  symbol: string;
  quoteCurrency: string;
  watch: ExitWatch;
}

/** The overview list: one compact row per watched stock, most urgent first. */
export function ExitWatchList({ rows }: { rows: ExitWatchRow[] }) {
  return (
    <ul className="-mx-4 divide-y divide-line/60">
      {rows.map(({ instrumentId, symbol, quoteCurrency, watch: w }) => (
        <li key={instrumentId}>
          <Link href={`/positions/${instrumentId}#exit`} className="block space-y-1.5 px-4 py-2.5 active:bg-surface-2/60">
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-medium">{symbol}</span>
              <ExitBadge status={w.status} />
            </div>
            <ExitGauge w={w} />
            <div className="flex items-baseline justify-between gap-3 text-[11px] text-muted">
              <span>
                Line {currency(w.stopLine, quoteCurrency)} ·{' '}
                <span className={w.aboveLine.lessThanOrEqualTo(0) ? 'text-warn' : 'text-ink-2'}>
                  {w.aboveLine.lessThanOrEqualTo(0)
                    ? `${percent(w.aboveLine.abs(), 1)} below it`
                    : `${percent(w.aboveLine, 1)} above it`}
                </span>
              </span>
              <span className="tabular">
                {percent(w.fromHigh, 1, { signed: true })} from high
              </span>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** The holding page: every number behind the status, with its date. */
export function ExitWatchDetail({ w, quoteCurrency }: { w: ExitWatch; quoteCurrency: string }) {
  const facts: Array<[string, string, string?]> = [
    ['Holding since', shortDate(w.since)],
    ['High since then', currency(w.high, quoteCurrency), shortDate(w.highDate)],
    ['Stop line', currency(w.stopLine, quoteCurrency), exitRuleLabel],
    ['Price now', currency(w.price, quoteCurrency), `${percent(w.fromHigh, 1, { signed: true })} from high`],
    ['Gain at the high', percent(w.bestGain, 1, { signed: true }), 'on today’s average cost'],
    ['Gain now', percent(w.gain, 1, { signed: true })],
  ];
  return (
    <section id="exit" className="scroll-mt-16 space-y-3 rounded-lg border border-line p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[15px] font-semibold">Exit watch</h2>
        <ExitBadge status={w.status} />
      </header>
      <ExitGauge w={w} />
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[13px] sm:grid-cols-3">
        {facts.map(([label, value, sub]) => (
          <div key={label}>
            <dt className="text-[11px] text-muted">{label}</dt>
            <dd
              className={cn(
                'tabular font-medium',
                label.startsWith('Gain') && directionClass(label === 'Gain now' ? w.gain : w.bestGain),
              )}
            >
              {value}
            </dd>
            {sub && <dd className="text-[11px] text-muted">{sub}</dd>}
          </div>
        ))}
      </dl>
      <p className="text-[11px] text-muted">
        The high counts only from the first buy after this stock was last sold to zero, so an earlier
        holding’s peak never carries over. An alert, not an order: the app does not trade.
        {w.givingBack && w.status !== 'giving-back' && ' It has also given back half of its best gain.'}
      </p>
    </section>
  );
}
