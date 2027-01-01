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

import { describe, expect, it } from 'vitest';
import type { DashboardWidget, FetchLike } from '@skywalking-horizon-ui/api-client';
import type { Window } from '../../util/window.js';
import { runWidgets } from './run.js';

const WINDOW: Window = { start: '2026-12-26 1000', end: '2026-12-26 1100', step: 'MINUTE' };

function fakeFetch(body: unknown): FetchLike {
  return async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
}

describe('runWidgets — colored enum cards', () => {
  it('keeps scalar value for an unlabeled SINGLE_VALUE enum card carrying a bucket timestamp id', async () => {
    const fetch = fakeFetch({
      data: {
        w0_e0: {
          type: 'SINGLE_VALUE',
          error: null,
          results: [
            {
              metric: { labels: [] },
              values: [{ id: '1766720040000', value: '1', traceID: null, owner: null }],
            },
          ],
        },
      },
    });

    const widget: DashboardWidget = {
      id: 'server_live',
      title: 'Server Live',
      type: 'card',
      format: 'enum',
      valueMap: { '1': 'Live', '0': 'Down' },
      valueColors: { '1': 'ok', '0': 'err' },
      expressions: ['latest(meter_envoy_gw_ins_server_live)'],
    };

    const res = await runWidgets(
      [widget],
      { service: 'eg.default', instance: 'envoy-pod-0', scope: 'instance', normal: true },
      WINDOW,
      { opts: { queryUrl: 'http://oap.test/graphql', timeoutMs: 5000, fetch }, bulkSize: 6 },
    );

    expect(res.reachable).toBe(true);
    expect(res.widgets).toEqual([{ id: 'server_live', value: 1 }]);
  });

  it('preserves table rows for a genuinely labeled enum card with valueColors', async () => {
    const fetch = fakeFetch({
      data: {
        w0_e0: {
          type: 'SINGLE_VALUE',
          error: null,
          results: [
            {
              metric: { labels: [{ key: 'condition', value: 'Ready' }] },
              values: [{ id: '1766720040000', value: '1', traceID: null, owner: null }],
            },
          ],
        },
      },
    });

    const widget: DashboardWidget = {
      id: 'node_status',
      title: 'Node Status',
      type: 'card',
      format: 'enum',
      valueColors: { Ready: 'ok', MemoryPressure: 'warn' },
      expressions: ['latest(k8s_node_node_status)'],
    };

    const res = await runWidgets(
      [widget],
      { service: 'k8s-cluster', instance: 'node-1', scope: 'instance', normal: true },
      WINDOW,
      { opts: { queryUrl: 'http://oap.test/graphql', timeoutMs: 5000, fetch }, bulkSize: 6 },
    );

    expect(res.reachable).toBe(true);
    expect(res.widgets).toEqual([
      {
        id: 'node_status',
        table: [{ labels: [{ key: 'condition', value: 'Ready' }], value: 1 }],
      },
    ]);
  });
});
