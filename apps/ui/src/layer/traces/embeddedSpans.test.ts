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
 * Opening a trace on the native Traces tab reads it from OAP only when the list
 * did not bring it. A `queryTraces` row holds the whole trace, so its waterfall
 * is drawn with no further request; a `queryBasicTraces` row is a segment
 * summary, so its trace is read by id. A replayed capture reads nothing, not even
 * a trace the same browser session already read live.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, type Router } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import type { NativeSpan, NativeTraceListRow } from '@/api/client';
import { i18n } from '@/i18n';
import { useLayerSelectionStore } from '@/state/layerSelection';
import TraceDetailCard from '@/render/widgets/TraceDetailCard.vue';
import LayerTracesView from './LayerTracesView.vue';

const SERVICE = { id: 'c29uZ3M=.1', name: 'songs', normal: true };

function span(traceId: string, endpointName: string): NativeSpan {
  return {
    traceId,
    segmentId: `${traceId}-segment`,
    spanId: 0,
    parentSpanId: -1,
    refs: [],
    serviceCode: SERVICE.name,
    serviceInstanceName: 'songs-1',
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_000_042,
    endpointName,
    type: 'Entry',
    peer: '',
    component: 'Tomcat',
    isError: false,
    layer: 'Http',
    tags: [],
    logs: [],
    attachedEvents: [],
  };
}

function row(traceId: string, extra: Partial<NativeTraceListRow> = {}): NativeTraceListRow {
  return {
    key: `${traceId}-segment`,
    segmentId: `${traceId}-segment`,
    endpointNames: [`/${traceId}`],
    duration: 42,
    start: '1700000000000',
    isError: false,
    traceIds: [traceId],
    ...extra,
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** A BFF that lists `traces` through `api`, recording the ids read one by one. */
function fakeBff(api: 'queryTraces' | 'queryBasicTraces', traces: NativeTraceListRow[], incomplete?: string) {
  const readById: string[] = [];
  const fetchSpy = vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input), 'http://ui').pathname;
    if (path.endsWith('/services')) {
      return jsonResponse({ services: [{ ...SERVICE, group: '' }], reachable: true });
    }
    if (path.endsWith('/traces')) {
      return jsonResponse({
        generatedAt: 0,
        source: 'native',
        native: { source: 'native', api, traces, hasNext: false, reachable: true, ...(incomplete ? { incomplete } : {}) },
      });
    }
    if (path.startsWith('/api/trace/')) {
      const traceId = decodeURIComponent(path.slice('/api/trace/'.length));
      readById.push(traceId);
      return jsonResponse({
        generatedAt: 0,
        source: 'native',
        native: { source: 'native', api, traceId, spans: [span(traceId, '/read-by-id')], reachable: true },
      });
    }
    return jsonResponse({});
  });
  return { fetchSpy, readById };
}

let router: Router;
let pinia: ReturnType<typeof createPinia>;
let wrapper: VueWrapper | null = null;

async function runTracesTab(): Promise<VueWrapper> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  wrapper = mount(LayerTracesView, {
    props: { layerKey: 'general' },
    global: { plugins: [pinia, router, i18n, [VueQueryPlugin, { queryClient }]] },
  });
  await flushPromises();
  await wrapper.get('.tr-run-btn').trigger('click');
  await flushPromises();
  return wrapper;
}

async function open(w: VueWrapper, index: number): Promise<void> {
  await w.findAll('.tr-row-card')[index]!.trigger('click');
  await flushPromises();
}

function shownSpans(w: VueWrapper): string[] {
  return w.findComponent(TraceDetailCard).props('spans').map((s: NativeSpan) => s.endpointName);
}

beforeEach(async () => {
  pinia = createPinia();
  setActivePinia(pinia);
  router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
  });
  await router.push('/layer/general/trace');
  await router.isReady();
  useLayerSelectionStore().setService(SERVICE.id);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
});

