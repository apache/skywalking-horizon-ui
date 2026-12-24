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
 * The OTLP trace list reads OAP's stream when there is one and the TraceQL
 * search when there is not, with the same rows. It says when the stream broke,
 * because the traces that arrived look like a whole answer, and when it
 * reached the limit, which its number of rows does not show.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import type { FetchLike, TraceQLTraceListResponse } from '@skywalking-horizon-ui/api-client';
import { forgetStreamAvailability } from '../../client/stream-query.js';
import { configSchema } from '../../config/schema.js';
import type { ConfigSource } from '../../config/loader.js';
import { makeRouteAuthHook } from '../../rbac/route-policy.js';
import { SessionStore } from '../../user/sessions.js';
import { _resetTimezoneCache } from '../../util/window.js';
import { registerTraceQLRoutes } from './traceql.js';

const T0 = Date.UTC(2026, 11, 24, 6, 0, 0);
const ID = '0af7651916cd43dd8448eb211c80319c';

interface SpanFixture {
  service: string;
  atMs: number;
  durationMs: number;
}
interface TraceFixture {
  id?: string;
  root?: string;
  rootFound?: boolean;
  atMs?: number;
  durationMs?: number;
  errors?: number;
  spans?: SpanFixture[];
}

/** A row, with an attribute in its own type, as only the stream sends it. */
function wireTrace({ id = ID, root = 'shop', rootFound = true, atMs = 0, durationMs = 90, errors = 0, spans }: TraceFixture = {}) {
  const listed = spans ?? [{ service: 'shop', atMs, durationMs }];
  const ns = (ms: number): string => `${T0 + ms}000000`;
  return {
    traceID: id,
    rootFound,
    rootServiceName: root,
    rootTraceName: `GET /${root}`,
    startTimeUnixNano: ns(atMs),
    durationMs,
    spanSets: [{
      matched: listed.length,
      spans: listed.map((s) => ({
        spanID: `${s.service}-${s.atMs}`,
        startTimeUnixNano: ns(s.atMs),
        durationNanos: `${s.durationMs}000000`,
        attributes: [
          { key: 'service.name', value: { stringValue: s.service } },
          { key: 'http.response.status_code', value: { intValue: '200' } },
        ],
      })),
    }],
    serviceStats: { [root]: { spanCount: listed.length, errorCount: errors } },
  };
}

const line = (event: unknown): string => `${JSON.stringify(event)}\n`;
/** The window every search here asks for, as OAP reads it: up to the end of the
 *  last second. */
const ASKED = { startTime: T0 - 900_000, endTime: T0 + 1_000 };
const header = (idsMayRepeat = false, retrievedTimeRange = ASKED): string =>
  line({ header: { source: 'otlp-traces', idsMayRepeat, retrievedTimeRange } });
const row = (t?: TraceFixture): string => line({ otlpTrace: wireTrace(t) });
const trailer = (completion: string): string => line({ trailer: { rows: 1, completion } });
const streamOf = (...lines: string[]) => (): Response =>
  new Response(lines.join(''), { headers: { 'content-type': 'application/x-ndjson' } });
const problem = (status: number, detail: string) => (): Response =>
  new Response(JSON.stringify({ status, detail }), { status, headers: { 'content-type': 'application/problem+json' } });
const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

let asked: string[];
let condition: Record<string, unknown>;

/** An OAP eight hours east of UTC. */
async function build(stream: () => Response, searched: TraceFixture[] = []): Promise<(path: string) => Promise<TraceQLTraceListResponse>> {
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.startsWith('/query/stream/')) {
      asked.push(u.pathname);
      condition = (JSON.parse(String(init?.body)) as { condition: Record<string, unknown> }).condition;
      return stream();
    }
    if (u.pathname.endsWith('/api/search')) {
      asked.push(`${u.pathname} ${u.searchParams.get('q') ?? ''}`.trim());
      return json({ traces: searched.map(wireTrace) });
    }
    return json({ data: { time: { timezone: '+0800' } } });
  };
  const config = configSchema.parse({
    oap: {
      queryUrl: 'http://oap.test:12800',
      traceql: { url: 'http://oap.test:3200', nativePath: '/skywalking', zipkinPath: '/zipkin', otlpPath: '/otlp' },
    },
  });
  const source: ConfigSource = {
    current: config, current_: () => config, path: '', onChange: () => () => {}, close: async () => {},
  };
  const sessions = new SessionStore({ ttlMinutes: 60 });
  const app: FastifyInstance = Fastify();
  await app.register(cookie);
  app.addHook('onRoute', makeRouteAuthHook({ config: source, sessions }));
  registerTraceQLRoutes(app, { config: source, sessions, fetch });
  const { sid } = sessions.create('tester', ['admin']);
  return async (path) => {
    const res = await app.inject({ method: 'GET', url: path, cookies: { [config.session.cookieName]: sid } });
    expect(res.statusCode).toBe(200);
    return res.json() as TraceQLTraceListResponse;
  };
}

