import { describe, expect, it } from 'vitest';
import { isLatestClose, isMarketOpen, needsRefresh } from '../src/lib/market-hours';

const at = (iso: string) => new Date(iso);

describe('market hours', () => {
  it('opens each market on its own clock, across DST', () => {
    expect(isMarketOpen('XLON', at('2026-12-18T08:00:00Z'))).toBe(true);
    expect(isMarketOpen('XLON', at('2026-07-01T07:00:00Z'))).toBe(true); // BST
    expect(isMarketOpen('XLON', at('2026-12-18T07:00:00Z'))).toBe(false);
    expect(isMarketOpen('XNAS', at('2026-12-18T14:29:00Z'))).toBe(false);
    expect(isMarketOpen('XNAS', at('2026-12-18T14:30:00Z'))).toBe(true);
    expect(isMarketOpen('XNAS', at('2026-12-18T21:00:00Z'))).toBe(false);
  });

  it('is shut at weekends and on each exchange’s own holidays', () => {
    expect(isMarketOpen('XLON', at('2026-12-19T12:00:00Z'))).toBe(false);
    expect(isMarketOpen('XNYS', at('2026-11-26T16:00:00Z'))).toBe(false); // Thanksgiving
    expect(isMarketOpen('XLON', at('2026-11-26T16:00:00Z'))).toBe(true);
  });

  it('knows a Friday close is still the latest price on Sunday and before Monday’s open', () => {
    const close = at('2026-12-18T16:35:11Z');
    expect(isLatestClose('XLON', close, at('2026-12-20T12:00:00Z'))).toBe(true);
    expect(isLatestClose('XLON', close, at('2026-12-21T07:30:00Z'))).toBe(true);
    expect(isLatestClose('XLON', close, at('2026-12-21T17:00:00Z'))).toBe(false);
  });

  it('refreshes while trading, and after the bell only until the close is captured', () => {
    const now = at('2026-12-18T23:00:00Z');
    expect(needsRefresh('XNAS', null, now)).toBe(true);
    expect(needsRefresh('XNAS', at('2026-12-18T18:01:00Z'), now)).toBe(true);
    expect(needsRefresh('XNAS', at('2026-12-18T21:00:01Z'), now)).toBe(false);
    expect(needsRefresh('XNAS', at('2026-12-18T17:59:59Z'), at('2026-12-18T18:00:00Z'))).toBe(true);
  });
});