describe('Traces tab — opening a trace reads it only when the list did not bring it', () => {
  it('draws a queryTraces row from its own spans, with no read by id', async () => {
    const bff = fakeBff('queryTraces', [
      row('first', { spans: [span('first', '/in-the-list/first')] }),
      row('second', { spans: [span('second', '/in-the-list/second')] }),
    ]);
    vi.stubGlobal('fetch', bff.fetchSpy);
    const w = await runTracesTab();

    await open(w, 0);
    expect(shownSpans(w)).toEqual(['/in-the-list/first']);
    // From one open trace to another, the detail stays open throughout.
    await open(w, 1);
    expect(shownSpans(w)).toEqual(['/in-the-list/second']);

    expect(w.text()).toContain('Full traces are returned inline.');
    expect(bff.readById).toEqual([]);
  });

  it.each(['queryBasicTraces', 'queryTraces'] as const)('reads a %s row without spans by its trace id', async (api) => {
    const bff = fakeBff(api, [row('first')]);
    vi.stubGlobal('fetch', bff.fetchSpy);
    const w = await runTracesTab();

    await open(w, 0);

    expect(w.text()).not.toContain('Full traces are returned inline.');
    expect(bff.readById).toEqual(['first']);
    expect(shownSpans(w)).toEqual(['/read-by-id']);
  });

  it('reads another trace id picked in the open detail', async () => {
    const bff = fakeBff('queryTraces', [
      row('first', { traceIds: ['first', 'other'], spans: [span('first', '/in-the-list/first')] }),
    ]);
    vi.stubGlobal('fetch', bff.fetchSpy);
    const w = await runTracesTab();
    await open(w, 0);

    await w.get('.trace-id-select').setValue('other');
    await flushPromises();

    expect(bff.readById).toEqual(['other']);
    expect(shownSpans(w)).toEqual(['/read-by-id']);
  });
});

describe('Traces tab — a list OAP stopped before the end', () => {
  it('says so over the traces that arrived', async () => {
    vi.stubGlobal('fetch', fakeBff('queryTraces', [row('first', { spans: [span('first', '/a')] })], 'storage is gone').fetchSpy);
    const w = await runTracesTab();
    expect(w.findAll('.tr-row-card')).toHaveLength(1);
    expect(w.get('.banner.err').text()).toMatch(/^OAP stopped before the end, so traces may be missing\.\s+storage is gone$/);
  });
});

describe('Traces tab — a replayed capture shows only what it captured', () => {
  const NOT_CAPTURED = 'No spans were captured for this trace';

  /** A replay of `captured`, in a session that already read every id in
   *  `readLive` from OAP. */
  async function replay(captured: NativeTraceListRow, readLive: string[]) {
    const bff = fakeBff('queryBasicTraces', []);
    vi.stubGlobal('fetch', bff.fetchSpy);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const traceId of readLive) {
      queryClient.setQueryData(['trace-detail', traceId, 'native', null], {
        generatedAt: 0,
        source: 'native',
        native: { source: 'native', api: 'queryBasicTraces', traceId, spans: [span(traceId, '/live')], reachable: true },
      });
    }
    wrapper = mount(LayerTracesView, {
      props: {
        layerKey: 'general',
        embedded: true,
        focusService: SERVICE.name,
        focusServiceId: SERVICE.id,
        replay: true,
        replayData: {
          generatedAt: 0,
          source: 'native',
          native: { source: 'native', api: 'queryBasicTraces', traces: [captured], hasNext: false, reachable: true },
        },
      },
      global: { plugins: [pinia, router, i18n, [VueQueryPlugin, { queryClient }]] },
    });
    await flushPromises();
    await open(wrapper, 0);
    return { w: wrapper, bff };
  }

  it('says a trace was not captured, though the session read it live', async () => {
    const { w, bff } = await replay(row('first', { spans: [] }), ['first']);

    expect(w.text()).toContain(NOT_CAPTURED);
    expect(shownSpans(w)).toEqual([]);
    expect(bff.readById).toEqual([]);
  });

  it('says so for another trace id picked in the open detail', async () => {
    const { w, bff } = await replay(
      row('first', { traceIds: ['first', 'other'], spans: [span('first', '/captured')] }),
      ['first', 'other'],
    );
    expect(shownSpans(w)).toEqual(['/captured']);

    await w.get('.trace-id-select').setValue('other');
    await flushPromises();

    expect(w.text()).toContain(NOT_CAPTURED);
    expect(shownSpans(w)).toEqual([]);
    expect(bff.readById).toEqual([]);
  });
});
