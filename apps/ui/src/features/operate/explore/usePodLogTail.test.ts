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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { PodLogFollow } from '@/api/scopes/log';

const mocks = vi.hoisted(() => ({ followPodLogs: vi.fn() }));
vi.mock('@/api/client', () => ({ bff: { log: { followPodLogs: mocks.followPodLogs } } }));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (s: string) => s }) }));

const { usePodLogTail } = await import('./usePodLogTail');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ok) => { resolve = ok; });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

function mountTail(runOnce: () => Promise<void> = vi.fn(async () => {})) {
  const windowSeconds = ref(60);
  const pod = ref('pod-a');
  const refs = {
    hasQueried: ref(false),
    errorMsg: ref<string | null>(null),
    podErrorReason: ref<string | null>(null),
    intervalSeconds: ref(2),
  };
  const invalidateRun = vi.fn();
  const publish = vi.fn();
  let tail!: ReturnType<typeof usePodLogTail>;
  const wrapper = mount(defineComponent({
    setup() {
      tail = usePodLogTail({
        logSource: ref('pods'),
        canRun: ref(true),
        target: () => ({
          layer: 'k8s',
          body: { serviceInstanceId: pod.value, container: 'app', windowSeconds: windowSeconds.value },
        }),
        publish,
        retargetWatch: [pod],
        windowWatch: [windowSeconds],
        filterWatch: [],
        runOnce,
        invalidateRun,
        ...refs,
      });
      return () => h('div');
    },
  }));
  return { tail, wrapper, windowSeconds, pod, publish, invalidateRun, ...refs };
}

describe('usePodLogTail when OAP streams the log', () => {
  it('says that the container stopped until the conditions change', async () => {
    mocks.followPodLogs.mockReset().mockResolvedValue({
      outcome: 'open',
      events: (async function* () {
        yield { type: 'open' as const, silenceMs: 30_000 };
        yield { type: 'end' as const, reason: 'SOURCE_ENDED' as const };
      })(),
    } satisfies PodLogFollow);
    const { tail, wrapper, windowSeconds } = mountTail();
    tail.startTail();
    await flushPromises();
    expect(tail.ended.value).toBe(true);
    windowSeconds.value = 300;
    await flushPromises();
    expect(tail.ended.value).toBe(false);
    expect(tail.tailing.value).toBe(false);
    wrapper.unmount();
  });

  it('follows it without polling, and starts over under a new window', async () => {
    const signals: AbortSignal[] = [];
    mocks.followPodLogs.mockReset().mockImplementation((_l: string, _b: unknown, signal: AbortSignal): Promise<PodLogFollow> => {
      signals.push(signal);
      return Promise.resolve({
        outcome: 'open',
        events: (async function* () {
          yield { type: 'open' as const, silenceMs: 30_000 };
          await new Promise(() => {});
        })(),
      });
    });
    const runOnce = vi.fn(async () => {});
    const { tail, wrapper, windowSeconds, pod, hasQueried } = mountTail(runOnce);
    tail.startTail();
    expect(tail.reading.value).toBe(true);
    await flushPromises();
    expect(tail.reading.value).toBe(false);
    expect(tail.polling.value).toBe(false);
    expect(hasQueried.value).toBe(true);

    windowSeconds.value = 300;
    await flushPromises();
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(mocks.followPodLogs.mock.calls[1]?.[1]).toMatchObject({ windowSeconds: 300 });

    // Another pod is another log: the tail stops rather than jumping to it.
    pod.value = 'pod-b';
    await flushPromises();
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    expect(tail.tailing.value).toBe(false);
    expect(runOnce).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([
    [{ outcome: 'refused', reason: 'no such pod' }, 'podErrorReason', 'no such pod'],
    [{ outcome: 'unreachable', error: 'OAP is gone' }, 'errorMsg', 'OAP is gone'],
  ] as const)('puts %o where the pane shows it', async (answer, where, text) => {
    mocks.followPodLogs.mockReset().mockResolvedValue(answer);
    const mounted = mountTail();
    mounted.tail.startTail();
    await flushPromises();
    expect(mounted[where].value).toBe(text);
    expect(mounted.tail.tailing.value).toBe(false);
    mounted.wrapper.unmount();
  });
});

describe('usePodLogTail when OAP does not stream the log', () => {
  it('does not poll beside a stream that is being opened', async () => {
    vi.useFakeTimers();
    mocks.followPodLogs.mockReset().mockResolvedValueOnce({ outcome: 'unavailable' });
    const runOnce = vi.fn(async () => {});
    const { tail, wrapper, windowSeconds, intervalSeconds } = mountTail(runOnce);
    tail.startTail();
    await vi.advanceTimersByTimeAsync(0);
    expect(runOnce).toHaveBeenCalledTimes(1);

    let open!: (answer: PodLogFollow) => void;
    mocks.followPodLogs.mockReturnValueOnce(new Promise((ok) => { open = ok; }));
    windowSeconds.value = 300;
    await nextTick();
    intervalSeconds.value = 5;
    await nextTick();
    open({ outcome: 'open', events: (async function* () {
      yield { type: 'open' as const, silenceMs: 60_000 };
      await new Promise(() => {});
    })() });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(tail.polling.value).toBe(false);
    expect(runOnce).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('serializes ticks for one condition but starts a changed condition immediately', async () => {
    vi.useFakeTimers();
    mocks.followPodLogs.mockReset().mockResolvedValue({ outcome: 'unavailable' });
    const first = deferred();
    const second = deferred();
    const runOnce = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { tail, wrapper, windowSeconds, invalidateRun } = mountTail(runOnce);

    tail.startTail();
    await vi.advanceTimersByTimeAsync(0);
    expect(tail.polling.value).toBe(true);
    expect(runOnce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runOnce).toHaveBeenCalledTimes(1);

    windowSeconds.value = 300;
    await nextTick();
    await vi.advanceTimersByTimeAsync(0);
    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(tail.tailing.value).toBe(true);
    expect(invalidateRun).toHaveBeenCalled();

    second.resolve();
    await Promise.resolve();
    first.resolve();
    await Promise.resolve();
    expect(tail.tailing.value).toBe(true);
    wrapper.unmount();
  });

  it('polls at the new interval without asking for a stream again', async () => {
    vi.useFakeTimers();
    mocks.followPodLogs.mockReset().mockResolvedValue({ outcome: 'unavailable' });
    const runOnce = vi.fn(async () => {});
    const { tail, wrapper, intervalSeconds } = mountTail(runOnce);
    tail.startTail();
    await vi.advanceTimersByTimeAsync(0);
    intervalSeconds.value = 10;
    await nextTick();
    runOnce.mockClear();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(runOnce).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(mocks.followPodLogs).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});