const search = (over: { ds?: string; q?: string; limit?: number } = {}): string => {
  const { ds = 'otlp', q, limit = 20 } = over;
  const params = new URLSearchParams({ startMs: String(T0 - 900_000), endMs: String(T0), limit: String(limit), ...(q ? { q } : {}) });
  return `/api/traceql/${ds}/search?${params}`;
};

beforeEach(() => {
  forgetStreamAvailability();
  _resetTimezoneCache();
  asked = [];
  condition = {};
});

describe('an OAP that streams OTLP traces', () => {
  it('answers the list from one request, in the time zone of OAP', async () => {
    const get = await build(streamOf(header(), row(), trailer('EXHAUSTED')));
    const list = await get(search({ q: ' {resource.service.name="shop"} ' }));
    expect(asked).toEqual(['/query/stream/otlp-traces']);
    expect(condition).toEqual({
      query: '{resource.service.name="shop"}',
      queryDuration: { start: '2026-12-24 134500', end: '2026-12-24 140000', step: 'SECOND' },
      queryOrder: 'BY_START_TIME',
      limit: 20,
    });
    expect(list).toEqual({
      ds: 'otlp', reachable: true, streamed: true,
      traces: [{
        traceId: ID, rootService: 'shop', rootName: 'GET /shop', startMs: T0, durationMs: 90, spanCount: 1,
        services: ['shop'], serviceEntry: { service: 'shop', offsetMs: 0, durationMs: 90, kind: '' },
      }],
    });
  });

  it('sends no expression when there is none', async () => {
    const get = await build(streamOf(header(), trailer('EXHAUSTED')));
    expect((await get(search())).traces).toEqual([]);
    expect(condition).not.toHaveProperty('query');
  });

  it('knows the failed traces without a second query', async () => {
    const get = await build(streamOf(header(), row({ errors: 1 }), row({ id: 'b'.repeat(32) }), trailer('EXHAUSTED')));
    const { traces } = await get(search());
    // No failure is not a success: that takes reading the trace.
    expect(traces.map((t) => t.isError)).toEqual([true, undefined]);
    expect(asked).toHaveLength(1);
  });

  it('says that it reached the limit, also when it lists fewer traces', async () => {
    const get = await build(streamOf(header(), row(), trailer('LIMIT_REACHED')));
    expect(await get(search({ limit: 5 }))).toMatchObject({ cappedAt: 5, traces: [{ traceId: ID }] });
  });

  it('does not say so for a full list that is the whole answer', async () => {
    const get = await build(streamOf(header(), row(), trailer('EXHAUSTED')));
    expect(await get(search({ limit: 1 }))).not.toHaveProperty('cappedAt');
  });

  it('keeps the traces that arrived before OAP failed, and says why it stopped', async () => {
    const get = await build(streamOf(header(), row(), line({ error: { status: 500, detail: 'storage is gone' } })));
    expect(await get(search())).toMatchObject({ reachable: true, incomplete: 'storage is gone', traces: [{ traceId: ID }] });
  });

  it('reports a stream that failed before the first trace as a failure', async () => {
    const get = await build(streamOf(header(), line({ error: { status: 500, detail: 'storage is gone' } })));
    expect(await get(search())).toEqual({ ds: 'otlp', traces: [], reachable: false, error: 'storage is gone' });
  });

  it('reports a query that failed before the stream began as a failure, and does not ask the search', async () => {
    const get = await build(problem(500, 'storage is gone'), [{}]);
    expect(await get(search())).toEqual({ ds: 'otlp', traces: [], reachable: false, error: 'storage is gone' });
    expect(asked).toHaveLength(1);
  });

  it('shows the message for an expression OAP refuses, and does not ask the search for the same', async () => {
    const get = await build(problem(400, 'condition.query is not supported: Unsupported kind: foo'));
    expect(await get(search({ q: '{kind="foo"}' }))).toEqual({
      ds: 'otlp', traces: [], reachable: true, error: 'condition.query is not supported: Unsupported kind: foo',
    });
    expect(asked).toHaveLength(1);
  });

  it.each([['the callee', false], ['the caller', true]])('joins a trace that two storage stages hold, %s first', async (_name, callerFirst) => {
    // Each part lists its own spans that match, here those of `stock`.
    const caller = row({ root: 'shop', durationMs: 50, spans: [{ service: 'stock', atMs: 20, durationMs: 10 }] });
    const callee = row({
      root: 'stock', rootFound: false, atMs: 40, durationMs: 60, errors: 1, spans: [{ service: 'stock', atMs: 40, durationMs: 60 }],
    });
    const get = await build(streamOf(header(true), ...(callerFirst ? [caller, callee] : [callee, caller]), trailer('EXHAUSTED')));
    const { traces } = await get(search({ q: '{resource.service.name="stock"}' }));
    expect(traces).toEqual([{
      traceId: ID, rootService: 'shop', rootName: 'GET /shop', startMs: T0, durationMs: 100, spanCount: 2,
      services: ['stock'], serviceEntry: { service: 'stock', offsetMs: 20, durationMs: 10, kind: '' }, isError: true,
    }]);
  });

  it('counts the duration of a joined trace as OAP does, in whole milliseconds', async () => {
    const late = wireTrace({ rootFound: false, atMs: 10, durationMs: 1 });
    late.startTimeUnixNano = `${T0 + 10}750000`;
    const get = await build(streamOf(header(true), row({ durationMs: 5 }), line({ otlpTrace: late }), trailer('EXHAUSTED')));
    expect((await get(search())).traces).toMatchObject([{ durationMs: 11 }]);
  });

  it.each([[1, 0], [0, 1]])('keeps a failure of a service that is in both parts (%i and %i errors)', async (one, other) => {
    const parts = [row({ errors: one }), row({ rootFound: false, atMs: 40, errors: other })];
    const get = await build(streamOf(header(true), ...parts, trailer('EXHAUSTED')));
    expect((await get(search())).traces).toMatchObject([{ isError: true }]);
  });

  it('names the root by the part that has it, when a span of the other part started before', async () => {
    const early = row({ root: 'proxy', rootFound: false, atMs: -5, durationMs: 200 });
    const get = await build(streamOf(header(true), early, row({ root: 'shop' }), trailer('EXHAUSTED')));
    expect((await get(search())).traces).toMatchObject([{ rootService: 'shop', startMs: T0 - 5, durationMs: 200 }]);
  });
});

