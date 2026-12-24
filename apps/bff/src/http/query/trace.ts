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
 * Per-layer Traces feed.
 *
 *   POST /api/layer/:key/traces    — list
 *   GET  /api/trace/:traceId       — detail by id (native or zipkin)
 *
 * The route is dual-source aware: when the layer's `traces.source`
 * is `both` (default) or the operator explicitly asks for both via
 * the query string, the BFF fans out to SkyWalking-native AND
 * Zipkin in parallel and returns each backend's results on its own
 * slot. The UI renders two tables side-by-side; there's no field
 * mapping between the two — zipkin spans keep their zipkin shape.
 *
 * A native list is read from OAP's streaming query API when OAP and its
 * storage offer it, and from GraphQL otherwise, where the query
 * (`queryTraces` vs `queryBasicTraces`) is auto-detected via
 * {@link detectTraceQueryApi}. The caller gets the same rows either way.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  FetchLike,
  NativeSpan,
  NativeTraceDetailResponse,
  NativeTraceListResponse,
  NativeTraceListRow,
  TraceDetailResponse,
  TraceListResponse,
  TraceQueryApi,
  TraceQueryOrder,
  TraceQueryState,
  TraceSource,
  TraceStore,
  UITemplateClient,
  ZipkinTraceDetailResponse,
  ZipkinTraceListResponse,
} from '@skywalking-horizon-ui/api-client';
import type { AuthDeps } from '../../user/middleware.js';
import { requireAuth } from '../../user/middleware.js';
import {  graphqlPost, buildOapOpts, type GraphqlOptions } from '../../client/graphql.js';
import { openOapStream, type StreamCompletion } from '../../client/stream-query.js';
import { clientGone } from '../client-gone.js';
import {
  overFetchSize,
  readPage,
  takeOverFetched,
  type OapPaging,
  type PagedQuerySpec,
} from '../../logic/paging/read-page.js';
import { resolveTraceStores } from '@skywalking-horizon-ui/api-client';
import { traceStoresFor } from '../../logic/layers/loader.js';
import { resolveEffectiveLayer } from '../../logic/layers/effective.js';
import { serviceScopeOf } from '../../logic/oap/service-scope.js';
import { parsePreviewTraces } from '../../logic/layers/preview.js';
import { detectTraceQueryApi } from '../../util/trace-protocol-cache.js';
import { withColdStage } from '../../util/duration.js';
import { fmtSecond, getServerOffsetMinutes, windowFromRange } from '../../util/window.js';
import {
  buildZipkinOpts,
  zipkinFetchTraces,
  zipkinFetchTraceById,
  zipkinLookupTraces,
  summariseZipkinTrace,
  type ZipkinClientOpts,
} from '../../client/zipkin.js';
import { isExactIdentity } from '../../rbac/request-access.js';

export interface TraceRouteDeps extends AuthDeps {
  fetch?: FetchLike;
  /** OAP UI-template client — serve the in-use REMOTE config (blocked /
   *  in-code defaults when there is none; see `resolveEffectiveLayer`). */
  uiTemplateClient?: () => UITemplateClient;
}

const DEFAULT_WINDOW_MIN = 30;
const MAX_WINDOW_MIN = 60 * 24 * 7; // 1 week guard
/** OAP feeds `paging.pageSize` straight to its storage layer as a
 *  LIMIT clause (PaginationUtils.java). A direct API caller could
 *  otherwise pass `pageSize: 100000` and exhaust the backend. The cap
 *  is `performance.limits.maxPageSize.traces` (default 100) — match the
 *  UI picker server-side, allowing graceful defaulting when the body
 *  omits or mangles the field. */
