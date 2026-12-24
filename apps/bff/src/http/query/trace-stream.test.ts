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
 * A native trace list reads OAP's stream when there is one and GraphQL when
 * there is not, and the page cannot tell the difference: the same rows, the
 * same "there are more". What it must be told is that a stream broke, because
 * the traces that arrived look like a whole answer.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike, NativeSpan } from '@skywalking-horizon-ui/api-client';
import { forgetStreamAvailability } from '../../client/stream-query.js';
import { invalidateTraceQueryApiCache } from '../../util/trace-protocol-cache.js';
import { fetchNativeList, type TraceListBody } from './trace.js';

const line = (event: unknown): string => `${JSON.stringify(event)}\n`;

function span(over: Partial<NativeSpan> = {}): NativeSpan {
  return {
    traceId: 't1', segmentId: 's1', spanId: 0, parentSpanId: -1, refs: [], serviceCode: 'shop',
    serviceInstanceName: 'shop-1', startTime: 1_000, endTime: 1_400, endpointName: 'GET:/cart', type: 'Entry',
    peer: '', component: 'Tomcat', isError: false, layer: 'Http', tags: [], logs: [], attachedEvents: [], ...over,
  };
}

/** The entry span of a segment another segment called. */
const callee = (over: Partial<NativeSpan> = {}): NativeSpan =>
  span({
    segmentId: 's2', startTime: 1_100, endTime: 1_200, endpointName: 'GET:/stock',
    refs: [{ traceId: 't1', parentSegmentId: 's1', parentSpanId: 0, type: 'CROSS_PROCESS' }], ...over,
  });

interface Fake {
  fetch: FetchLike;
  /** Which queries OAP was asked, in order. */
  asked: string[];
  streamCondition: () => Record<string, unknown>;
}

function fakeOap(stream: () => Response, graphql: { v2: boolean; traces?: unknown[] } = { v2: true }): Fake {
  const asked: string[] = [];
  let condition: Record<string, unknown> = {};
  const json = (data: unknown): Response =>
    new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });
  return {
    asked,
    streamCondition: () => condition,
    fetch: async (url, init) => {
      if (String(url).endsWith('/query/stream/traces')) {
        asked.push('stream');
        condition = (JSON.parse(String(init?.body)) as { condition: Record<string, unknown> }).condition;
        return stream();
      }
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      if (query.includes('hasQueryTracesV2Support')) {
        asked.push('probe');
        return json({ hasQueryTracesV2Support: graphql.v2 });
      }
      asked.push(query.includes('queryBasicTraces') ? 'queryBasicTraces' : 'queryTraces');
      return json({ data: { traces: graphql.traces ?? [] } });
    },
  };
}

const streamOf = (...lines: string[]) => (): Response =>
  new Response(lines.join(''), { headers: { 'content-type': 'application/x-ndjson' } });
const header = (idsMayRepeat = false): string => line({ header: { source: 'traces', idsMayRepeat } });
const trace = (traceId: string, ...spans: NativeSpan[]): string => line({ trace: { traceId, spans } });
const trailer = (completion: string): string => line({ trailer: { rows: 1, completion } });

const list = (oap: Fake, body: TraceListBody = {}, signal?: AbortSignal) =>
  fetchNativeList(
    { queryUrl: 'http://oap.test', timeoutMs: 1_000, fetch: oap.fetch, ...(signal ? { signal } : {}) },
    body, false, 0, 100,
  );

beforeEach(() => {
  forgetStreamAvailability();
  invalidateTraceQueryApiCache();
});