describe('an OAP or a storage that does not', () => {
  it.each([
    ['the storage cannot stream', problem(501, 'the storage cannot stream it')],
    ['OAP has no such route', () => new Response('Not Found', { status: 404 })],
    ['OAP answers 404 with a reason', problem(404, 'no such stream')],
  ])('is asked with the search when %s, and only once for the stream', async (_name, stream) => {
    const get = await build(stream, [{ errors: 1 }]);
    const list = await get(search({ limit: 1 }));
    expect(list).toMatchObject({ reachable: true, cappedAt: 1, traces: [{ traceId: ID, isError: true }] });
    expect(list).not.toHaveProperty('streamed');
    await get(search());
    expect(asked).toEqual(['/query/stream/otlp-traces', '/otlp/api/search', '/otlp/api/search']);
  });

  it('gives the same rows either way', async () => {
    const traces: TraceFixture[] = [{ errors: 1 }, { id: 'b'.repeat(32), errors: 2 }];
    const streamed = await (await build(streamOf(header(), ...traces.map(row), trailer('EXHAUSTED'))))(search());
    forgetStreamAvailability();
    const searched = await (await build(problem(501, 'no'), traces))(search());
    expect(searched.traces).toEqual(streamed.traces);
  });

  it('asks for the stream again next time when OAP was only busy', async () => {
    const get = await build(problem(429, 'too many streams'), [{ errors: 1 }]);
    await get(search());
    await get(search());
    expect(asked.filter((a) => a.startsWith('/query/stream'))).toHaveLength(2);
  });

  it('is asked with the search when the stream read another hour, and the stream ends', async () => {
    // OAP's clock was one hour off today's when the window was.
    let ended = false;
    const hourOff = { startTime: ASKED.startTime + 3_600_000, endTime: ASKED.endTime + 3_600_000 };
    const body = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(new TextEncoder().encode(header(false, hourOff) + row({ id: 'c'.repeat(32) }))),
      cancel: () => { ended = true; },
    });
    const get = await build(() => new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }), [{}]);
    const list = await get(search());
    expect(list.traces).toMatchObject([{ traceId: ID }]);
    expect(list).not.toHaveProperty('streamed');
    expect(ended).toBe(true);
  });

  it.each([
    ['OAP refuses the window, for its clock skipped that hour', problem(400, 'condition.queryDuration is not valid: Cannot parse "2026-03-08 021500"')],
    ['OAP does not say which window it read', streamOf(line({ header: { source: 'otlp-traces' } }), row({ id: 'c'.repeat(32) }), trailer('EXHAUSTED'))],
    ['a gateway lets no stream through', problem(403, 'not allowed')],
    ['the query port cannot be reached, for the search has another one', (): Response => { throw new TypeError('fetch failed'); }],
  ])('is asked with the search when %s', async (_name, stream) => {
    const get = await build(stream, [{ errors: 1 }]);
    const list = await get(search());
    expect(list).toMatchObject({ reachable: true, traces: [{ traceId: ID, isError: true }] });
    expect(list).not.toHaveProperty('streamed');
    expect(list).not.toHaveProperty('error');
  });

  it.each(['native', 'zipkin'])('does not concern the %s datasource', async (ds) => {
    const get = await build(streamOf(header(), trailer('EXHAUSTED')));
    await get(search({ ds }));
    expect(asked.filter((a) => a.startsWith('/query/stream'))).toEqual([]);
  });
});
