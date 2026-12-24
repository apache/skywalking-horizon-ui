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
 * What the list says about itself: the API it was read from, the limit that
 * ended it, and that it broke off. A list that keeps any of these to itself
 * looks like the whole answer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import type { TraceQLTraceListResponse } from '@skywalking-horizon-ui/api-client';

const mocks = vi.hoisted(() => ({ search: vi.fn(), probeAnswers: true }));
vi.mock('@/api/client', () => ({
  bffClient: {
    traceql: {
      search: mocks.search,
      sources: async () => [{ ds: 'otlp', url: 'http://oap:3200/otlp', configured: true, reachable: mocks.probeAnswers }],
      tags: async () => ({ scopes: [] }),
      tagValues: async () => ({ values: [] }),
      trace: async () => ({ ds: 'otlp', traceId: '', spans: [], reachable: true, notFound: true }),
    },
  },
}));
vi.mock('./TraceQLEditor.vue', () => ({ default: { template: '<div />' } }));
vi.mock('./TraceQLTraceDetail.vue', () => ({ default: { template: '<div />' } }));

import en from '@/i18n/locales/en.json';
import LayerTraceQLView from './LayerTraceQLView.vue';

const TRACE = {
  traceId: 'a'.repeat(32), rootService: 'shop', rootName: 'GET /cart', startMs: 1_700_000_000_000, durationMs: 90,
  spanCount: 1, services: ['shop'], isError: true,
};
let wrapper: VueWrapper;

/** The head and the body of the list, once the query was run. */
async function listOf(answer: Partial<TraceQLTraceListResponse>): Promise<VueWrapper> {
  mocks.search.mockResolvedValue({ ds: 'otlp', traces: [TRACE], reachable: true, ...answer });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/layer/:layerKey/traceql-otlp-trace', component: LayerTraceQLView, meta: { layerRow: 'traceql-otlp-trace' } }],
  });
  await router.push('/layer/otlp_general/traceql-otlp-trace');
  wrapper = mount(LayerTraceQLView, {
    global: {
      plugins: [
        router,
        createI18n({ legacy: false, locale: 'en', missingWarn: false, fallbackWarn: false, messages: { en } }),
        [VueQueryPlugin, { queryClient: new QueryClient() }],
      ],
      stubs: { TraceDistribution: true, TraceQLSchemaPanel: true },
    },
  });
  await wrapper.get('.tql-run-btn').trigger('click');
  await flushPromises();
  return wrapper;
}

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  wrapper.unmount();
  mocks.probeAnswers = true;
});

describe('the list of a TraceQL query', () => {
  it('names the stream it was read from', async () => {
    const list = await listOf({ streamed: true });
    expect(mocks.search.mock.lastCall?.[0]).toBe('otlp');
    expect(list.get('.tql-api').text()).toBe('/query/stream/otlp-traces');
    expect(list.find('.tql-incomplete').exists()).toBe(false);
    expect(list.get('.tql-list-head').text()).not.toContain('capped');
  });

  it('names nothing when the search answered', async () => {
    expect((await listOf({})).find('.tql-api').exists()).toBe(false);
  });

  it('names the limit it reached, not the number of traces it shows', async () => {
    const list = await listOf({ streamed: true, cappedAt: 30 });
    expect(list.get('.tql-list-head').text()).toContain('1 traces');
    expect(list.get('.tql-list-head').text()).toContain('capped at 30');
  });

  it('says so too when it shows none', async () => {
    const list = await listOf({ streamed: true, cappedAt: 30, traces: [] });
    expect(list.get('.tql-list-head').text()).toContain('capped at 30');
    expect(list.text()).toContain('No traces matched.');
  });

  it('keeps the traces of a list that broke off, under the reason', async () => {
    const list = await listOf({ streamed: true, incomplete: 'the storage is gone' });
    expect(list.get('.tql-incomplete').text()).toContain('the storage is gone');
    expect(list.findAll('.tr-row-card')).toHaveLength(1);
  });

  it('shows why a query was refused, also when the TraceQL API does not answer', async () => {
    mocks.probeAnswers = false;
    const list = await listOf({ traces: [], error: 'Unsupported kind: foo' });
    expect(list.text()).toContain('Unsupported kind: foo');
    expect(list.text()).not.toContain('TraceQL is configured but not answering');
  });

  it('says that the source is down when the query did not reach it either', async () => {
    mocks.probeAnswers = false;
    expect((await listOf({ traces: [], reachable: false, error: 'connect ECONNREFUSED' })).text())
      .toContain('TraceQL is configured but not answering');
  });

  it('says none of it about a lookup by trace id', async () => {
    const list = await listOf({ streamed: true, cappedAt: 30, incomplete: 'the storage is gone' });
    await list.findAll('.seg button')[2]!.trigger('click');
    expect(list.find('.tql-api').exists()).toBe(false);
    expect(list.find('.tql-incomplete').exists()).toBe(false);
    expect(list.get('.tql-list-head').text()).not.toContain('capped');
  });
});
