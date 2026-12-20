/**
 * Exit watch: a trailing stop on each single-stock holding, as an alert.
 *
 * Chosen from a backtest of the owner's own ledger (Dec 2026,
 * `.scratch/analysis/exits.py`): with every entry held fixed, a stop 25% below
 * the highest close since the holding opened beat his actual exits, in both
 * halves of the history and with the three largest effects removed. The edge
 * came from stocks, not funds, so only single stocks are watched.
 *
 * The app never trades (§13). This only says where the line is and whether the
 * price is past it; the decision stays with the owner.
 *
 * "Since the holding opened" means the CURRENT holding. A stock sold to zero
 * and bought again starts a new holding, and the high of the old one must not
 * leak into the new one. `Position.openedOn` already restarts on a re-open from
 * flat, so this module takes the start date from there and nothing else.
 *
 * Prices are raw closes in the quote currency, made comparable across any
 * applied split by dividing earlier closes by the ratio. Dividends are not
 * adjusted for, so the line matches the price the broker shows.
 */
import { Decimal, ONE, ZERO } from '../decimal';
import type { EngineCorporateAction, IsoDate } from '../types';

export const EXIT_RULE = {
  /** Bump when any setting below changes, so a screenshot can be traced to a rule. */
  version: 'trail25-v1',
  /** The stop line sits this far below the holding's high. */
  trailPct: new Decimal('0.25'),
  /** "Near" once the price is within this distance above the line. */
  nearPct: new Decimal('0.05'),
  /** Giving back: the holding was once up at least this much on its cost... */
  givebackFrom: new Decimal('0.15'),
  /** ...and has since lost at least this share of that best gain. */
  givebackShare: new Decimal('0.5'),
  /** Leftover fractions are noise, not positions. */
  minValueGbp: new Decimal('50'),
} as const;

export type ExitStatus = 'past' | 'near' | 'giving-back' | 'clear';

export interface ExitWatch {
  /** Start of the current holding: the first buy after the last time it was flat. */
  since: IsoDate;
  high: Decimal;
  highDate: IsoDate;
  price: Decimal;
  stopLine: Decimal;
  /** Price against the high, ≤ 0. */
  fromHigh: Decimal;
  /** Price against the stop line: positive is above the line, negative is past it. */
  aboveLine: Decimal;
  /** Gain on average cost, local currency. Null when cost and quote currencies differ. */
  gain: Decimal | null;
  /** Gain on average cost at the high. Uses today's average cost, so adds move it. */
  bestGain: Decimal | null;
  givingBack: boolean;
  status: ExitStatus;
}

export interface ExitWatchInput {
  since: IsoDate;
  /** Daily closes in the quote currency, any order, any range; earlier ones are ignored. */
  closes: Array<{ date: IsoDate; close: Decimal }>;
  /** Applied splits for this instrument, from the ledger. */
  splits: EngineCorporateAction[];
  /** The live quote if there is one, else null and the latest close is used. */
  livePrice: Decimal | null;
  /** Average unit cost in the quote currency, or null if it is in another currency. */
  avgUnitCost: Decimal | null;
}

/**
 * Single stocks only. An equity row with no sector is a wrapper the
 * classification never mapped — SGLN.L, a physical-gold ETC, is filed as
 * equity — and the backtest gives no support for stopping those.
 */
export function isSingleStock(assetClass: string, sector: string | null): boolean {
  return assetClass === 'equity' && sector !== null && sector.trim() !== '';
}

/** Restate each close in today's share terms by dividing out later splits. */
export function splitAdjust(
  closes: Array<{ date: IsoDate; close: Decimal }>,
  splits: EngineCorporateAction[],
): Array<{ date: IsoDate; close: Decimal }> {
  const usable = splits.filter(
    (s) => (s.kind === 'split' || s.kind === 'reverse_split') && s.ratio && s.ratio.greaterThan(0),
  );
  if (usable.length === 0) return closes;
  return closes.map((c) => {
    // A close dated before the ex-date was quoted on the old share count.
    const factor = usable
      .filter((s) => c.date < s.actionDate)
      .reduce<Decimal>((a, s) => a.times(s.ratio!), ONE);
    return { date: c.date, close: c.close.div(factor) };
  });
}

export function exitWatch(input: ExitWatchInput, rule = EXIT_RULE): ExitWatch | null {
  const series = splitAdjust(
    input.closes.filter((c) => c.date >= input.since),
    input.splits,
  ).sort((a, b) => a.date.localeCompare(b.date));
  const latest = series.at(-1);
  const price = input.livePrice ?? latest?.close ?? null;
  if (!price || price.lessThanOrEqualTo(0)) return null;

  let high = price;
  let highDate: IsoDate = latest?.date ?? input.since;
  for (const c of series) {
    if (c.close.greaterThan(high)) {
      high = c.close;
      highDate = c.date;
    }
  }
  // A live price above every close is today's high.
  if (input.livePrice && input.livePrice.greaterThanOrEqualTo(high)) highDate = latest?.date ?? highDate;

  const stopLine = high.times(ONE.minus(rule.trailPct));
  const aboveLine = price.div(stopLine).minus(ONE);
  const cost = input.avgUnitCost && input.avgUnitCost.greaterThan(0) ? input.avgUnitCost : null;
  const gain = cost ? price.div(cost).minus(ONE) : null;
  const bestGain = cost ? high.div(cost).minus(ONE) : null;
  const givingBack =
    gain !== null &&
    bestGain !== null &&
    bestGain.greaterThanOrEqualTo(rule.givebackFrom) &&
    gain.lessThanOrEqualTo(bestGain.times(ONE.minus(rule.givebackShare)));

  const status: ExitStatus = aboveLine.lessThanOrEqualTo(ZERO)
    ? 'past'
    : aboveLine.lessThanOrEqualTo(rule.nearPct)
      ? 'near'
      : givingBack
        ? 'giving-back'
        : 'clear';

  return {
    since: input.since,
    high,
    highDate,
    price,
    stopLine,
    fromHigh: price.div(high).minus(ONE),
    aboveLine,
    gain,
    bestGain,
    givingBack,
    status,
  };
}

/** Most urgent first. */
export const EXIT_STATUS_ORDER: Record<ExitStatus, number> = {
  past: 0,
  near: 1,
  'giving-back': 2,
  clear: 3,
};