function clampPageSize(requested: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(requested as number) || (requested as number) < 1) return fallback;
  return Math.min(max, Math.round(requested as number));
}
// Traces are RECORD-style data and have no metric-bucket cap on OAP
// (`DurationUtils.MAX_TIME_RANGE` only applies to metric queries via
// `assembleDurationPoints()`). Trace queries use SECOND precision so a
// span that just finished still falls inside the window — MINUTE rounding
// would chop off the most recent (most interesting) traces during triage.
function rollingWindow(minutes: number, offsetMinutes: number): { start: string; end: string } {
  const m = Math.max(1, Math.min(MAX_WINDOW_MIN, Math.round(minutes)));
  const endMs = Date.now();
  const startMs = endMs - m * 60_000;
  return { start: fmtSecond(startMs, offsetMinutes), end: fmtSecond(endMs, offsetMinutes) };
}
/**
 * An explicitly-bounded window, clamped to the same week the rolling one is.
 *
 * `endMs < startMs` admitted a zero-width window, and an unbounded span let a
 * direct caller ask storage for a month or a year — the guard the rolling path
 * has always had. The clamp keeps the most recent slice rather than refusing,
 * so an over-wide request still answers with the part that matters.
 */
function explicitWindow(
  startMs: number,
  endMs: number,
  offsetMinutes: number,
): { start: string; end: string } | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const from = Math.max(startMs, endMs - MAX_WINDOW_MIN * 60_000);
  return { start: fmtSecond(from, offsetMinutes), end: fmtSecond(endMs, offsetMinutes) };
}

export interface TraceListBody {
  source?: TraceSource;
  /** Identity pair — see {@link serviceScopeOf}. The native list keys on the
   *  id; Zipkin has no ids and keys on the name. */
  serviceId?: string;
  service?: string;
  instanceId?: string;
  endpointId?: string;
  /** Native: looks the trace up with no window — see `fetchNativeList`. */
  traceId?: string;
  /** Zipkin: looks these traces up by id with no window. The other Zipkin
   *  conditions do not apply to a lookup by id. */
  traceIds?: string[];
  traceState?: TraceQueryState;
  queryOrder?: TraceQueryOrder;
  minTraceDuration?: number;
  maxTraceDuration?: number;
  pageNum?: number;
  pageSize?: number;
  /** Free-form span tags (`http.status_code=500`, …). Matches OAP's
   *  `TraceQueryCondition.tags: [KeyValue]`. */
  tags?: Array<{ key: string; value: string }>;
  /** Rolling window in minutes. Default 30; clamped to [1, 10080]. */
  windowMinutes?: number;
  /** Explicit absolute epoch ms. When both are set they override
   *  `windowMinutes`; the BFF applies the OAP offset. */
  startMs?: number;
  endMs?: number;
  /** Admin Preview: the operator's draft `traces` block (JSON string).
   *  When present + valid, it picks the source instead of the remote
   *  template — same preview path as topology / endpoint-dependency. */
  previewConfig?: string;
}

/** `TraceBrief` carries `traces` + `debuggingTrace` — no total and no
 *  has-more, so the "capped" signal comes from the over-fetch seam. */
const BASIC_TRACES_PAGE: PagedQuerySpec = {
  operationName: 'QueryBasicTraces',
  conditionType: 'TraceQueryCondition',
  field: 'queryBasicTraces',
  rowsField: 'traces',
  rowsSelection: `
        key: segmentId
        endpointNames
        duration
        start
        isError
        traceIds`,
  probeSelection: 'segmentId',
};

/** `Trace` exposes only `spans` + `debuggingTrace`, so the probe row is a whole
 *  trace's span array — select one scalar per span and nothing else. */
const TRACES_PAGE: PagedQuerySpec = {
  operationName: 'QueryTraces',
  conditionType: 'TraceQueryCondition',
  field: 'queryTraces',
  rowsField: 'traces',
  rowsSelection: `
        spans {
          traceId
          segmentId
          spanId
          parentSpanId
          refs { traceId parentSegmentId parentSpanId type }
          serviceCode
          serviceInstanceName
          startTime
          endTime
          endpointName
          type
          peer
          component
          isError
          layer
          tags { key value }
          logs { time data { key value } }
          attachedEvents {
            startTime { seconds nanos }
            event
            endTime { seconds nanos }
            tags { key value }
            summary { key value }
          }
        }`,
  probeSelection: 'spans { spanId }',
};

