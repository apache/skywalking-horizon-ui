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
 * vue-query wrappers for the per-layer Traces tab:
 *   - useLayerTraces  → POST /api/layer/:key/traces (native + zipkin)
 *   - useTraceDetail  → GET  /api/trace/:id (single source)
 */

import { computed, type Ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { usePreviewLayerBlock } from '@/controls/previewConfig';
import { bffClient } from '@/api/client';
import { serviceRefFields, type ServiceRef } from '@/utils/serviceRef';
import type {
  TraceDetailResponse,
  TraceListResponse,
  TraceQueryOrder,
  TraceQueryState,
  TraceSource,
} from '@/api/client';

export interface TraceListParams {
  source: Ref<TraceSource>;
  /** The service to scope by, as the tab holds it: the picked OAP id on a
   *  route, a name inside a chat block. Null runs the read unscoped, which
   *  only a caller with no service at all may do. */
  service: Ref<ServiceRef | null>;
  instanceId: Ref<string | null>;
  endpointId: Ref<string | null>;
  traceId: Ref<string | null>;
  traceState: Ref<TraceQueryState>;
  queryOrder: Ref<TraceQueryOrder>;
  minDuration: Ref<number | null>;
  maxDuration: Ref<number | null>;
  pageNum: Ref<number>;
  pageSize: Ref<number>;
  tags: Ref<Array<{ key: string; value: string }>>;
  /** Rolling-window length in minutes — the trace tab owns its own
   *  time range rather than reading the global topbar one. 0 sends no
   *  window: a lookup by trace id with no time range. */
  windowMinutes: Ref<number>;
  /** Optional explicit start/end (ISO). When both are non-empty they
   *  override `windowMinutes`. */
  customStart: Ref<string | null>;
  customEnd: Ref<string | null>;
  /** Suppress the list query when false — used by the trace tab to
   *  skip fetching while the popout is open (shareable URLs land on
   *  trace detail; no need to also pull a list page). */
  enabled?: Ref<boolean>;
  /** REPLAY: a captured list to render from. Present ⇒ the query never fires and
   *  data/native/zipkin come straight from it — a reloaded chat replays the exact
   *  list (with inline spans on v2) with zero OAP round-trip. */
  replayData?: Ref<TraceListResponse | null>;
}

export function useLayerTraces(layerKey: Ref<string>, params: TraceListParams) {
  // Preview-only: forward the draft `traces` block (source selector).
  const previewCfg = usePreviewLayerBlock(layerKey, 'traces');
  // Replay is on whenever a captured list is supplied — the query stays disabled
  // and data is served straight from replayData below.
  const replay = computed(() => !!params.replayData?.value);
  const q = useQuery<TraceListResponse>({
    queryKey: [
      'layer-traces',
      layerKey,
      previewCfg,
      params.source,
      params.service,
      params.instanceId,
      params.endpointId,
      params.traceId,
      params.traceState,
      params.queryOrder,
      params.minDuration,
      params.maxDuration,
      params.pageNum,
      params.pageSize,
      params.tags,
      params.windowMinutes,
      params.customStart,
      params.customEnd,
    ],
    queryFn: ({ signal }) =>
      bffClient.trace.list(layerKey.value, {
        source: params.source.value,
        ...serviceRefFields(params.service.value),
        ...(params.instanceId.value ? { instanceId: params.instanceId.value } : {}),
        ...(params.endpointId.value ? { endpointId: params.endpointId.value } : {}),
        ...(params.traceId.value ? { traceId: params.traceId.value } : {}),
        traceState: params.traceState.value,
        queryOrder: params.queryOrder.value,
        ...(params.minDuration.value !== null ? { minTraceDuration: params.minDuration.value } : {}),
        ...(params.maxDuration.value !== null ? { maxTraceDuration: params.maxDuration.value } : {}),
        pageNum: params.pageNum.value,
        pageSize: params.pageSize.value,
        ...(params.tags.value.length > 0 ? { tags: params.tags.value } : {}),
        ...(params.customStart.value && params.customEnd.value
          ? // datetime-local is browser-local; send absolute epoch ms so the BFF
            // applies the OAP offset — same as every other query surface.
            {
              startMs: new Date(params.customStart.value).getTime(),
              endMs: new Date(params.customEnd.value).getTime(),
            }
          : params.windowMinutes.value > 0
            ? { windowMinutes: params.windowMinutes.value }
            : {}),
        ...(previewCfg.value ? { previewConfig: previewCfg.value } : {}),
      }, signal),
    enabled: computed(
      () =>
        layerKey.value.length > 0 &&
        (params.enabled ? params.enabled.value : true) &&
        !replay.value,
    ),
    staleTime: 15_000,
  });
  // Replay renders straight from the captured payload — NOT through the query
  // cache (seeding it would contaminate live trace views during staleTime).
  const list = computed<TraceListResponse | null>(() =>
    replay.value ? (params.replayData?.value ?? null) : (q.data.value ?? null),
  );
  return {
    data: list,
    native: computed(() => list.value?.native ?? null),
    zipkin: computed(() => list.value?.zipkin ?? null),
    isLoading: q.isLoading,
    isFetching: q.isFetching,
    error: q.error,
    refetch: q.refetch,
  };
}

/** Wide search window around a timestamp hint (12 hours on either
 *  side, HOUR step). Wide enough to absorb agent clock drift and the
 *  log-record vs trace-span timing gap, narrow enough to stay inside
 *  BanyanDB's HOUR-precision cap. */
const TRACE_LOOKUP_HALF_WINDOW_MS = 12 * 60 * 60 * 1000;

export interface TraceLookupWindow {
  startMs: number;
  endMs: number;
}

export function useTraceDetail(
  traceId: Ref<string | null>,
  source: Ref<'native' | 'zipkin'>,
  /** Where the trace is known to live: a timestamp (e.g. a log row's),
   *  which the lookup widens to ±12h, or an explicit window, forwarded as it
   *  is. Paired with the cold-stage header, this lets cold-tier trace IDs
   *  resolve. When null, no window is sent, and BanyanDB searches everything
   *  the hot and warm stages keep (only the last day on OAP 11.0.0 and
   *  earlier). A range longer than a day must come as a window: a midpoint
   *  would search only its middle day. */
  atMs?: Ref<number | TraceLookupWindow | null>,
  /** REPLAY: no detail at all, fetched or cached. A captured row carries its own
   *  spans, and a trace the capture did not read has none to show. */
  replay?: Ref<boolean>,
) {
  // Dropping the id, not only the fetch: a disabled query still answers from the
  // cache, which holds any of these traces the operator opened live.
  const readId = computed(() => (replay?.value ? null : traceId.value));
  const rangeKey = computed(() => {
    const at = atMs?.value;
    return at == null ? null : typeof at === 'number' ? at : `${at.startMs}-${at.endMs}`;
  });
  const q = useQuery<TraceDetailResponse>({
    queryKey: ['trace-detail', readId, source, rangeKey],
    queryFn: () => {
      const at = atMs?.value;
      const range =
        typeof at === 'number' && at > 0
          ? {
              startMs: at - TRACE_LOOKUP_HALF_WINDOW_MS,
              endMs: at + TRACE_LOOKUP_HALF_WINDOW_MS,
              step: 'HOUR' as const,
            }
          : at && typeof at === 'object'
            ? { startMs: at.startMs, endMs: at.endMs, step: 'HOUR' as const }
            : undefined;
      return bffClient.trace.detail(readId.value!, source.value, range);
    },
    enabled: computed(() => !!readId.value),
    staleTime: 60_000,
  });
  return {
    data: computed(() => q.data.value ?? null),
    nativeDetail: computed(() => q.data.value?.native ?? null),
    zipkinDetail: computed(() => q.data.value?.zipkin ?? null),
    isLoading: q.isLoading,
    isFetching: q.isFetching,
    error: q.error,
    refetch: q.refetch,
  };
}