describe('a storage that streams traces', () => {
  it('answers with whole traces from one request', async () => {
    const oap = fakeOap(streamOf(header(), trace('t1', callee({ isError: true }), span()), trailer('EXHAUSTED')));
    const native = await list(oap);
    expect(oap.asked).toEqual(['stream']);
    expect(native).toMatchObject({ api: 'queryTraces', streamed: true, reachable: true, hasNext: false });
    expect(native).not.toHaveProperty('incomplete');
    expect(native.traces).toHaveLength(1);
    // The row is the caller's, though the callee's span came first.
    expect(native.traces[0]).toMatchObject({
      key: 's1', endpointNames: ['GET:/cart'], duration: 400, start: '1000', isError: true, traceIds: ['t1'],
    });
    expect(native.traces[0].spans).toHaveLength(2);
  });

  it('gives the same rows as queryTraces does', async () => {
    const spans = [span(), callee()];
    const streamed = await list(fakeOap(streamOf(header(), trace('t1', ...spans), trailer('EXHAUSTED'))));
    forgetStreamAvailability();
    const queried = await list(fakeOap(() => new Response('', { status: 501 }), { v2: true, traces: [{ spans }] }));
    expect(queried).not.toHaveProperty('streamed');
    expect(queried.traces).toEqual(streamed.traces);
  });

  it('asks for the page as it is, and takes "there are more" from the trailer', async () => {
    const oap = fakeOap(streamOf(header(), trace('t1', span()), trailer('LIMIT_REACHED')));
    const native = await list(oap, { pageNum: 3, pageSize: 20 });
    expect(oap.streamCondition().paging).toEqual({ pageNum: 3, pageSize: 20 });
    expect(native.hasNext).toBe(true);
    expect(oap.asked).toEqual(['stream']);
  });

  it('joins the two parts of a trace for its row, and leaves its spans to a read by id', async () => {
    const parts = [trace('t1', callee({ isError: true })), trace('t2', span({ traceId: 't2', segmentId: 's9' })), trace('t1', span())];
    const native = await list(fakeOap(streamOf(header(true), ...parts, trailer('EXHAUSTED'))));
    expect(native.traces).toMatchObject([
      { key: 's1', endpointNames: ['GET:/cart'], duration: 400, isError: true },
      { key: 's9', spans: [{ traceId: 't2' }] },
    ]);
    // The row's attached events are not all here: OAP leaves out those of a span in the other part.
    expect(native.traces[0]).not.toHaveProperty('spans');
  });

  it.each([
    ['there are more pages', {}, trailer('LIMIT_REACHED')],
    ['it is the last of several pages', { pageNum: 2 }, trailer('EXHAUSTED')],
    ['OAP stopped before the end', {}, ''],
  ])('leaves the spans to a read by id when a stage may hold more of a trace: %s', async (_name, page, end) => {
    const native = await list(fakeOap(streamOf(header(true), trace('t1', span()), end)), page);
    expect(native.traces).toMatchObject([{ key: 's1', traceIds: ['t1'] }]);
    expect(native.traces[0]).not.toHaveProperty('spans');
  });
});

describe('a trace the stream found no spans for', () => {
  it('is listed by its id, and read by it when opened', async () => {
    const native = await list(fakeOap(streamOf(header(), trace('t1'), trailer('EXHAUSTED'))));
    expect(native.traces).toMatchObject([{ key: 't1', traceIds: ['t1'] }]);
    expect(native.traces[0]).not.toHaveProperty('spans');
  });
});

describe('a stream that fails', () => {
  const broken = line({ error: { title: 'x', status: 500, detail: 'storage is gone' } });

  it('keeps the traces that arrived and says why there are no more', async () => {
    const native = await list(fakeOap(streamOf(header(), trace('t1', span()), broken)));
    expect(native).toMatchObject({ reachable: true, hasNext: false, incomplete: 'storage is gone' });
    expect(native.traces).toHaveLength(1);
  });

  it('is an error when nothing arrived', async () => {
    const native = await list(fakeOap(streamOf(header(), broken)));
    expect(native).toMatchObject({ reachable: false, streamed: true, error: 'storage is gone', traces: [] });
  });

  it("shows OAP's reason for refusing the query, and does not ask GraphQL the same", async () => {
    const oap = fakeOap(() => new Response(JSON.stringify({ status: 400, detail: 'bad tag' }), {
      status: 400, headers: { 'content-type': 'application/problem+json' },
    }));
    expect(await list(oap)).toMatchObject({ reachable: false, streamed: true, error: 'bad tag' });
    expect(oap.asked).toEqual(['stream']);
  });
});

describe('an OAP or a storage that does not stream traces', () => {
  it.each([
    [501, true, 'queryTraces'],
    [404, false, 'queryBasicTraces'],
  ])('%i: asks GraphQL, and goes there at once the next time', async (status, v2, query) => {
    const oap = fakeOap(() => new Response('', { status }), { v2 });
    const native = await list(oap);
    expect(native).toMatchObject({ api: query, reachable: true });
    expect(native).not.toHaveProperty('streamed');
    await list(oap);
    expect(oap.asked).toEqual(['stream', 'probe', query, query]);
  });

  it('does not remember a probe that the caller cancelled', async () => {
    const oap = fakeOap(() => new Response('', { status: 501 }), { v2: true });
    const gone = new AbortController();
    const cancelling: Fake = {
      ...oap,
      fetch: async (url, init) => {
        if (String(init?.body).includes('hasQueryTracesV2Support')) {
          gone.abort();
          throw new Error('aborted');
        }
        return oap.fetch(url, init);
      },
    };
    await list(cancelling, {}, gone.signal);
    expect((await list(oap)).api).toBe('queryTraces');
  });
});
