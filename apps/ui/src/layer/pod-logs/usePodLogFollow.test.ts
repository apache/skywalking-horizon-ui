/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * What an operator who watches a log relies on: every line once and in order
 * across reopened streams, nothing from a stream that is no longer theirs, and
 * a word when the log stops for good.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, type EffectScope } from 'vue';
import type { PodLogFollowEvent } from '@skywalking-horizon-ui/api-client';
import type { PodLogFollow, PodLogFollowRequest, PodLogLine } from '@/api/scopes/log';
import type { PodLogStop } from './usePodLogFollow';

const mocks = vi.hoisted(() => ({ followPodLogs: vi.fn() }));
vi.mock('@/api/client', () => ({ bff: { log: { followPodLogs: mocks.followPodLogs } } }));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (s: string) => s }) }));

const { MAX_LINES, usePodLogFollow } = await import('./usePodLogFollow');

/** One stream the test writes by hand. */
class Stream {
  private queue: Array<PodLogFollowEvent | Error | null> = [];
  private wake: (() => void) | null = null;
  constructor(readonly body: PodLogFollowRequest, readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => this.push(signal.reason as Error));
  }
  push(...items: Array<PodLogFollowEvent | Error | null>): void {
    this.queue.push(...items);
    this.wake?.();
  }
  lines(...at: number[]): void {
    this.push({ type: 'lines', lines: at.map((s) => line(s)) });
  }
  async *events(): AsyncGenerator<PodLogFollowEvent, void> {
    for (;;) {
      while (this.queue.length === 0) await new Promise<void>((r) => { this.wake = r; });
      const next = this.queue.shift()!;
      if (next instanceof Error) throw next;
      if (next === null) return;
      yield next;
    }
  }
}

const line = (second: number, content = `line ${second}`): PodLogLine => ({ timestamp: second * 1000, content });
const OPEN: PodLogFollowEvent = { type: 'open', silenceMs: 30_000 };
const REQUEST = { serviceInstanceId: 'pod', container: 'app', windowSeconds: 60 };

let streams: Stream[];
let scope: EffectScope;
let shown: { lines: PodLogLine[]; dropped: number };
let stops: PodLogStop[];
let unavailable: number;
let follow: ReturnType<typeof usePodLogFollow>;

function visible(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'hidden', { configurable: true, value: state === 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}

const settle = (ms = 200): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const seconds = (): number[] => shown.lines.map((l) => (l.timestamp ?? 0) / 1000);
const latest = (): Stream => streams.at(-1)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000_000);
  streams = [];
  stops = [];
  unavailable = 0;
  shown = { lines: [], dropped: 0 };
  mocks.followPodLogs.mockReset();
  mocks.followPodLogs.mockImplementation((_layer: string, body: PodLogFollowRequest, signal: AbortSignal): Promise<PodLogFollow> => {
    const stream = new Stream(body, signal);
    streams.push(stream);
    return Promise.resolve({ outcome: 'open', events: stream.events() });
  });
  scope = effectScope();
  follow = scope.run(() => usePodLogFollow({
    publish: (lines, dropped) => { shown = { lines, dropped }; },
    opened: () => {},
    unavailable: () => { unavailable += 1; },
    stopped: (why) => { stops.push(why); },
  }))!;
});
afterEach(() => {
  scope.stop();
  visible('visible');
  vi.useRealTimers();
});

