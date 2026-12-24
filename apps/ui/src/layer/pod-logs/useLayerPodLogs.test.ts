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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { PodLogFollowEvent } from '@skywalking-horizon-ui/api-client';
import type { PodContainersResponse, PodLogsResponse } from '@/api/scopes/log';

const mocks = vi.hoisted(() => ({
  podContainers: vi.fn(),
  podLogs: vi.fn(),
  followPodLogs: vi.fn(),
}));

vi.mock('@/api/client', () => ({ bff: { log: mocks } }));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (s: string) => s }) }));

const { useLayerPodLogs } = await import('./useLayerPodLogs');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function containers(names: string[]): PodContainersResponse {
  return { containers: names, errorReason: null, reachable: true, generatedAt: 1 };
}

function logs(content: string): PodLogsResponse {
  return {
    lines: [{ content, timestamp: 1 }],
    errorReason: null,
    reachable: true,
    generatedAt: 1,
    window: { start: '0', end: '1', step: 'SECOND' },
  };
}

function mountPodLogs() {
  const layer = ref('k8s');
  const instance = ref<string | null>(null);
  let api!: ReturnType<typeof useLayerPodLogs>;
  const Host = defineComponent({
    setup() {
      api = useLayerPodLogs(layer, instance);
      return () => h('div');
    },
  });
  const wrapper = mount(Host);
  return { api, instance, layer, wrapper };
}

