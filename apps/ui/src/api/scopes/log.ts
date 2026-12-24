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

import type {
  LogFacetsResponse,
  LogQueryRequest,
  LogType,
  LogsResponse,
  PodLogFollowEvent,
  PodLogFollowRefusal,
  PodLogLine,
  TraceLogsRequest,
  TraceLogsResponse,
} from '@skywalking-horizon-ui/api-client';
import type { BffClient } from '../client';

export type { PodLogLine };

/** `bff.log` — log query + facets + tag autocomplete. */
export class LogApi {
  constructor(private readonly bff: BffClient) {}

  list(
    layerKey: string,
    body: LogQueryRequest & { service?: string } = {},
  ): Promise<LogsResponse> {
    return this.bff.request<LogsResponse>(
      'POST',
      `/api/layer/${encodeURIComponent(layerKey)}/logs`,
      body,
    );
  }

  facets(
    layerKey: string,
    body: LogQueryRequest & { service?: string; sampleSize?: number } = {},
  ): Promise<LogFacetsResponse> {
    return this.bff.request<LogFacetsResponse>(
      'POST',
      `/api/layer/${encodeURIComponent(layerKey)}/logs/facets`,
      body,
    );
  }

  /** The log lines carrying a trace's id — or one span's: a native span by its
   *  segment and span id, an OTLP or Zipkin span by its hex id — read around
   *  the trace's own span range. */
  forTrace(traceId: string, req: TraceLogsRequest, signal?: AbortSignal): Promise<TraceLogsResponse> {
    const q = new URLSearchParams({ startMs: String(req.startMs), endMs: String(req.endMs) });
    if (req.segmentId) q.set('segmentId', req.segmentId);
    if (req.spanId !== undefined) q.set('spanId', String(req.spanId));
    if (req.otlpSpanId) q.set('otlpSpanId', req.otlpSpanId);
    if (req.altTraceId) q.set('altTraceId', req.altTraceId);
    if (req.page) q.set('page', String(req.page));
    if (req.pageSize) q.set('pageSize', String(req.pageSize));
    return this.bff.request<TraceLogsResponse>(
      'GET',
      `/api/trace/${encodeURIComponent(traceId)}/logs?${q.toString()}`,
      undefined,
      undefined,
      signal,
    );
  }

  /** `logType` is the layer's log source, whose tags are suggested. */
  tagKeys(
    windowMinutes = 30,
    logType: LogType = 'native',
  ): Promise<{ keys: string[]; generatedAt: number; error?: string }> {
    return this.bff.request('GET', `/api/log-tags/keys?windowMinutes=${windowMinutes}&type=${logType}`);
  }
  tagValues(
    key: string,
    windowMinutes = 30,
    logType: LogType = 'native',
  ): Promise<{ key: string; values: string[]; generatedAt: number; error?: string }> {
    return this.bff.request(
      'GET',
      `/api/log-tags/values?key=${encodeURIComponent(key)}&windowMinutes=${windowMinutes}&type=${logType}`,
    );
  }

  // ── On-demand pod logs (live tail) ───────────────────────────────

  /** List a pod's containers. `errorReason` is non-null when the pod
   *  can't be resolved (stale instance) or the OAP feature is off. */
  podContainers(layerKey: string, instanceId: string): Promise<PodContainersResponse> {
    return this.bff.request<PodContainersResponse>(
      'GET',
      `/api/layer/${encodeURIComponent(layerKey)}/pod-logs/containers?instance=${encodeURIComponent(instanceId)}`,
    );
  }

  /** One container's logs over a rolling SECOND window. */
  podLogs(layerKey: string, body: PodLogsRequest, signal?: AbortSignal): Promise<PodLogsResponse> {
    return this.bff.request<PodLogsResponse>(
      'POST',
      `/api/layer/${encodeURIComponent(layerKey)}/pod-logs`,
      body,
      undefined,
      signal,
    );
  }

  /** The same window, and then every line as the container writes it. Ends when
   *  `signal` aborts, and with it the read in OAP and in Kubernetes. */
  async followPodLogs(layerKey: string, body: PodLogFollowRequest, signal: AbortSignal): Promise<PodLogFollow> {
    const res = await this.bff.response(
      'POST',
      `/api/layer/${encodeURIComponent(layerKey)}/pod-logs/follow`,
      body,
      undefined,
      signal,
    );
    if (!res.body || !(res.headers.get('content-type') ?? '').includes('application/x-ndjson')) {
      return (await res.json()) as PodLogFollowRefusal;
    }
    return { outcome: 'open', events: readEvents(res.body) };
  }
}

/** One JSON object per line. A line that never got its line break is one the
 *  BFF did not finish, and is left out. */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<PodLogFollowEvent, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let held = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const lines = (held + decoder.decode(value, { stream: true })).split('\n');
    held = lines.pop() ?? '';
    for (const line of lines) yield JSON.parse(line) as PodLogFollowEvent;
  }
}

export type PodLogFollow =
  | { outcome: 'open'; events: AsyncGenerator<PodLogFollowEvent, void> }
  | PodLogFollowRefusal;

export interface PodContainersResponse {
  containers: string[];
  errorReason: string | null;
  reachable: boolean;
  error?: string;
  generatedAt: number;
}

export interface PodLogsRequest {
  serviceInstanceId: string;
  container: string;
  windowSeconds?: number;
  keywordsOfContent?: string[];
  excludingKeywordsOfContent?: string[];
}

export interface PodLogFollowRequest extends PodLogsRequest {
  /** Go on from this time instead of from the start of the window. */
  sinceMs?: number;
}

export interface PodLogsResponse {
  lines: PodLogLine[];
  /** Older lines of the window that were left out. */
  dropped?: number;
  /** Why OAP stopped after `lines`, when they may not be all. */
  incomplete?: string;
  errorReason: string | null;
  reachable: boolean;
  error?: string;
  generatedAt: number;
  window: { start: string; end: string; step: 'SECOND' };
}