describe('following a log', () => {
  it('shows the window, then the lines that follow', async () => {
    follow.start('k8s', REQUEST);
    expect(follow.reading.value).toBe(true);
    expect(latest().body).toEqual(REQUEST);
    latest().push(OPEN);
    await settle();
    expect(follow.reading.value).toBe(false);
    latest().lines(1, 2);
    await settle();
    expect(seconds()).toEqual([1, 2]);
    latest().lines(3);
    await settle();
    expect(seconds()).toEqual([1, 2, 3]);
  });

  it('keeps the newest lines and counts the ones it let go', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(...Array.from({ length: MAX_LINES }, (_, i) => i + 1));
    await settle();
    expect(shown.dropped).toBe(0);
    latest().lines(MAX_LINES + 1, MAX_LINES + 2);
    await settle();
    expect(shown.lines).toHaveLength(MAX_LINES);
    expect(shown.dropped).toBe(2);
    expect(seconds()[0]).toBe(3);
    expect(seconds().at(-1)).toBe(MAX_LINES + 2);
  });

  it('starts over under a new target and lets nothing of the old one in', async () => {
    follow.start('k8s', REQUEST);
    const old = latest();
    old.push(OPEN);
    old.lines(1);
    await settle();
    follow.start('k8s', { ...REQUEST, container: 'sidecar' });
    expect(shown.lines).toEqual([]);
    expect(old.signal.aborted).toBe(true);
    old.lines(2);
    latest().push(OPEN);
    latest().lines(7);
    await settle();
    expect(seconds()).toEqual([7]);
    expect(stops).toEqual([]);
  });

  it('shows what has arrived when it is paused', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(1, 2);
    await settle(10);
    expect(seconds()).toEqual([]);
    follow.pause();
    expect(seconds()).toEqual([1, 2]);
    expect(latest().signal.aborted).toBe(true);
  });

  it('ends the stream when it is stopped, and with the page', async () => {
    follow.start('k8s', REQUEST);
    follow.stop();
    expect(latest().signal.aborted).toBe(true);
    follow.start('k8s', REQUEST);
    scope.stop();
    expect(latest().signal.aborted).toBe(true);
    await settle();
    expect(stops).toEqual([]);
  });
});

describe('a stream that ends while the log goes on', () => {
  async function following(...at: number[]): Promise<void> {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(...at);
    await settle(11_000);
  }

  it('goes on after a time limit that was short, without a word', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(1);
    await settle(1_000);
    latest().push({ type: 'end', reason: 'TIME_LIMIT' });
    await settle();
    expect(streams).toHaveLength(2);
    expect(follow.reading.value).toBe(false);
    expect(stops).toEqual([]);
  });

  it('keeps the lines it holds when the next stream breaks before it sent them again', async () => {
    await following(2, 3.1, 3.8);
    latest().push(null);
    await settle();
    latest().push(OPEN);
    latest().lines(3.1);
    await settle(11_000);
    expect(seconds()).toEqual([2, 3.1, 3.8]);
    latest().push(null);
    await settle();
    latest().push(OPEN);
    latest().lines(3.1, 3.8, 4);
    await settle();
    expect(seconds()).toEqual([2, 3.1, 3.8, 4]);
  });

  it('tells a line written twice in a millisecond from one that arrives again', async () => {
    await following(3, 3);
    latest().push({ type: 'end', reason: 'TIME_LIMIT' });
    await settle();
    latest().push(OPEN);
    latest().lines(3, 3, 3);
    await settle();
    expect(seconds()).toEqual([3, 3, 3]);
  });

  it('leaves out what it let go of, when a second held more than the pane', async () => {
    // Twelve lines a millisecond, so the oldest one held shares its own.
    const at = Array.from({ length: MAX_LINES + 2 }, (_, i) => 5 + Math.floor(i / 12) / 1000);
    await following(...at);
    expect(shown.dropped).toBe(2);
    latest().push({ type: 'end', reason: 'TIME_LIMIT' });
    await settle();
    latest().push(OPEN);
    latest().lines(...at, 6);
    await settle();
    expect(shown.lines).toHaveLength(MAX_LINES);
    expect(shown.dropped).toBe(3);
    expect(seconds().at(-1)).toBe(6);
  });

  it("goes on after a time limit from the last second, showing its lines once", async () => {
    await following(1, 2, 3);
    latest().push({ type: 'end', reason: 'TIME_LIMIT' });
    await settle();
    expect(streams).toHaveLength(2);
    expect(latest().body).toEqual({ ...REQUEST, sinceMs: 3_000 });
    latest().push(OPEN);
    await settle();
    // Nothing goes away while the second is on its way again.
    expect(seconds()).toEqual([1, 2, 3]);
    latest().lines(3, 3.5, 4);
    await settle();
    expect(seconds()).toEqual([1, 2, 3, 3.5, 4]);
    expect(stops).toEqual([]);
  });

  it('goes back to where it started when the container has written nothing', async () => {
    await following();
    latest().push({ type: 'end', reason: 'TIME_LIMIT' });
    await settle();
    expect(latest().body.sinceMs).toBeUndefined();
    // The 60 seconds of the window and the 11 it followed.
    expect(latest().body.windowSeconds).toBeGreaterThanOrEqual(71);
    expect(latest().body.windowSeconds).toBeLessThanOrEqual(73);
  });

  it.each([
    ['the connection just ends', null],
    ['OAP reports a failure', { type: 'error', message: 'storage is gone' } as PodLogFollowEvent],
  ])('opens it again when %s', async (_name, last) => {
    await following(1);
    latest().push(last);
    await settle();
    expect(streams).toHaveLength(2);
    expect(stops).toEqual([]);
  });

  it('opens it again when nothing arrives any more, not even a sign of life', async () => {
    await following(1);
    latest().push({ type: 'alive' });
    await settle(39_000);
    expect(streams).toHaveLength(1);
    await settle(2_000);
    expect(streams).toHaveLength(2);
  });

  it.each([
    ['what was sent before arrives', { type: 'alive' } as PodLogFollowEvent],
    ['the connection is gone', null],
  ])('reads the window afresh after a long sleep with the page open, when %s', async (_name, first) => {
    await following(1, 2);
    vi.setSystemTime(Date.now() + 40 * 60_000);
    latest().push(first);
    await settle();
    expect(streams).toHaveLength(2);
    expect(latest().body).toEqual(REQUEST);
    expect(shown.lines).toEqual([]);
    expect(stops).toEqual([]);
  });

  it('gives up on a stream that breaks at once, and says why', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(1);
    latest().push({ type: 'error', message: 'Kubernetes went away' });
    await settle();
    expect(streams).toHaveLength(1);
    expect(stops).toEqual([{ kind: 'failed', reason: 'Kubernetes went away' }]);
    // The line that came before the failure is not lost with it.
    expect(seconds()).toEqual([1]);
  });
});