/* `duration` is BanyanDB-only and optional. When the caller passes a
 * window (start/end/step), OAP scopes the trace lookup to that window;
 * without one it searches everything the hot and warm stages keep — only
 * the last day on OAP 11.0.0 and earlier. Pair with `Duration.coldStage:
 * true` (spliced by the `withColdStage` helper) for trace IDs whose data
 * has migrated past hot+warm: the cold stage is read only within a window.
 * Older OAP versions ignore the unknown variable; non-BanyanDB backends
 * ignore the Duration entirely. */
const QUERY_TRACE_DETAIL = /* GraphQL */ `
  query QueryTrace($traceId: ID!, $duration: Duration) {
    trace: queryTrace(traceId: $traceId, duration: $duration) {
      spans {
        traceId
        segmentId
        spanId
        parentSpanId
        refs { traceId parentSegmentId parentSpanId type }
        serviceCode
        serviceInstanceName
        startTime
        endTime
        endpointName
        type
        peer
        component
        isError
        layer
        tags { key value }
        logs { time data { key value } }
        attachedEvents {
          startTime { seconds nanos }
          event
          endTime { seconds nanos }
          tags { key value }
          summary { key value }
        }
      }
    }
  }
`;

function buildTraceCondition(
  body: TraceListBody,
  resolvedServiceId: string | null,
  w: { start: string; end: string } | null,
  coldStage: boolean,
  paging: OapPaging,
) {
  return {
    ...(resolvedServiceId ? { serviceId: resolvedServiceId } : {}),
    ...(body.instanceId ? { serviceInstanceId: body.instanceId } : {}),
    ...(body.endpointId ? { endpointId: body.endpointId } : {}),
    ...(body.traceId ? { traceId: body.traceId } : {}),
    ...(body.tags && body.tags.length > 0 ? { tags: body.tags } : {}),
    ...(typeof body.minTraceDuration === 'number' ? { minTraceDuration: body.minTraceDuration } : {}),
    ...(typeof body.maxTraceDuration === 'number' ? { maxTraceDuration: body.maxTraceDuration } : {}),
    ...(w
      ? {
          queryDuration: {
            start: w.start,
            end: w.end,
            step: 'SECOND',
            ...(coldStage ? { coldStage: true } : {}),
          },
        }
      : {}),
    traceState: (body.traceState ?? 'ALL') as TraceQueryState,
    queryOrder: (body.queryOrder ?? 'BY_START_TIME') as TraceQueryOrder,
    paging,
  };
}

/** The list row of a whole trace, from its spans. The stream names the trace
 *  itself, also one it found no spans for; `queryTraces` does not. */
export function wholeTraceRow(spans: NativeSpan[], traceId?: string): NativeTraceListRow {
  // The spans are flat across all segments; every segment's entry span
  // has parentSpanId === -1, so match the global root by its empty refs —
  // else a downstream callee can win.
  const root = spans.find((s) => s.parentSpanId === -1 && s.refs.length === 0) ?? spans[0];
  const ids = Array.from(new Set([...(traceId ? [traceId] : []), ...spans.map((s) => s.traceId)]));
  return {
    key: root?.segmentId ?? ids[0] ?? '',
    segmentId: root?.segmentId ?? '',
    endpointNames: root?.endpointName ? [root.endpointName] : [],
    duration: root ? root.endTime - root.startTime : 0,
    start: root ? String(root.startTime) : '',
    isError: spans.some((s) => s.isError),
    traceIds: ids,
    spans,
  };
}

interface StreamedTraces {
  traces: NativeTraceListRow[];
  hasNext: boolean;
  incomplete?: string;
}

/**
 * One page of whole traces from the stream, or null when this OAP or its
 * storage does not stream them. The stream says itself whether a next page
 * exists, so it is asked for exactly the page.
 *
 * Rows that arrived before a failure are kept and the reason is returned with
 * them. With no row there is nothing to keep, and the failure is thrown.
 *
 * Read over two lifecycle stages, a trace can be in two rows. Joined here, it
 * still lacks the attached events of a span in the other row, and the second row
 * may be beyond this page. A trace that is not surely whole comes without its
 * spans, so it is read by its id when it is opened.
 */
