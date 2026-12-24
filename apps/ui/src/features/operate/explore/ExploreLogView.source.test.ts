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
 * Log inspect's sources share one page, and each has its own query: what an
 * earlier source's query answers after the switch belongs on no page.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { i18n } from '@/i18n';
import ExploreLogView from './ExploreLogView.vue';

let wrapper: VueWrapper | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
});

it('keeps the failure of a query for stored logs out of the Pod logs', async () => {
  let fail!: () => void;
  vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
    if (String(input).includes('/api/explore/query')) {
      return new Promise((_ok, reject) => { fail = () => reject(new Error('storage is gone')); });
    }
    return Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
  }));
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { template: '<div />' } }] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  wrapper = mount(ExploreLogView, { global: { plugins: [router, i18n, [VueQueryPlugin, { queryClient }]] } });
  await flushPromises();
  await wrapper.get('.iq-run').trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('Reading data…');

  const pods = wrapper.findAll('button').find((b) => b.text() === 'Kubernetes Pod logs')!;
  await pods.trigger('click');
  await flushPromises();
  expect(wrapper.text()).not.toContain('Reading data…');
  fail();
  await flushPromises();
  expect(wrapper.text()).not.toContain('storage is gone');
  expect(wrapper.text()).toContain('Pick a pod and a container, then run a query.');
});
