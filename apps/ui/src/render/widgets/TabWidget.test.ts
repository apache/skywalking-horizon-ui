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

import { describe, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { mount } from '@vue/test-utils';
import type { DashboardWidget, DashboardWidgetResult } from '@skywalking-horizon-ui/api-client';
import { i18n } from '@/i18n';
import TabWidget from './TabWidget.vue';

function mountTab(child: DashboardWidget, result: DashboardWidgetResult) {
  const widget: DashboardWidget = {
    id: 'group',
    title: 'Group',
    type: 'tab',
    expressions: [],
    tabs: [{ name: 'Health', widgets: [child] }],
  };
  return mount(TabWidget, {
    props: {
      widget,
      activeIndex: 0,
      results: new Map([[child.id, result]]),
      isFetching: false,
      host: {
        isHidden: () => false,
        widgetColor: () => 'var(--sw-cyan)',
        hasTopData: () => false,
        popOutTopList: vi.fn(),
        setTopListRef: vi.fn(),
        compare: null,
      },
    },
    global: { plugins: [createPinia(), i18n] },
  });
}

describe('TabWidget — scalar enum card status chip', () => {
  it('renders mapped scalar value as a colored status chip inside a tab panel', () => {
    const child: DashboardWidget = {
      id: 'server_live',
      title: 'Server Live',
      type: 'card',
      format: 'enum',
      valueMap: { '1': 'Live', '0': 'Down' },
      valueColors: { '1': 'ok', '0': 'err' },
      expressions: ['latest(meter_envoy_gw_ins_server_live)'],
    };

    const live = mountTab(child, { id: 'server_live', value: 1 }).find('.status-chip');
    expect(live.classes()).toContain('sc-ok');
    expect(live.text()).toBe('Live');

    const down = mountTab(child, { id: 'server_live', value: 0 }).find('.status-chip');
    expect(down.classes()).toContain('sc-err');
    expect(down.text()).toBe('Down');
  });
});