async function readStreamedTraces(
  opts: GraphqlOptions,
  condition: Record<string, unknown>,
  paging: OapPaging,
): Promise<StreamedTraces | null> {
  const answer = await openOapStream<{ traceId: string; spans: NativeSpan[] }>(opts, 'traces', { condition });
  if (answer.kind === 'unavailable') return null;
  if (answer.kind === 'refused') throw new Error(answer.detail);
  const found = new Map<string, { spans: NativeSpan[]; isJoined: boolean }>();
  let completion: StreamCompletion | undefined;
  let incomplete: string | undefined;
  try {
    for await (const batch of answer.batches) {
      for (const row of batch.rows) {
        const earlier = found.get(row.traceId);
        if (earlier) {
          for (const span of row.spans) earlier.spans.push(span);
          earlier.isJoined = true;
        } else found.set(row.traceId, { spans: row.spans, isJoined: false });
      }
      completion = batch.completion;
    }
  } catch (err) {
    if (found.size === 0) throw err;
    incomplete = err instanceof Error ? err.message : String(err);
  }
  const isWholeResult = paging.pageNum === 1 && completion === 'EXHAUSTED';
  const mayGoOn = answer.header.idsMayRepeat && !isWholeResult;
  const traces = [...found].map(([traceId, { spans, isJoined }]) => {
    const row = wholeTraceRow(spans, traceId);
    if (isJoined || mayGoOn || spans.length === 0) delete row.spans;
    return row;
  });
  return { traces, hasNext: completion === 'LIMIT_REACHED', ...(incomplete ? { incomplete } : {}) };
}

