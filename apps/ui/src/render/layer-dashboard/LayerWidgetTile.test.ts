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
import { mount } from '@vue/test-utils';
import type { DashboardWidget, DashboardWidgetResult } from '@skywalking-horizon-ui/api-client';
import { i18n } from '@/i18n';
import LayerWidgetTile from './LayerWidgetTile.vue';

const serverLiveWidget: DashboardWidget = {
  id: 'server_live',
  title: 'Server Live',
  type: 'card',
  format: 'enum',
  valueMap: { '1': 'Live', '0': 'Down' },
  valueColors: { '1': 'ok', '0': 'err' },
  expressions: ['latest(meter_envoy_gw_ins_server_live)'],
};

function cardText(w: { id: string; format?: string; valueMap?: Record<string, string> }, res: DashboardWidgetResult) {
  if (res.value != null && w.format === 'enum' && w.valueMap) {
    const label = w.valueMap[String(Math.round(res.value))];
    if (label != null) return label;
  }
  return res.value == null ? '—' : String(res.value);
}

function mountTile(widget: DashboardWidget, result: DashboardWidgetResult) {
  const results = new Map<string, DashboardWidgetResult>([[widget.id, result]]);
  return mount(LayerWidgetTile, {
    props: {
      widget,
      compareMode: false,
      isFetching: false,
      compareLoading: false,
      compareEntities: [],
      results,
      activeTabIndex: 0,
      tabHost: {
        isHidden: () => false,
        widgetColor: () => 'var(--sw-cyan)',
        hasTopData: () => false,
        popOutTopList: vi.fn(),
        setTopListRef: vi.fn(),
        compare: null,
      },
      gridStyle: () => ({}),
      widgetColor: () => 'var(--sw-cyan)',
      xLabelsForLen: () => [],
      cardText: (w) => cardText(w, result),
      hasTopData: () => false,
      popOutTopList: vi.fn(),
      setTopListRef: vi.fn(),
      traceDrillMode: () => null,
      evaluationRecordDrillEnabled: () => false,
      onDrillPoint: vi.fn(),
      drillOpenId: null,
      compareHue: () => '',
      entityLabel: (k) => k,
      cardValueFor: () => null,
      cardTextFor: () => '—',
      multiLineSeries: () => [],
      lineLen: () => 0,
      multiTopGroups: () => [],
      hasMultiTopData: () => false,
      compareTableRows: () => [],
      compareTableEntities: [],
    },
    global: { plugins: [i18n] },
  });
}

describe('LayerWidgetTile — scalar enum cards with valueColors', () => {
  it('renders an ok status chip for value 1 -> Live', () => {
    const w = mountTile(serverLiveWidget, { id: 'server_live', value: 1 });
    const chip = w.find('.status-chip');
    expect(chip.exists()).toBe(true);
    expect(chip.classes()).toContain('sc-ok');
    expect(chip.text()).toBe('Live');
  });

  it('renders an err status chip for value 0 -> Down', () => {
    const w = mountTile(serverLiveWidget, { id: 'server_live', value: 0 });
    const chip = w.find('.status-chip');
    expect(chip.exists()).toBe(true);
    expect(chip.classes()).toContain('sc-err');
    expect(chip.text()).toBe('Down');
  });

  it('renders a neutral status chip when a scalar enum value has no mapped color', () => {
    const w = mountTile(serverLiveWidget, { id: 'server_live', value: 2 });
    const chip = w.find('.status-chip');
    expect(chip.exists()).toBe(true);
    expect(chip.classes()).toContain('sc-neutral');
    expect(chip.text()).toBe('2');
  });

  it('keeps labeled table chips working for multi-condition enum cards', () => {
    const nodeStatus: DashboardWidget = {
      id: 'node_status',
      title: 'Node Status',
      type: 'card',
      format: 'enum',
      valueColors: { Ready: 'ok', MemoryPressure: 'warn' },
      expressions: ['latest(k8s_node_node_status)'],
    };
    const w = mountTile(nodeStatus, {
      id: 'node_status',
      table: [{ labels: [{ key: 'condition', value: 'Ready' }], value: 1 }],
    });
    const chip = w.find('.status-chip');
    expect(chip.exists()).toBe(true);
    expect(chip.classes()).toContain('sc-ok');
    expect(chip.text()).toBe('Ready');
  });
});