describe('a log that is over, or never was', () => {
  it('says that the container stopped and keeps its lines', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(1, 2);
    latest().push({ type: 'end', reason: 'SOURCE_ENDED' });
    await settle();
    expect(stops).toEqual([{ kind: 'ended' }]);
    expect(seconds()).toEqual([1, 2]);
  });

  it.each([
    [{ outcome: 'refused', reason: 'no such container' }, { kind: 'refused', reason: 'no such container' }],
    [{ outcome: 'unreachable', error: 'ECONNREFUSED' }, { kind: 'failed', reason: 'ECONNREFUSED' }],
  ] as Array<[PodLogFollow, PodLogStop]>)('passes the reason on: %o', async (answer, stop) => {
    mocks.followPodLogs.mockResolvedValueOnce(answer);
    follow.start('k8s', REQUEST);
    await settle();
    expect(stops).toEqual([stop]);
    expect(follow.reading.value).toBe(false);
  });

  it('leaves polling to the page when OAP does not stream', async () => {
    mocks.followPodLogs.mockResolvedValueOnce({ outcome: 'unavailable' });
    follow.start('k8s', REQUEST);
    await settle();
    expect(unavailable).toBe(1);
    expect(stops).toEqual([]);
  });
});

describe('a browser tab nobody looks at', () => {
  it('gives its connection back after a while, and goes on when it is shown', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(1, 2);
    await settle();
    visible('hidden');
    await settle(20_000);
    expect(latest().signal.aborted).toBe(false);
    await settle(11_000);
    expect(latest().signal.aborted).toBe(true);
    expect(streams).toHaveLength(1);
    visible('visible');
    expect(streams).toHaveLength(2);
    expect(latest().body.sinceMs).toBe(2_000);
    latest().push(OPEN);
    latest().lines(2, 9);
    await settle();
    expect(seconds()).toEqual([1, 2, 9]);
    expect(stops).toEqual([]);
  });

  it('keeps the stream when it is only away for a moment', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    visible('hidden');
    await settle(5_000);
    visible('visible');
    await settle(20_000);
    expect(streams).toHaveLength(1);
    expect(latest().signal.aborted).toBe(false);
  });

  it('reads the window afresh when the hole is longer than OAP goes back', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    latest().lines(1, 2);
    await settle();
    visible('hidden');
    await settle(32 * 60_000);
    visible('visible');
    expect(shown.lines).toEqual([]);
    expect(latest().body).toEqual(REQUEST);
  });

  it('does not come back to life after it was stopped while hidden', async () => {
    follow.start('k8s', REQUEST);
    latest().push(OPEN);
    visible('hidden');
    await settle(31_000);
    follow.stop();
    visible('visible');
    await settle();
    expect(streams).toHaveLength(1);
  });
});