export async function fetchNativeList(
  opts: GraphqlOptions,
  body: TraceListBody,
  coldStage: boolean,
  offsetMinutes: number,
  maxPageSize: number,
): Promise<NativeTraceListResponse> {
  // Explicit start+end takes precedence over windowMinutes, falling back to the
  // rolling default when the explicit range is invalid. A trace id takes no
  // default: the protocol accepts either, so it is looked up with no window
  // unless the caller sent one — and with no Duration there is nowhere to ask
  // for the cold stage, so it then reads hot and warm only.
  const explicit =
    typeof body.startMs === 'number' && typeof body.endMs === 'number'
      ? explicitWindow(body.startMs, body.endMs, offsetMinutes)
      : null;
  const window = body.traceId
    ? (explicit ?? (typeof body.windowMinutes === 'number' ? rollingWindow(body.windowMinutes, offsetMinutes) : null))
    : (explicit ?? rollingWindow(body.windowMinutes ?? DEFAULT_WINDOW_MIN, offsetMinutes));
  const scope = serviceScopeOf(body);
  // Half an identity must NOT fall through as "no service":
  // `TraceQueryCondition.serviceId` is nullable, so the query would widen to
  // every service in the window and the rows would read as this service's.
  if (scope.kind === 'incomplete') {
    return { source: 'native', api: await detectTraceQueryApi(opts), traces: [], hasNext: false, reachable: false, error: scope.message };
  }
  const serviceId = scope.kind === 'service' ? scope.service.id : null;
  // OAP forwards `pageSize` straight to storage as a LIMIT
  // (PaginationUtils.java). The UI picker caps at 200; mirror that server-side
  // so the cap holds against direct API callers.
  const paging: OapPaging = {
    pageNum: Math.max(1, Math.round(body.pageNum ?? 1)),
    pageSize: clampPageSize(body.pageSize, 20, maxPageSize),
  };
  const condition = (p: OapPaging): Record<string, unknown> =>
    buildTraceCondition(body, serviceId, window, coldStage, p);
  // Whole traces unless OAP turns out to answer with segments.
  let api: TraceQueryApi = 'queryTraces';
  let streamed = true;
  try {
    const read = await readStreamedTraces(opts, condition(paging), paging);
    if (read) return { source: 'native', api, streamed, ...read, reachable: true };
    streamed = false;
    api = await detectTraceQueryApi(opts);
    if (api === 'queryTraces') {
      const page = await readPage<{ spans: NativeSpan[] }>(opts, TRACES_PAGE, condition, paging);
      const traces = page.rows.map((t) => wholeTraceRow(t.spans));
      return { source: 'native', api, traces, hasNext: page.hasNext, reachable: true };
    }
    const page = await readPage<{
      key: string;
      endpointNames: string[];
      duration: number;
      start: string;
      isError: boolean;
      traceIds: string[];
    }>(opts, BASIC_TRACES_PAGE, condition, paging);
    const traces = page.rows.map((t) => ({
      key: t.key,
      segmentId: t.key,
      endpointNames: t.endpointNames,
      duration: t.duration,
      start: t.start,
      isError: t.isError,
      traceIds: t.traceIds,
    }));
    return { source: 'native', api, traces, hasNext: page.hasNext, reachable: true };
  } catch (err) {
    return {
      source: 'native',
      api,
      ...(streamed ? { streamed } : {}),
      traces: [],
      hasNext: false,
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Fetch one native trace's spans (queryTrace). Hydrates v1 (queryBasicTraces)
 *  list rows — which carry no inline spans — so a captured list can replay the
 *  waterfall offline (the AI trace-capture path). Never throws: one unreadable
 *  trace degrades to no spans (that row replays without a waterfall) instead of
 *  failing the whole capture. */
export async function fetchNativeTraceSpans(opts: GraphqlOptions, traceId: string): Promise<NativeSpan[]> {
  try {
    const env = await graphqlPost<{ trace: { spans: NativeSpan[] } | null }>(opts, QUERY_TRACE_DETAIL, { traceId });
    return env.trace?.spans ?? [];
  } catch {
    return [];
  }
}

/** Zipkin's `/api/v2/traces` takes a `limit` and no offset at all, so this can
 *  only ever run the over-fetch half of the seam: ask limit+1, render limit,
 *  and report `hasNext` as "capped". A Zipkin PAGER would need a
 *  backwards-walking `endTs` cursor, which is a different feature. */
export async function fetchZipkinList(
  // Zipkin options, NOT the GraphQL ones. The two are structurally identical,
  // so passing the wrong object type-checks and then queries the GraphQL port.
  opts: ZipkinClientOpts,
  body: TraceListBody,
  maxPageSize: number,
  coldStage = false,
): Promise<ZipkinTraceListResponse> {
  // The window the caller asked for, as Zipkin's `endTs` + `lookback`:
  // explicit bounds first, else the rolling minutes. Epoch millis, so the
  // OAP offset the native branch applies has no part here.
  const explicit = typeof body.startMs === 'number' && typeof body.endMs === 'number' && body.endMs > body.startMs;
  if (body.traceIds && body.traceIds.length > 0) {
    // By id, the rolling default does not apply: no window was asked for, so
    // none is sent — and the cold stage, read only within one, with it.
    const byId = explicit
      ? { endTs: body.endMs as number, lookback: (body.endMs as number) - (body.startMs as number) }
      : typeof body.windowMinutes === 'number'
        ? { endTs: Date.now(), lookback: body.windowMinutes * 60_000 }
        : null;
    return zipkinLookupTraces(opts, body.traceIds, maxPageSize, byId ? { ...byId, coldStage } : undefined);
  }
  const limit = clampPageSize(body.pageSize, 20, maxPageSize);
  const window = explicit
    ? { endTs: body.endMs as number, lookback: (body.endMs as number) - (body.startMs as number) }
    : { endTs: Date.now(), lookback: (body.windowMinutes ?? DEFAULT_WINDOW_MIN) * 60_000 };
  try {
    const fetched = await zipkinFetchTraces(opts, {
      serviceName: body.service,
      minDuration: body.minTraceDuration,
      maxDuration: body.maxTraceDuration,
      ...window,
      limit: overFetchSize(limit),
      coldStage,
    });
    const { rows, hasNext } = takeOverFetched(fetched, limit);
    return { source: 'zipkin', traces: rows, hasNext, reachable: true };
  } catch (err) {
    return {
      source: 'zipkin',
      traces: [],
      hasNext: false,
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function registerTraceRoutes(app: FastifyInstance, deps: TraceRouteDeps): void {
  const auth = requireAuth(deps);

  app.post(
    '/api/layer/:key/traces',
    { preHandler: auth },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const params = req.params as { key: string };
      const layerKey = params.key;
      if (!layerKey || !/^[a-z0-9_]+$/i.test(layerKey)) {
        return reply.code(400).send({ error: 'invalid_layer_key' });
      }
      const body = (req.body ?? {}) as TraceListBody;
      // Admin Preview: draft `traces` block wins (bypasses remote + block).
      const previewCfg = parsePreviewTraces(body.previewConfig);
      let stores: TraceStore[];
      if (previewCfg) {
        stores = resolveTraceStores(previewCfg);
      } else {
        const eff = await resolveEffectiveLayer(deps.uiTemplateClient, layerKey);
        if (eff.blocked) {
          // Template store unreachable / layer disabled — block: serve no
          // traces rather than guessing the source from a default config.
          return reply.send({ generatedAt: Date.now(), source: body.source ?? 'native' });
        }
        stores = traceStoresFor(eff.template);
      }
      const opts = buildOapOpts(deps.config.current, deps.fetch, clientGone(reply));
      const offset = await getServerOffsetMinutes(deps.config, deps.fetch);
      const maxPageSize = deps.config.current.performance.limits.maxPageSize.traces;

      // A layer that declares no store reads nothing — that is what "no
      // default" means, and it is also what an empty `traces: {}` always meant.
      // The caller may narrow to one of the layer's stores (the two tabs ask
      // for their own), but it cannot ask for one the layer does not declare.
      const wantNative = stores.includes('native') && body.source !== 'zipkin';
      const wantZipkin = stores.includes('zipkin') && body.source !== 'native';
      // A native list naming nothing reads every service's traces — the
      // Platform monitoring ones too — so it needs the verb on every layer.
      // Only the native `traceId` narrows it, and only an exact one: OAP drops
      // a blank id. The Zipkin search is never narrowed — traces cross layers.
      const nativeNarrowed =
        !!body.serviceId || !!body.instanceId || !!body.endpointId ||
        (typeof body.traceId === 'string' && isExactIdentity(body.traceId));
      if (wantNative && !nativeNarrowed && req.access && !req.access.readsEveryLayer(['traces:read'])) {
        return reply.code(403).send({ error: 'permission_denied', verb: 'traces:read', reason: 'service_required' });
      }
      const requestedSource: TraceSource =
        wantNative && wantZipkin ? 'both' : wantZipkin ? 'zipkin' : 'native';
      // Fan out in parallel; partial failures don't drop the whole
      // response — the UI's empty / error states cover each slot.
      const [native, zipkin] = await Promise.all([
        wantNative
          ? fetchNativeList(opts, body, !!req.coldStage, offset, maxPageSize)
          : Promise.resolve(undefined),
        wantZipkin
          ? fetchZipkinList(buildZipkinOpts(deps.config.current, deps.fetch), body, maxPageSize, !!req.coldStage)
          : Promise.resolve(undefined),
      ]);

      const response: TraceListResponse = {
        generatedAt: Date.now(),
        source: requestedSource,
        ...(native ? { native } : {}),
        ...(zipkin ? { zipkin } : {}),
      };
      return reply.send(response);
    },
  );

  app.get(
    '/api/trace/:traceId',
    { preHandler: auth },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const params = req.params as { traceId: string };
      const q = req.query as {
        source?: 'native' | 'zipkin';
        /** Approximate window the trace lives in (epoch ms + OAP step).
         *  When provided, the BFF spells the window in OAP-server TZ
         *  via `windowFromRange` and forwards it as `queryTrace.duration`
         *  so BanyanDB searches there (see QUERY_TRACE_DETAIL). Paired
         *  with the cold-stage header, this lets a trace ID from a log
         *  row resolve even when the trace data lives in the cold tier. */
        startMs?: string;
        endMs?: string;
        step?: 'MINUTE' | 'HOUR' | 'DAY';
      };
      const source: 'native' | 'zipkin' = q.source === 'zipkin' ? 'zipkin' : 'native';
      const opts = buildOapOpts(deps.config.current, deps.fetch);

      if (source === 'native') {
        const api = await detectTraceQueryApi(opts);
        try {
          // When the caller supplies an approximate window, forward it
          // as the optional `duration` so BanyanDB searches that window
          // (see QUERY_TRACE_DETAIL). `withColdStage` adds `coldStage: true`
          // when the operator has the Cold pill on, letting trace IDs
          // whose data lives in the cold tier resolve from log rows.
          const startMs = Number(q.startMs);
          const endMs = Number(q.endMs);
          let duration: { start: string; end: string; step: string; coldStage?: true } | undefined;
          if (
            (q.step === 'MINUTE' || q.step === 'HOUR' || q.step === 'DAY') &&
            Number.isFinite(startMs) &&
            Number.isFinite(endMs)
          ) {
            const offset = await getServerOffsetMinutes(deps.config, deps.fetch);
            const w = windowFromRange(q.step, startMs, endMs, offset);
            if (w) duration = withColdStage(req, { start: w.start, end: w.end, step: w.step });
          }
          const env = await graphqlPost<{ trace: { spans: NativeSpan[] } }>(
            opts,
            QUERY_TRACE_DETAIL,
            { traceId: params.traceId, duration },
          );
          const spans = env.trace?.spans ?? [];
          const detail: NativeTraceDetailResponse = {
            source: 'native',
            api,
            traceId: params.traceId,
            spans,
            reachable: true,
          };
          return reply.send({
            generatedAt: Date.now(),
            source,
            native: detail,
          } satisfies TraceDetailResponse);
        } catch (err) {
          const detail: NativeTraceDetailResponse = {
            source: 'native',
            api,
            traceId: params.traceId,
            spans: [],
            reachable: false,
            error: err instanceof Error ? err.message : String(err),
          };
          return reply.send({
            generatedAt: Date.now(),
            source,
            native: detail,
          } satisfies TraceDetailResponse);
        }
      }
      // Zipkin. The caller's approximate window becomes `endTs` + `lookback`,
      // OAP's additions to the Zipkin API, and the Cold pill rides with it
      // as on the native branch above. Zipkin options, not the GraphQL
      // `opts`: the two type-check alike, and the wrong one asks the
      // GraphQL port for a Zipkin path.
      try {
        const startMs = Number(q.startMs);
        const endMs = Number(q.endMs);
        const bounded = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs;
        const spans = await zipkinFetchTraceById(buildZipkinOpts(deps.config.current, deps.fetch), params.traceId, {
          ...(bounded ? { endTs: endMs, lookback: endMs - startMs } : {}),
          coldStage: !!req.coldStage,
        });
        const detail: ZipkinTraceDetailResponse = {
          source: 'zipkin',
          traceId: params.traceId,
          spans,
          reachable: true,
        };
        return reply.send({
          generatedAt: Date.now(),
          source,
          zipkin: detail,
        } satisfies TraceDetailResponse);
      } catch (err) {
        const detail: ZipkinTraceDetailResponse = {
          source: 'zipkin',
          traceId: params.traceId,
          spans: [],
          reachable: false,
          error: err instanceof Error ? err.message : String(err),
        };
        return reply.send({
          generatedAt: Date.now(),
          source,
          zipkin: detail,
        } satisfies TraceDetailResponse);
      }
    },
  );
}

// Re-export the summariser so future callers can consume it; unused
// here but useful for tests.
export { summariseZipkinTrace };
