import { describe, it, expect } from 'vitest';
import {
  createInvalidationBus,
  MAX_BRIDGE_COALESCE_WINDOW_MS,
  type ListenSource,
  type NotifySink,
  type SyncEvent,
} from './invalidation-bus';

/**
 * Single-process loopback: notify() publishes JSON; the same JSON is
 * delivered back through the ListenSource (as PG NOTIFY → LISTEN does in
 * one process). `deliver` lets a test inject a raw event directly (to
 * bypass the notify-side dedupe, e.g. for bridge tests).
 */
function makeLoopback() {
  let onMsg: ((raw: string) => void) | null = null;
  const delivered: string[] = [];
  const listen: ListenSource = {
    start(cb) {
      onMsg = cb;
    },
  };
  const notify: NotifySink = {
    async notify(json) {
      delivered.push(json);
      onMsg?.(json);
    },
  };
  return { listen, notify, delivered, deliver: (raw: string) => onMsg?.(raw) };
}

/** Deterministic timer seam for bridge trailing-edge tests. */
function makeTimerHarness() {
  const callbacks = new Map<number, () => void>();
  let nextId = 1;
  return {
    setTimer(fn: () => void, _ms: number): number {
      const id = nextId++;
      callbacks.set(id, fn);
      return id;
    },
    clearTimer(handle: unknown): void {
      callbacks.delete(handle as number);
    },
    fireAll(): void {
      // Snapshot current timers so a callback that re-arms itself is left for
      // the next explicit tick, just like a real elapsed-time advancement.
      const pending = [...callbacks.values()];
      callbacks.clear();
      for (const fn of pending) fn();
    },
    get pending(): number {
      return callbacks.size;
    },
  };
}

