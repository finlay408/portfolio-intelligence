/**
 * Session times, so a price can be described by its real age.
 *
 * A provider's nominal delay says how old a quote was when it was fetched, not
 * how old it is now: a Yahoo price fetched four hours ago still carries "15
 * minutes". What the reader needs is the age of the price on screen, and that
 * only means something alongside whether the market is still trading. A 16:35
 * close read at midnight is seven hours old and entirely current.
 *
 * Half-days are treated as full sessions, as in `dates.ts`. The cost is a few
 * redundant refreshes on an early close, never a wrong price.
 */
import { addDays, isTradingDay } from './dates';
import type { IsoDate } from './types';

interface Session {
  calendar: 'XNYS' | 'XLON';
  timeZone: string;
  /** Local minutes after midnight. */
  open: number;
  close: number;
}

const US: Session = { calendar: 'XNYS', timeZone: 'America/New_York', open: 9 * 60 + 30, close: 16 * 60 };
// Also used for other European venues, which trade within half an hour of it.
const LONDON: Session = { calendar: 'XLON', timeZone: 'Europe/London', open: 8 * 60, close: 16 * 60 + 30 };

const US_MICS = new Set(['XNAS', 'XNYS', 'ARCX', 'XASE', 'BATS']);

export const isUsVenue = (mic: string | null): boolean => mic !== null && US_MICS.has(mic);

const sessionOf = (mic: string | null): Session => (isUsVenue(mic) ? US : LONDON);

function localParts(at: Date, timeZone: string): { date: IsoDate; minutes: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

export function isMarketOpen(mic: string | null, now = new Date()): boolean {
  const s = sessionOf(mic);
  const { date, minutes } = localParts(now, s.timeZone);
  return isTradingDay(date, s.calendar) && minutes >= s.open && minutes < s.close;
}

/** True when `asOf` is the closing price of the most recent completed session. */
export function isLatestClose(mic: string | null, asOf: Date, now = new Date()): boolean {
  const s = sessionOf(mic);
  const local = localParts(now, s.timeZone);
  let last = local.date;
  if (!isTradingDay(last, s.calendar) || local.minutes < s.close) {
    do last = addDays(last, -1);
    while (!isTradingDay(last, s.calendar));
  }
  const quoted = localParts(asOf, s.timeZone);
  return quoted.date > last || (quoted.date === last && quoted.minutes >= s.close);
}

/**
 * Worth asking a provider for a newer price? Always while the market trades.
 * Once it has shut, only until the close itself has been captured.
 */
export function needsRefresh(mic: string | null, asOf: Date | null, now = new Date()): boolean {
  return asOf === null || isMarketOpen(mic, now) || !isLatestClose(mic, asOf, now);
}