beforeEach(() => {
  mocks.podContainers.mockReset();
  mocks.podLogs.mockReset();
  mocks.followPodLogs.mockReset();
  mocks.followPodLogs.mockResolvedValue({ outcome: 'unavailable' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useLayerPodLogs request ownership', () => {
  it('does not let a slow old pod replace the new pod container list', async () => {
    const podA = deferred<PodContainersResponse>();
    const podB = deferred<PodContainersResponse>();
    mocks.podContainers.mockImplementation((_layer: string, id: string) => (
      id === 'pod-a' ? podA.promise : podB.promise
    ));
    const { api, instance, wrapper } = mountPodLogs();

    instance.value = 'pod-a';
    await nextTick();
    instance.value = 'pod-b';
    await nextTick();

    podB.resolve(containers(['app-b']));
    await flushPromises();
    expect(api.containers.value).toEqual(['app-b']);
    expect(api.selectedContainer.value).toBe('app-b');

    podA.resolve(containers(['app-a']));
    await flushPromises();
    expect(api.containers.value).toEqual(['app-b']);
    expect(api.selectedContainer.value).toBe('app-b');
    wrapper.unmount();
  });

  it('serializes one polling target and discards its reply after a filter switch', async () => {
    vi.useFakeTimers();
    mocks.podContainers.mockResolvedValue(containers(['app']));
    const oldPoll = deferred<PodLogsResponse>();
    const newPoll = deferred<PodLogsResponse>();
    mocks.podLogs
      .mockReturnValueOnce(oldPoll.promise)
      .mockReturnValueOnce(newPoll.promise);
    const { api, instance, wrapper } = mountPodLogs();
    instance.value = 'pod-a';
    await nextTick();
    await flushPromises();

    api.startTail();
    await flushPromises();
    expect(api.polling.value).toBe(true);
    expect(mocks.podLogs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.podLogs).toHaveBeenCalledTimes(1);

    api.keywords.value = ['ERROR'];
    await flushPromises();
    expect(mocks.podLogs).toHaveBeenCalledTimes(2);
    expect(mocks.podLogs.mock.calls[1]?.[1]).toMatchObject({
      serviceInstanceId: 'pod-a',
      container: 'app',
      keywordsOfContent: ['ERROR'],
    });

    // The one nobody waits for ends, and with it the read in OAP.
    const signals = mocks.podLogs.mock.calls.map((call) => (call[2] as AbortSignal).aborted);
    expect(signals).toEqual([true, false]);

    newPoll.resolve(logs('new-filter-result'));
    await flushPromises();
    expect(api.lines.value.map((line) => line.content)).toEqual(['new-filter-result']);

    oldPoll.resolve(logs('stale-result'));
    await flushPromises();
    expect(api.lines.value.map((line) => line.content)).toEqual(['new-filter-result']);

    api.stopTail();
    api.selectedContainer.value = 'sidecar';
    await nextTick();
    expect(api.lines.value).toEqual([]);
    expect(api.lastUpdatedAt.value).toBeNull();
    wrapper.unmount();
  });
});

describe('useLayerPodLogs polling', () => {
  async function polled() {
    vi.useFakeTimers();
    mocks.podContainers.mockResolvedValue(containers(['app']));
    const mounted = mountPodLogs();
    mounted.instance.value = 'pod-a';
    await vi.advanceTimersByTimeAsync(0);
    mounted.api.startTail();
    await vi.advanceTimersByTimeAsync(0);
    return mounted;
  }

  it('says when a window broke off, until one does not', async () => {
    mocks.podLogs.mockResolvedValueOnce({ ...logs('one'), incomplete: 'Kubernetes went away' }).mockResolvedValue(logs('two'));
    const { api, wrapper } = await polled();
    expect(api.lines.value).toHaveLength(1);
    expect(api.incomplete.value).toBe('Kubernetes went away');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.incomplete.value).toBeNull();
    wrapper.unmount();
  });

  it('does not go on beside a stream that is being opened', async () => {
    mocks.podLogs.mockResolvedValue(logs('one'));
    const { api, wrapper } = await polled();
    expect(mocks.podLogs).toHaveBeenCalledTimes(1);
    let open!: (answer: unknown) => void;
    mocks.followPodLogs.mockReturnValueOnce(new Promise((ok) => { open = ok; }));
    api.windowSeconds.value = 300;
    await nextTick();
    api.intervalSeconds.value = 10;
    await nextTick();
    open({ outcome: 'open', events: (async function* () {
      yield { type: 'open', silenceMs: 60_000 };
      await new Promise(() => {});
    })() });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.polling.value).toBe(false);
    expect(mocks.podLogs).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});

describe('useLayerPodLogs following a stream', () => {
  /** Answers the follow with these events and leaves the stream open. */
  function streams(...events: PodLogFollowEvent[]): void {
    mocks.followPodLogs.mockImplementation(() => Promise.resolve({
      outcome: 'open',
      events: (async function* () {
        yield { type: 'open', silenceMs: 30_000 };
        yield* events;
        await new Promise(() => {});
      })(),
    }));
  }

  async function started(...events: PodLogFollowEvent[]) {
    vi.useFakeTimers();
    streams(...events);
    mocks.podContainers.mockResolvedValue(containers(['app', 'sidecar']));
    const mounted = mountPodLogs();
    mounted.instance.value = 'pod-a';
    await vi.advanceTimersByTimeAsync(0);
    mounted.api.startTail();
    await vi.advanceTimersByTimeAsync(500);
    return mounted;
  }

  it('shows the lines and never polls', async () => {
    const { api, wrapper } = await started({ type: 'lines', lines: [{ content: 'hello', timestamp: 1 }] });
    expect(api.lines.value.map((l) => l.content)).toEqual(['hello']);
    expect(api.polling.value).toBe(false);
    expect(api.reading.value).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.podLogs).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('clears the pane and follows the other container when it is picked', async () => {
    const { api, wrapper } = await started({ type: 'lines', lines: [{ content: 'hello', timestamp: 1 }] });
    streams();
    api.selectedContainer.value = 'sidecar';
    await vi.advanceTimersByTimeAsync(0);
    expect(api.lines.value).toEqual([]);
    expect(api.tailing.value).toBe(true);
    expect(mocks.followPodLogs.mock.lastCall?.[1]).toMatchObject({ container: 'sidecar' });
    wrapper.unmount();
  });

  it('ends the stream when the container is unpicked', async () => {
    const { api, wrapper } = await started({ type: 'lines', lines: [{ content: 'hello', timestamp: 1 }] });
    const signal = mocks.followPodLogs.mock.lastCall?.[2] as AbortSignal;
    api.selectedContainer.value = null;
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(true);
    expect(api.tailing.value).toBe(false);
    expect(api.lines.value).toEqual([]);
    wrapper.unmount();
  });

  it('says that the container stopped, and forgets it at the next Start', async () => {
    const { api, wrapper } = await started(
      { type: 'lines', lines: [{ content: 'bye', timestamp: 1 }] },
      { type: 'end', reason: 'SOURCE_ENDED' },
    );
    expect(api.ended.value).toBe(true);
    expect(api.tailing.value).toBe(false);
    expect(api.errorReason.value).toBeNull();
    expect(api.lines.value).toHaveLength(1);
    streams();
    api.startTail();
    expect(api.ended.value).toBe(false);
    expect(api.lines.value).toEqual([]);
    wrapper.unmount();
  });
});
