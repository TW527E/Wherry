import { safeError } from '../errors.js';
import type { Engine } from '../engine.js';
import type { Collector } from '../types.js';
import { DEGRADE_SEAL_FRESHNESS_AFTER_FAILURES } from './sealing.js';

/** One round of reading every platform. */
export async function collectCycle(engine: Engine, collectors: Collector[], now?: string, signal?: AbortSignal): Promise<void> {
  const downstream = collectors.filter(c => c.platform !== 'x');
  const xCollectors = collectors.filter(c => c.platform === 'x');
  const recordFailure = (platform: Collector['platform'], error: unknown): void => {
    const failures = engine.store.setting<number>(`collect_failures:${platform}`, 0) + 1;
    engine.store.setSetting(`collect_failures:${platform}`, failures);
    if (platform === 'x') engine.store.setSetting('x:session_state', 'error');
    engine.store.event(failures === DEGRADE_SEAL_FRESHNESS_AFTER_FAILURES ? 'error' : 'warn', `${platform} collection failed: ${safeError(error)}`);
  };
  if (!signal?.aborted && downstream.length) {
    // Downstream collectors are independent HTTP APIs and run in parallel before X.
    const settled = await Promise.allSettled(downstream.map(c => c.collect(engine.store.setting<string | undefined>(`fresh:${c.platform}`, undefined), signal)));
    for (const [index, result] of settled.entries()) {
      if (signal?.aborted) break;
      const collector = downstream[index]!;
      try {
        if (result.status === 'rejected') throw result.reason;
        const synced = engine.config.sources.includes(collector.platform) && Boolean(collector.postState);
        if (synced && result.value.complete) await engine.dropVanished(result.value, now);
        engine.ingest(result.value, now);
        engine.store.setSetting(`collect_failures:${collector.platform}`, 0);
        if (synced) await engine.retractDeleted(result.value, now);
      } catch (error) { if (!signal?.aborted) recordFailure(collector.platform, error); }
    }
  }
  for (const collector of xCollectors) {
    if (signal?.aborted) break;
    const since = engine.store.setting<string | undefined>(`fresh:${collector.platform}`, undefined);
    try {
      const snapshot = await collector.collect(since, signal);
      await engine.dropVanished(snapshot, now);
      engine.ingest(snapshot, now);
      engine.store.setSetting(`collect_failures:${collector.platform}`, 0);
      engine.store.setSetting('x:session_state', 'authenticated');
      await engine.retractDeleted(snapshot, now);
    } catch (error) { if (!signal?.aborted) recordFailure(collector.platform, error); }
  }
}