describe('invalidation-bus', () => {
  it('subscribe starts the listen source and receives notified events', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify, now: () => clock.t });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    await bus.notifyInvalidate('plans.items', { harnessSlug: 'x' });
    expect(lb.delivered).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: 1, name: 'plans.items', args: { harnessSlug: 'x' } });
    expect(events[0].data).toBeUndefined();
  });

  it('dedupes identical notifies inside the window, lets them through after', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 1000,
    });
    await bus.subscribe(() => {});

    await bus.notifyInvalidate('plans.items', { harnessSlug: 'x' });
    await bus.notifyInvalidate('plans.items', { harnessSlug: 'x' }); // dup: held for the trailing edge, not published now
    expect(lb.delivered).toHaveLength(1);

    clock.t += 1001; // past the window
    await bus.notifyInvalidate('plans.items', { harnessSlug: 'x' });
    expect(lb.delivered).toHaveLength(2);
  });

  it('per-call dedupeWindowMs override lets a self-debounced producer through the default window', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000, // the real default — would suppress a 10s-cadence reconcile
    });
    await bus.subscribe(() => {});

    // A self-debounced detector firing every ~10s with a SHORT per-call window.
    await bus.notifyInvalidate('harness_shared.user_actions.changed', undefined, undefined, { dedupeWindowMs: 5_000 });
    expect(lb.delivered).toHaveLength(1);

    clock.t += 4_000; // < override window → still suppressed (collapses a same-tick burst)
    await bus.notifyInvalidate('harness_shared.user_actions.changed', undefined, undefined, { dedupeWindowMs: 5_000 });
    expect(lb.delivered).toHaveLength(1);

    clock.t += 2_000; // now 6s since the first — past the 5s override (but FAR inside the 90s default)
    await bus.notifyInvalidate('harness_shared.user_actions.changed', undefined, undefined, { dedupeWindowMs: 5_000 });
    expect(lb.delivered).toHaveLength(2); // override won — the 90s default would have suppressed this
  });

  it('a pure invalidate repeated inside the floor is published once on a bounded trailing edge, not dropped (WI-6554700010008519)', async () => {
    // The P-005 failure: a credential save and a pack save both invalidated
    // integrations.tickets for the same user ~30-60s apart. The second was
    // dropped by the 90s floor, so the page never re-read the saved pack.
    const clock = { t: 1000 };
    const timers = makeTimerHarness();
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await bus.subscribe(() => {});

    await bus.notifyInvalidate('integrations.tickets', { userId: 'u1' });
    expect(lb.delivered).toHaveLength(1); // leading edge: immediate

    clock.t += 30_000; // a second, real write well inside the 90s floor
    await bus.notifyInvalidate('integrations.tickets', { userId: 'u1' });
    expect(lb.delivered).toHaveLength(1); // held, not published yet
    expect(timers.pending).toBe(1); // ...but a trailing publish is scheduled

    clock.t += 2_000; // the coalesce window elapses
    timers.fireAll();
    expect(lb.delivered).toHaveLength(2);
    expect(JSON.parse(lb.delivered[1]!)).toEqual({ name: 'integrations.tickets', args: { userId: 'u1' } });
    expect(timers.pending).toBe(0);
  });

  it('a burst of repeats inside the floor yields exactly ONE trailing publish, anchored to the first held repeat', async () => {
    const clock = { t: 1000 };
    const timers = makeTimerHarness();
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await bus.subscribe(() => {});

    await bus.notifyInvalidate('plans.items', { harnessSlug: 'x' });
    for (let i = 0; i < 5; i++) {
      clock.t += 300; // five repeats spread over 1.5s, all inside the 2s window
      await bus.notifyInvalidate('plans.items', { harnessSlug: 'x' });
    }
    expect(lb.delivered).toHaveLength(1);
    expect(timers.pending).toBe(1);

    // Due 2s after the FIRST held repeat (t=1300 -> 3300), not after the last.
    clock.t = 3300;
    timers.fireAll();
    expect(lb.delivered).toHaveLength(2);
    timers.fireAll(); // nothing re-armed
    expect(lb.delivered).toHaveLength(2);

    // Other keys are independent: a different args key publishes immediately.
    await bus.notifyInvalidate('plans.items', { harnessSlug: 'y' });
    expect(lb.delivered).toHaveLength(3);
  });

  it('an identical DATA-bearing repeat inside the floor is still dropped, with no trailing publish', async () => {
    const clock = { t: 1000 };
    const timers = makeTimerHarness();
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await bus.subscribe(() => {});

    await bus.notifyInvalidate('rows', { k: 1 }, [{ id: 1 }]);
    clock.t += 500;
    await bus.notifyInvalidate('rows', { k: 1 }, [{ id: 1 }]); // byte-identical update
    expect(lb.delivered).toHaveLength(1);
    expect(timers.pending).toBe(0);
  });

  it('stop() publishes a held trailing invalidate instead of discarding it', async () => {
    const clock = { t: 1000 };
    const timers = makeTimerHarness();
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await bus.subscribe(() => {});

    await bus.notifyInvalidate('integrations.tickets', { userId: 'u1' });
    clock.t += 1_000;
    await bus.notifyInvalidate('integrations.tickets', { userId: 'u1' }); // held
    expect(lb.delivered).toHaveLength(1);

    await bus.stop();
    expect(lb.delivered).toHaveLength(2);
    expect(timers.pending).toBe(0);
  });

  it('different args are not deduped against each other', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify, now: () => clock.t });
    await bus.subscribe(() => {});
    await bus.notifyInvalidate('plans.items', { harnessSlug: 'a' });
    await bus.notifyInvalidate('plans.items', { harnessSlug: 'b' });
    expect(lb.delivered).toHaveLength(2);
  });

  it('drops oversized data payloads (client refetches)', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      payloadSizeLimit: 50,
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    await bus.notifyInvalidate('big.query', { k: 'v' }, [{ blob: 'x'.repeat(200) }]);
    expect(events).toHaveLength(1);
    expect(events[0].data).toBeUndefined(); // stripped
    expect(events[0].args).toEqual({ k: 'v' });
  });

  it('measures UTF-8 bytes and keeps a name-only invalidation when args are oversized', async () => {
    const args = { label: 'é'.repeat(100) };
    const original = JSON.stringify({ name: 'wide.query', args });
    expect(original.length).toBeLessThan(150);
    expect(new TextEncoder().encode(original).byteLength).toBeGreaterThan(150);

    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      payloadSizeLimit: 150,
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    await bus.notifyInvalidate('wide.query', args);

    expect(lb.delivered).toHaveLength(1);
    expect(JSON.parse(lb.delivered[0])).toEqual({ name: 'wide.query' });
    expect(new TextEncoder().encode(lb.delivered[0]).byteLength).toBeLessThanOrEqual(150);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: 1, name: 'wide.query' });
    expect(events[0].args).toBeUndefined();
  });

  it('keeps small data payloads (update event)', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify, now: () => clock.t });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));
    await bus.notifyInvalidate('small.query', undefined, [{ a: 1 }]);
    expect(events[0].data).toEqual([{ a: 1 }]);
  });

  it('bridge synthesizes extra events from a raw delivered event', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      bridge: (name) =>
        name === 'harness_shared.harness_status.changed' ? ['harnessStatus.byHarness'] : [],
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    lb.deliver(JSON.stringify({ name: 'harness_shared.harness_status.changed' }));
    expect(events.map((e) => e.name)).toEqual([
      'harness_shared.harness_status.changed',
      'harnessStatus.byHarness',
    ]);
  });

  it('passes the raw event args to the bridge and SCOPES a { name, args } target', async () => {
    // caching-layer-tag-eca P-006: a per-row query opts into scoping; the
    // bridged event carries the changed row's key so the client invalidates
    // just that key (exact-match), not the whole query cache.
    const lb = makeLoopback();
    const seenArgs: unknown[] = [];
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      bridge: (name, args) => {
        seenArgs.push(args);
        if (name !== 'harness_shared.widget.changed') return [];
        const id = (args as { id?: unknown } | undefined)?.id;
        return typeof id === 'string'
          ? [{ name: 'widget.byId', args: { id } }] // scoped
          : ['widget.byId']; // full-bust fallback
      },
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    lb.deliver(
      JSON.stringify({
        name: 'harness_shared.widget.changed',
        args: { workspace_id: 'w1', op: 'UPDATE', id: 'widget-42' },
      }),
    );
    // The bridge saw the trigger args (with the row id).
    expect(seenArgs).toEqual([{ workspace_id: 'w1', op: 'UPDATE', id: 'widget-42' }]);
    // Original event + one SCOPED bridged event carrying just { id }.
    const bridged = events.find((e) => e.name === 'widget.byId');
    expect(bridged?.args).toEqual({ id: 'widget-42' });
  });

  it('a bare-string bridge target full-busts (no args), even with id-bearing event args', async () => {
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      bridge: () => ['list.byHarness'], // unconditional full-bust
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));
    lb.deliver(JSON.stringify({ name: 'harness_shared.t.changed', args: { id: 'x', workspace_id: 'w' } }));
    const bridged = events.find((e) => e.name === 'list.byHarness');
    expect(bridged).toBeDefined();
    expect(bridged?.args).toBeUndefined();
  });

  it('ignores malformed / nameless raw events', async () => {
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));
    lb.deliver('not json');
    lb.deliver(JSON.stringify({ noName: true }));
    expect(events).toHaveLength(0);
  });

  it('backfillSince returns events after the id and prunes by window', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      historyWindowMs: 5000,
    });
    await bus.subscribe(() => {});
    await bus.notifyInvalidate('q', { i: 1 });
    await bus.notifyInvalidate('q', { i: 2 });
    expect(bus.backfillSince(1).map((e) => e.id)).toEqual([2]);
    expect(bus.backfillSince(0)).toHaveLength(2);

    clock.t += 6000; // both fall out of the retention window
    expect(bus.backfillSince(0)).toHaveLength(0);
    expect(bus.historySize()).toBe(0);
  });

  it('P-525: a push prunes the ring at most once per quarter window; replay stays exact', async () => {
    // A full-ring filter on every push made each event O(ring), which a bulk
    // fold's per-row trigger events turned into ~18% of the main thread.
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      historyWindowMs: 4000, // prune period 1000
    });
    await bus.subscribe(() => {});
    const push = (i: number) => lb.deliver(JSON.stringify({ name: 'q', args: { i } }));

    push(1); // t=1000: prunes
    clock.t = 4500;
    push(2); // 3500 ms since the last prune: prunes, nothing expired yet
    clock.t = 5100; // event 1 (ts 1000) is now past the 4000 ms window
    push(3); // 600 ms since the last prune: no prune, the expired event is still held
    expect(bus.historySize()).toBe(3);

    // Replay never returns the expired event, and it prunes the ring exactly.
    expect(bus.backfillSince(0).map((e) => e.args?.i)).toEqual([2, 3]);
    expect(bus.historySize()).toBe(2);

    clock.t = 5600;
    push(4); // 500 ms since backfill's prune: held
    clock.t = 9000; // event 2 (ts 4500) expires; 3 (5100) and 4 (5600) do not
    push(5); // a full period since the last prune: prunes
    expect(bus.historySize()).toBe(3);
    expect(bus.backfillSince(0).map((e) => e.args?.i)).toEqual([3, 4, 5]);
  });

  // ── Audit P-066/P-067: dedupe key hashes data; stop() drains ──────────────

  it('data-bearing notifies dedupe by content; a new row set passes (hashed key)', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 1000,
    });
    await bus.subscribe(() => {});

    await bus.notifyInvalidate('q.rows', { k: 1 }, [{ a: 1 }]);
    await bus.notifyInvalidate('q.rows', { k: 1 }, [{ a: 1 }]); // same data → suppressed
    expect(lb.delivered).toHaveLength(1);

    await bus.notifyInvalidate('q.rows', { k: 1 }, [{ a: 2 }]); // NEW data → through
    expect(lb.delivered).toHaveLength(2);

    // data-bearing and pure-invalidate forms are distinct keys
    await bus.notifyInvalidate('q.rows', { k: 1 });
    expect(lb.delivered).toHaveLength(3);
  });

  // ── WI-840: bridge()-synthesized targets go through the SAME source-side
  // dedupe as explicit notifyInvalidate() calls, instead of fanning out
  // unthrottled on every single row-level trigger event. ─────────────────

  it('bridged full-bust targets dedupe within the window, like an explicit notifyInvalidate', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 1000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      // Mirrors a hot table (e.g. harness_plans) bridged to a full-bust list query.
      bridge: (name) => (name === 'harness_shared.harness_plans.changed' ? ['plans.list'] : []),
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    lb.deliver(JSON.stringify({ name: 'harness_shared.harness_plans.changed', args: { id: 'p1' } }));
    lb.deliver(JSON.stringify({ name: 'harness_shared.harness_plans.changed', args: { id: 'p2' } })); // different row, same bridge target
    lb.deliver(JSON.stringify({ name: 'harness_shared.harness_plans.changed', args: { id: 'p3' } }));
    // Every raw row-changed event still delivers (unthrottled)...
    expect(events.filter((e) => e.name === 'harness_shared.harness_plans.changed')).toHaveLength(3);
    // ...but the bridged full-bust target only fanned out ONCE inside the window.
    expect(events.filter((e) => e.name === 'plans.list')).toHaveLength(1);

    clock.t += 1001; // past the window
    lb.deliver(JSON.stringify({ name: 'harness_shared.harness_plans.changed', args: { id: 'p4' } }));
    expect(events.filter((e) => e.name === 'plans.list')).toHaveLength(2);
  });

  it('a hot table bridged to several query names throttles each target independently, not cross-suppressed', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 1000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name) =>
        name === 'harness_shared.harness_plans.changed'
          ? ['plans.list', 'plans.attention', 'plans.items']
          : [],
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    lb.deliver(JSON.stringify({ name: 'harness_shared.harness_plans.changed' }));
    lb.deliver(JSON.stringify({ name: 'harness_shared.harness_plans.changed' }));
    // All three distinct bridged names get through once each — the dedupe key
    // includes the target name, so one target's throttling never suppresses
    // a sibling target derived from the same raw event.
    expect(events.filter((e) => e.name === 'plans.list')).toHaveLength(1);
    expect(events.filter((e) => e.name === 'plans.attention')).toHaveLength(1);
    expect(events.filter((e) => e.name === 'plans.items')).toHaveLength(1);
  });

  // ── WI-37446: the mirror of the test above. That one proves one SOURCE's
  // several TARGETS don't cross-suppress; this proves several SOURCES sharing
  // ONE target don't either. Without the source in the key, the chattiest
  // source holds the shared window and silently swallows every other source's
  // events — measured live as the mode pill rendering a stale contract for 90s
  // because coord_presence (~1999 writes/10min) monopolised advRoster.list's
  // window against agent_modes' rare, meaningful writes. ────────────────────

  it('several source tables bridged to the SAME target are not cross-suppressed', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000, // the real production default
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name) =>
        name === 'harness_shared.coord_presence.changed' ||
        name === 'harness_shared.agent_modes.changed'
          ? ['advRoster.list']
          : [],
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    // A chatty source holds the window open: 50 presence writes, ONE fanout.
    for (let i = 0; i < 50; i++) {
      clock.t += 10;
      lb.deliver(
        JSON.stringify({ name: 'harness_shared.coord_presence.changed', args: { id: `p${i}` } }),
      );
    }
    expect(events.filter((e) => e.name === 'advRoster.list')).toHaveLength(1);

    // The rare, meaningful write from a DIFFERENT source gets through at once,
    // deep inside the window presence is still holding. This is the assertion
    // that fails without the source in the dedupe key.
    lb.deliver(
      JSON.stringify({ name: 'harness_shared.agent_modes.changed', args: { id: 'agent-1' } }),
    );
    expect(events.filter((e) => e.name === 'advRoster.list')).toHaveLength(2);

    // ...and that source is itself still throttled: a second mode write inside
    // the window does NOT fan out again, so WI-840's cap holds PER SOURCE and
    // the per-name bound stays (distinct sources), never (write rate).
    clock.t += 10;
    lb.deliver(
      JSON.stringify({ name: 'harness_shared.agent_modes.changed', args: { id: 'agent-2' } }),
    );
    expect(events.filter((e) => e.name === 'advRoster.list')).toHaveLength(2);
  });

  it('shortens one source/query bridge window without weakening a hot source guard', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name) =>
        name === 'harness_shared.coord_presence.changed' ||
        name === 'harness_shared.agent_modes.changed'
          ? ['advRoster.list']
          : [],
      // The target is shared by a hot heartbeat source and a low-volume
      // control-plane source. The callback's source argument lets the latter
      // use a short window without turning the former into a fan-out storm.
      bridgedDedupeWindowMs: (queryName, sourceName) =>
        queryName === 'advRoster.list' && sourceName === 'harness_shared.agent_modes.changed'
          ? 1_000
          : undefined,
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    // Hot coord_presence remains on the production 90s guard.
    lb.deliver(JSON.stringify({ name: 'harness_shared.coord_presence.changed', args: { id: 'p1' } }));
    clock.t += 10;
    lb.deliver(JSON.stringify({ name: 'harness_shared.coord_presence.changed', args: { id: 'p2' } }));
    expect(events.filter((e) => e.name === 'advRoster.list')).toHaveLength(1);

    // Low-volume mode writes get through once their short window expires,
    // while an immediate repeat is still coalesced.
    lb.deliver(JSON.stringify({ name: 'harness_shared.agent_modes.changed', args: { id: 'm1' } }));
    clock.t += 500;
    lb.deliver(JSON.stringify({ name: 'harness_shared.agent_modes.changed', args: { id: 'm2' } }));
    expect(events.filter((e) => e.name === 'advRoster.list')).toHaveLength(2);

    clock.t += 501;
    lb.deliver(JSON.stringify({ name: 'harness_shared.agent_modes.changed', args: { id: 'm3' } }));
    expect(events.filter((e) => e.name === 'advRoster.list')).toHaveLength(3);

    // The hot source is still throttled even though the low-volume source has
    // its own override for the same query name.
    clock.t += 1;
    lb.deliver(JSON.stringify({ name: 'harness_shared.coord_presence.changed', args: { id: 'p3' } }));
    expect(events.filter((e) => e.name === 'advRoster.list')).toHaveLength(3);
  });

  it('emits the latest bridged scoped target on a bounded trailing edge and replays it by id', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name, args) =>
        name === 'harness_shared.widget.changed'
          ? [{ name: 'widget.byId', args: { id: String(args?.id ?? '') } }]
          : [],
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    // The first write is leading-edge immediate.
    lb.deliver(JSON.stringify({ name: 'harness_shared.widget.changed', args: { id: 'row', version: 1 } }));
    expect(events.filter((e) => e.name === 'widget.byId').map((e) => e.args)).toEqual([{ id: 'row' }]);

    // A newer write inside the historical 90s floor replaces the pending
    // payload; it does not create a second immediate fan-out.
    clock.t = 1100;
    lb.deliver(JSON.stringify({ name: 'harness_shared.widget.changed', args: { id: 'row', version: 2 } }));
    expect(events.filter((e) => e.name === 'widget.byId')).toHaveLength(1);
    expect(timers.pending).toBe(1);

    // The timer is anchored at the first suppressed write (1100), so the
    // latest state is delivered at 3100, well within the two-second bound.
    clock.t = 3099;
    timers.fireAll();
    expect(events.filter((e) => e.name === 'widget.byId')).toHaveLength(1);
    clock.t = 3100;
    timers.fireAll();
    const trailing = events.filter((e) => e.name === 'widget.byId')[1];
    expect(trailing).toMatchObject({ args: { id: 'row' }, ts: 1100 });
    expect(trailing.id).toBeGreaterThan(events[0].id);
    expect(bus.backfillSince(trailing.id - 1)).toContainEqual(trailing);
    expect(timers.pending).toBe(0);

    await bus.stop();
  });

  it('keeps leading, trailing and replayed bridge events in their delivery scope', async () => {
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    let now = 1000;
    const query = 'widget.byId';
    const scopes = ['first', 'second'] as const;
    const received: Record<(typeof scopes)[number], SyncEvent[]> = { first: [], second: [] };
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (_name, args) => [{ name: query, args: { id: 'shared' }, scope: String(args?.workspace) }],
    });
    for (const scope of scopes) {
      await bus.subscribe(event => received[scope].push(event), { scope, filter: event => event.name === query });
    }
    const change = (workspace: string) => lb.deliver(JSON.stringify({ name: 'widget.changed', args: { workspace } }));
    for (const scope of scopes) change(scope);
    now = 1100;
    change('second');
    now = 1200;
    change('first');
    for (const scope of scopes) expect(received[scope].map(event => event.ts)).toEqual([1000]);

    now = 3200;
    timers.fireAll();
    for (const scope of scopes) {
      const events = received[scope];
      expect(events.map(({ ts, scope: deliveredScope }) => [ts, deliveredScope])).toEqual([
        [1000, scope], [scope === 'first' ? 1200 : 1100, scope],
      ]);
      const replay = bus.backfillSince(events[0]!.id, scope).filter(event => event.name === query);
      expect(replay).toEqual([events[1]]);
    }
    await bus.stop();
  });

  it('keeps source-aware trailing windows independent during a sustained burst', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name) =>
        name === 'harness_shared.hot.changed' || name === 'harness_shared.rare.changed'
          ? ['shared.list']
          : [],
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    // Hot source: leading event, then a sustained stream. The latest hot
    // source write must be the one emitted by the trailing flush.
    lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { n: 0 } }));
    clock.t = 1100;
    lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { n: 1 } }));
    clock.t = 1600;
    lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { n: 2 } }));
    clock.t = 2100;
    lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { n: 3 } }));

    // Rare source has its own source-keyed leading edge, despite the hot
    // source still holding its floor.
    clock.t = 2200;
    lb.deliver(JSON.stringify({ name: 'harness_shared.rare.changed', args: { n: 9 } }));
    expect(events.filter((e) => e.name === 'shared.list')).toHaveLength(2);

    // Hot trailing timer was due at 3100 (first suppressed event at 1100).
    clock.t = 3100;
    timers.fireAll();
    const lists = events.filter((e) => e.name === 'shared.list');
    expect(lists).toHaveLength(3);
    expect(lists[2]).toMatchObject({ ts: 2100 });
    expect(timers.pending).toBe(0);

    await bus.stop();
  });

  // D-012 (papercusp-log-performance-remediation-2026-09-23): under sustained
  // writes the trailing window, not the 90s floor, sets the delivered rate. A
  // per-target override lengthens it for an expensive target only.
  it('a per-target coalesce override slows only that target during a sustained burst, and still delivers the final write', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const policyCalls: Array<[string, string]> = [];
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name) => (name === 'harness_shared.hot.changed' ? ['expensive.list', 'cheap.list'] : []),
      bridgedCoalesceWindowMs: (queryName, sourceName) => {
        policyCalls.push([queryName, sourceName]);
        return queryName === 'expensive.list' ? 10_000 : undefined;
      },
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));
    const count = (name: string) => events.filter((e) => e.name === name).length;

    // One write every 500ms for 20s (41 writes). Elapsed timers fire first at
    // each instant, then the write lands, as with real time.
    for (let t = 1000; t <= 21_000; t += 500) {
      clock.t = t;
      timers.fireAll();
      lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { t } }));
    }

    // Default 2s bound: leading at 1000, then trailing at 3500, 5500, ..., 19500.
    expect(count('cheap.list')).toBe(10);
    // 10s override: leading at 1000, then a single trailing event at 11500.
    expect(count('expensive.list')).toBe(2);

    // The final write is not hidden beyond the window: the pending fire anchored
    // at 11500 is delivered at 21500, carrying the LAST write's timestamp.
    clock.t = 21_500;
    timers.fireAll();
    const expensive = events.filter((e) => e.name === 'expensive.list');
    expect(expensive).toHaveLength(3);
    expect(expensive[2]).toMatchObject({ ts: 21_000 });
    expect(count('cheap.list')).toBe(11);
    expect(timers.pending).toBe(0);

    // The policy sees (queryName, sourceEventName), same order as the dedupe hook.
    expect(policyCalls[0]).toEqual(['expensive.list', 'harness_shared.hot.changed']);
    expect(policyCalls[1]).toEqual(['cheap.list', 'harness_shared.hot.changed']);

    await bus.stop();
  });

  // D-012 invariants for ONE source at every write cadence. The 10s override is
  // a RATE bound (no two deliveries closer than the window) and a STALENESS bound
  // (every write is reflected by a delivery at most one window later). A count at
  // one cadence shows neither, and a live SSE capture cannot attribute events to
  // a source (WI-10004929). The default-window target in the same bus is the
  // calibration: it must meet its own 2s bounds yet VIOLATE the 10s gap, so the
  // gap check is shown to detect a violation instead of passing vacuously.
  it('a per-target coalesce override bounds delivery rate and write staleness for one source at every write cadence', async () => {
    const WINDOW = 10_000;
    const DEFAULT_WINDOW = 2_000;
    const TICK = 50;
    const START = 1000;
    const RUN = 60_000;
    for (const cadence of [50, 500, 1_300, 3_700, 9_950, 12_000]) {
      const clock = { t: START };
      const lb = makeLoopback();
      const timers = makeTimerHarness();
      const bus = createInvalidationBus({
        listen: lb.listen,
        notify: lb.notify,
        now: () => clock.t,
        dedupeWindowMs: 90_000,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        bridge: (name) => (name === 'harness_shared.hot.changed' ? ['expensive.list', 'cheap.list'] : []),
        bridgedCoalesceWindowMs: (queryName) => (queryName === 'expensive.list' ? WINDOW : undefined),
      });
      const delivered: Record<string, Array<{ at: number; ts: number }>> = { 'expensive.list': [], 'cheap.list': [] };
      await bus.subscribe((e) => delivered[e.name]?.push({ at: clock.t, ts: e.ts }));
      const writes: number[] = [];
      // Tick on a fine grid independent of the write cadence. fireAll() runs every
      // pending timer, so a delivery is only as precise as the tick spacing; every
      // write and due time here lands on the 50ms grid, so delivery times are exact.
      for (let t = START; t <= START + RUN + 2 * WINDOW; t += TICK) {
        clock.t = t;
        timers.fireAll();
        if (t <= START + RUN && (t - START) % cadence === 0) {
          writes.push(t);
          lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { t } }));
        }
      }
      const measure = (name: string) => {
        const d = delivered[name];
        const gaps = d.slice(1).map((x, i) => x.at - d[i].at);
        // A write is reflected by the first delivery at or after it carrying its ts or later.
        const staleness = writes.map((w) => {
          const hit = d.find((x) => x.at >= w && x.ts >= w);
          return hit ? hit.at - w : Number.POSITIVE_INFINITY;
        });
        return { minGap: gaps.length ? Math.min(...gaps) : Number.POSITIVE_INFINITY, maxStaleness: Math.max(...staleness) };
      };
      const expensive = measure('expensive.list');
      const cheap = measure('cheap.list');
      const label = `cadence ${cadence}ms`;

      expect(expensive.minGap, label).toBeGreaterThanOrEqual(WINDOW);
      expect(expensive.maxStaleness, label).toBeLessThanOrEqual(WINDOW);
      // The override really holds writes past the default window: that delay is
      // what buys the lower rate.
      expect(expensive.maxStaleness, label).toBeGreaterThan(DEFAULT_WINDOW);

      expect(cheap.minGap, label).toBeGreaterThanOrEqual(DEFAULT_WINDOW);
      expect(cheap.maxStaleness, label).toBeLessThanOrEqual(DEFAULT_WINDOW);
      if (cadence < WINDOW) expect(cheap.minGap, `${label} calibration`).toBeLessThan(WINDOW);

      expect(timers.pending, label).toBe(0);
      await bus.stop();
    }
  });

  it('clamps a per-target coalesce override to MAX_BRIDGE_COALESCE_WINDOW_MS and ignores non-finite values', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name) => (name === 'harness_shared.hot.changed' ? ['huge.list', 'nan.list'] : []),
      // An hour must not hide a write for an hour; NaN must not disable the bound.
      bridgedCoalesceWindowMs: (queryName) =>
        queryName === 'huge.list' ? 3_600_000 : queryName === 'nan.list' ? Number.NaN : undefined,
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));
    const count = (name: string) => events.filter((e) => e.name === name).length;

    lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { n: 0 } }));
    clock.t = 1500;
    lb.deliver(JSON.stringify({ name: 'harness_shared.hot.changed', args: { n: 1 } }));
    expect(count('huge.list')).toBe(1);
    expect(count('nan.list')).toBe(1);

    // NaN falls back to the bus default (2s): trailing at 1500 + 2000.
    clock.t = 3500;
    timers.fireAll();
    expect(count('nan.list')).toBe(2);
    expect(count('huge.list')).toBe(1);

    // The oversized override is clamped to the library ceiling.
    clock.t = 1500 + MAX_BRIDGE_COALESCE_WINDOW_MS - 1;
    timers.fireAll();
    expect(count('huge.list')).toBe(1);
    clock.t = 1500 + MAX_BRIDGE_COALESCE_WINDOW_MS;
    timers.fireAll();
    expect(count('huge.list')).toBe(2);
    expect(timers.pending).toBe(0);

    await bus.stop();
  });

  it('prunes a delayed trailing event even when newer raw events already occupy the ring', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      historyWindowMs: 1_000,
      dedupeWindowMs: 90_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name) => (name === 'harness_shared.widget.changed' ? ['widget.list'] : []),
    });
    await bus.subscribe(() => {});

    lb.deliver(JSON.stringify({ name: 'harness_shared.widget.changed' })); // leading bridge at 1000
    clock.t = 1100;
    lb.deliver(JSON.stringify({ name: 'harness_shared.widget.changed' })); // pending bridge
    clock.t = 2201;
    lb.deliver(JSON.stringify({ name: 'unrelated.changed' })); // newer ring entry
    clock.t = 3100;
    timers.fireAll(); // delayed bridge has source ts=1100, now outside retention

    expect(bus.backfillSince(0).map((event) => event.name)).toEqual(['unrelated.changed']);
    await bus.stop();
  });

  it('bridged SCOPED targets with different args are not cross-suppressed', async () => {
    const clock = { t: 1000 };
    const lb = makeLoopback();
    const timers = makeTimerHarness();
    const bus = createInvalidationBus({
      listen: lb.listen,
      notify: lb.notify,
      now: () => clock.t,
      dedupeWindowMs: 1000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      bridge: (name, args) => {
        const id = (args as { id?: unknown } | undefined)?.id;
        return typeof id === 'string' && name === 'harness_shared.widget.changed'
          ? [{ name: 'widget.byId', args: { id } }]
          : [];
      },
    });
    const events: SyncEvent[] = [];
    await bus.subscribe((e) => events.push(e));

    lb.deliver(JSON.stringify({ name: 'harness_shared.widget.changed', args: { id: 'a' } }));
    lb.deliver(JSON.stringify({ name: 'harness_shared.widget.changed', args: { id: 'b' } }));
    lb.deliver(JSON.stringify({ name: 'harness_shared.widget.changed', args: { id: 'a' } })); // repeat of 'a' — suppressed
    const scoped = events.filter((e) => e.name === 'widget.byId');
    expect(scoped.map((e) => e.args)).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it.each([
    { kind: 'pure invalidation', data: undefined },
    { kind: 'data update', data: [{ id: 1 }] },
  ])('stop() drains an in-flight $kind before stopping the listen source', async ({ data }) => {
    let releaseNotify!: () => void;
    const gate = new Promise<void>((r) => (releaseNotify = r));
    const sent: string[] = [];
    let listenStopped = false;
    const listen: ListenSource = {
      start() {},
      stop() {
        listenStopped = true;
      },
    };
    const notify: NotifySink = {
      async notify(json) {
        await gate; // hold the publish in flight
        sent.push(json);
      },
    };
    const bus = createInvalidationBus({ listen, notify });
    await bus.start();

    let published = false;
    const pending = bus.notifyInvalidate('q.slow', { k: 1 }, data).then(() => { published = true; });
    let stopped = false;
    const stopping = bus.stop().then(() => {
      stopped = true;
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(published).toBe(false);
    expect(stopped).toBe(false); // still draining
    expect(listenStopped).toBe(false);

    releaseNotify();
    await Promise.all([pending, stopping]);
    expect(stopped).toBe(true);
    expect(listenStopped).toBe(true);
    expect(sent.map(json => JSON.parse(json))).toEqual([{ name: 'q.slow', args: { k: 1 }, data }]);
  });
});

/**
 * Per-subscriber interest filter (P-005 of
 * sse-per-client-invalidation-filtering-2026-09-04).
 *
 * The whole point of the seam is that it may only ever drop an event on
 * POSITIVE knowledge — its failure mode is silent staleness, which no suite
 * reliably catches and which users report as "the UI is wrong sometimes"
 * rather than as a bug. So the fail-open cases below are the load-bearing
 * tests, not the happy path.
 */
describe('invalidation-bus — per-subscriber filter', () => {
  /** Subscribe, publish `names` in order, return what this subscriber saw. */
  async function collect(
    filter: ((e: SyncEvent) => boolean) | undefined,
    names: string[],
  ): Promise<string[]> {
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify, now: () => 1000 });
    const seen: string[] = [];
    await bus.subscribe((e) => seen.push(e.name), filter ? { filter } : undefined);
    for (const n of names) await bus.notifyInvalidate(n);
    return seen;
  }

  it('no filter delivers every event — byte-for-byte parity with the pre-filter bus', async () => {
    expect(await collect(undefined, ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('an explicit `false` is the ONLY thing that drops an event', async () => {
    expect(await collect((e) => e.name === 'b', ['a', 'b', 'c'])).toEqual(['b']);
  });

  it('a filter is per-subscriber: one narrow subscriber cannot narrow another', async () => {
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify, now: () => 1000 });
    const narrow: string[] = [];
    const wide: string[] = [];
    await bus.subscribe((e) => narrow.push(e.name), { filter: (e) => e.name === 'b' });
    await bus.subscribe((e) => wide.push(e.name));

    for (const n of ['a', 'b', 'c']) await bus.notifyInvalidate(n);

    expect(narrow).toEqual(['b']);
    expect(wide).toEqual(['a', 'b', 'c']);
  });

  // ---- fail-open cases (D-002) -------------------------------------------

  it('a THROWING filter delivers the event rather than starving its subscriber', async () => {
    const seen = await collect(() => {
      throw new Error('predicate blew up');
    }, ['a', 'b']);
    expect(seen).toEqual(['a', 'b']);
  });

  it('a throwing filter does not break fan-out for the OTHER subscribers', async () => {
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify, now: () => 1000 });
    const before: string[] = [];
    const thrower: string[] = [];
    const after: string[] = [];

    // Registered on BOTH sides of the bad subscriber: a `throw` that escaped
    // the per-subscriber guard would abort the `for` loop and silently starve
    // only the subscribers iterated after it.
    await bus.subscribe((e) => before.push(e.name));
    await bus.subscribe((e) => thrower.push(e.name), {
      filter: () => {
        throw new Error('predicate blew up');
      },
    });
    await bus.subscribe((e) => after.push(e.name));

    await bus.notifyInvalidate('a');

    expect(before).toEqual(['a']);
    expect(thrower).toEqual(['a']); // failed open, per D-002
    expect(after).toEqual(['a']); // the fan-out was never aborted
  });

  it('a predicate that forgets to return delivers the event (the common JS bug fails open)', async () => {
    // The single most common way a JS predicate goes wrong is falling off the
    // end of a branch and implicitly returning `undefined`. Under a plain
    // `if (!wanted)` that would silently starve the client; `!== false` makes
    // it degrade to today's full fan-out instead.
    const forgetful = ((e: SyncEvent) => {
      if (e.name === 'never') return true;
      // no return -> undefined
    }) as (e: SyncEvent) => boolean;

    expect(await collect(forgetful, ['a', 'b'])).toEqual(['a', 'b']);
  });

  it('other falsy returns are not treated as a drop either', async () => {
    const falsy = ((e: SyncEvent) => (e.name === 'a' ? 0 : null)) as unknown as (
      e: SyncEvent,
    ) => boolean;
    expect(await collect(falsy, ['a', 'b'])).toEqual(['a', 'b']);
  });

  /**
   * Falsifiability control (CLAUDE.md § "Proving a guard is falsifiable", the
   * imported-module tier: a deliberately-wrong implementation kept permanently
   * beside a calibration case, rather than a mutation of the shared tree).
   *
   * The two fail-open tests above assert that the bus delivers on `undefined`
   * and other falsy returns. That assertion is only meaningful if a PLAUSIBLE
   * alternative implementation would have failed it — otherwise it is a test
   * that cannot fail, dressed as a guarantee. `Boolean(result)` is precisely
   * the alternative a future reader would reach for while "simplifying"
   * `!== false`, so pin the difference explicitly.
   */
  it('the fail-open rule is not vacuous — the obvious simplification would drop these', () => {
    const naive = (result: unknown): boolean => Boolean(result); // the WRONG rule
    const actual = (result: unknown): boolean => result !== false; // the rule in fanout()

    // Calibration: on the unambiguous verdicts the two agree, so a difference
    // below is really about ambiguity handling and not about a broken control.
    expect([naive(true), actual(true)]).toEqual([true, true]);
    expect([naive(false), actual(false)]).toEqual([false, false]);

    // The ambiguous returns: the naive rule silently starves, the real one sends.
    for (const ambiguous of [undefined, null, 0, '', Number.NaN]) {
      expect(naive(ambiguous)).toBe(false);
      expect(actual(ambiguous)).toBe(true);
    }
  });

  it('close() removes a filtered subscriber like any other', async () => {
    const lb = makeLoopback();
    const bus = createInvalidationBus({ listen: lb.listen, notify: lb.notify, now: () => 1000 });
    const seen: string[] = [];
    const handle = await bus.subscribe((e) => seen.push(e.name), { filter: () => true });

    await bus.notifyInvalidate('a');
    handle.close();
    await bus.notifyInvalidate('b');

    expect(seen).toEqual(['a']);
  });
});
