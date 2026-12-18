'use client';

/**
 * Keeps prices current while the app is being looked at: once on opening, once
 * a minute after that, and again on returning to the tab. Hidden tabs do
 * nothing, which also lets the free-tier database go to sleep.
 */
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

const INTERVAL_MS = 60_000;

export function QuoteRefresher() {
  const router = useRouter();

  useEffect(() => {
    let busy = false;
    let lastRun = 0;

    const run = async () => {
      if (busy || document.visibilityState !== 'visible') return;
      if (Date.now() - lastRun < INTERVAL_MS / 2) return;
      busy = true;
      lastRun = Date.now();
      try {
        const res = await fetch('/api/quotes/refresh', { method: 'POST' });
        if (res.ok && (await res.json()).quotes > 0) router.refresh();
      } catch {
        // Offline or mid-deploy. The page keeps its prices and shows their age.
      } finally {
        busy = false;
      }
    };

    void run();
    const timer = setInterval(run, INTERVAL_MS);
    document.addEventListener('visibilitychange', run);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', run);
    };
  }, [router]);

  return null;
}
