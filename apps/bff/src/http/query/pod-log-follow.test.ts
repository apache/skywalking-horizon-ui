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
 * Following a Pod log through a real socket, because the promises are about
 * one: lines reach the page while the stream is open, a page that leaves ends
 * the stream in OAP, and a stream that is open does not hold up a restart.
 */

import { connect, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import type { FetchLike, PodLogFollowEvent } from '@skywalking-horizon-ui/api-client';
import { configSchema } from '../../config/schema.js';
import type { ConfigSource } from '../../config/loader.js';
import { SessionStore } from '../../user/sessions.js';
import { makeRouteAuthHook } from '../../rbac/route-policy.js';
import { forgetStreamAvailability } from '../../client/stream-query.js';
import { registerPodLogRoutes } from './pod-log.js';

const line = (event: unknown): string => `${JSON.stringify(event)}\n`;
const HEADER = line({ header: { source: 'pod-logs', idsMayRepeat: false } });
const log = (timestamp: number, content: string): string => line({ log: { timestamp, content, contentType: 'TEXT' } });

/** An OAP whose stream the test writes by hand. */
class FakeOap {
  body: { condition: Record<string, unknown> & { duration: { start: string; end: string } }; follow: boolean } | null = null;
  closed = false;
  answer: (() => Response) | null = null;
  graphqlLogs: unknown = null;
  private controller!: ReadableStreamDefaultController<Uint8Array>;

  send(text: string): void {
    this.controller.enqueue(new TextEncoder().encode(text));
  }
  end(): void {
    this.controller.close();
  }

  readonly fetch: FetchLike = async (url, init) => {
    if (!String(url).endsWith('/query/stream/pod-logs')) {
      if (String(init?.body).includes('ondemandPodLogs')) return Response.json({ data: { logs: this.graphqlLogs } });
      return new Response(JSON.stringify({ data: { getTimeInfo: { timezone: '+0000', currentTimestamp: Date.now() } } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    init?.signal?.throwIfAborted();
    this.body = JSON.parse(String(init?.body)) as typeof this.body;
    if (this.answer) return this.answer();
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => { this.controller = c; },
      cancel: () => { this.closed = true; },
    });
    init?.signal?.addEventListener('abort', () => {
      this.closed = true;
      try { this.controller.error(new Error('aborted')); } catch { /* already ended */ }
    });
    this.send(HEADER);
    return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
  };
}

let app: FastifyInstance;
let oap: FakeOap;
let base = '';
let sid = '';
let sessions: SessionStore;
/** Holds a request where its access checks run. */
let checking: Promise<void> | null;

beforeEach(async () => {
  forgetStreamAvailability();
  oap = new FakeOap();
  const cfg = configSchema.parse({});
  const config: ConfigSource = { current: cfg, current_: () => cfg, path: '', onChange: () => () => {}, close: async () => {} } as ConfigSource;
  sessions = new SessionStore({ ttlMinutes: 60 });
  sid = sessions.create('op', ['admin']).sid;
  app = Fastify();
  checking = null;
  await app.register(cookie);
  app.addHook('preValidation', async () => { await checking; });
  app.addHook('onRoute', makeRouteAuthHook({ config, sessions }));
  registerPodLogRoutes(app, { config, sessions, fetch: oap.fetch } as unknown as Parameters<typeof registerPodLogRoutes>[1]);
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  await sessions.close();
});

const POD = { serviceInstanceId: 'c2hvcA==.1_c2hvcC0w', container: 'app' };

function follow(body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<Response> {
  return fetch(`${base}/api/layer/k8s_service/pod-logs/follow`, {
    method: 'POST',
    headers: { cookie: `horizon_sid=${sid}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...POD, ...body }),
    ...(signal ? { signal } : {}),
  });
}

/** Reads events one by one, so a test can act between two of them. */
function eventsOf(res: Response): { next: () => Promise<PodLogFollowEvent | null> } {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let held = '';
  return {
    next: async () => {
      for (;;) {
        const nl = held.indexOf('\n');
        if (nl >= 0) {
          const text = held.slice(0, nl);
          held = held.slice(nl + 1);
          return JSON.parse(text) as PodLogFollowEvent;
        }
        const { value, done } = await reader.read();
        if (done) return null;
        held += value;
      }
    },
  };
}

const at = (s: string): number => Date.parse(`${s.slice(0, 10)}T${s.slice(11, 13)}:${s.slice(13, 15)}:${s.slice(15, 17)}Z`);

describe('following a Pod log', () => {
  it('hands the lines over while the stream is open, those of one read together', async () => {
    const res = await follow();
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const events = eventsOf(res);
    expect(await events.next()).toEqual({ type: 'open', silenceMs: 90_000 });
    oap.send(log(1_000, 'one') + log(2_000, '    at two'));
    expect(await events.next()).toEqual({
      type: 'lines',
      lines: [{ timestamp: 1_000, content: 'one' }, { timestamp: 2_000, content: '    at two' }],
    });
    oap.send(line({ progress: { rows: 2 } }));
    expect(await events.next()).toEqual({ type: 'alive' });
    oap.send(line({ trailer: { rows: 2, completion: 'TIME_LIMIT' } }));
    oap.end();
    expect(await events.next()).toEqual({ type: 'end', reason: 'TIME_LIMIT' });
    expect(await events.next()).toBeNull();
  });

  it('tells a container that stopped from a stream that broke', async () => {
    const stopped = eventsOf(await follow());
    await stopped.next();
    oap.send(line({ trailer: { rows: 0, completion: 'SOURCE_ENDED' } }));
    oap.end();
    expect(await stopped.next()).toEqual({ type: 'end', reason: 'SOURCE_ENDED' });

    const broken = eventsOf(await follow());
    await broken.next();
    oap.send(line({ error: { status: 500, detail: 'Kubernetes went away' } }));
    expect(await broken.next()).toEqual({ type: 'error', message: 'Kubernetes went away' });
  });

  it('ends the stream in OAP when the page leaves', async () => {
    const page = new AbortController();
    const events = eventsOf(await follow({}, page.signal));
    await events.next();
    expect(oap.closed).toBe(false);
    page.abort();
    await expect.poll(() => oap.closed).toBe(true);
  });

  it('ends after a minute, so that who may read is checked again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const events = eventsOf(await follow());
    await events.next();
    vi.setSystemTime(Date.now() + 50_000);
    oap.send(log(1_000, 'before'));
    expect(await events.next()).toMatchObject({ type: 'lines' });
    vi.setSystemTime(Date.now() + 11_000);
    // The line that arrives at the limit is still handed over.
    oap.send(log(2_000, 'at the limit'));
    expect(await events.next()).toMatchObject({ type: 'lines', lines: [{ content: 'at the limit' }] });
    expect(await events.next()).toEqual({ type: 'end', reason: 'TIME_LIMIT' });
    expect(await events.next()).toBeNull();
    await expect.poll(() => oap.closed).toBe(true);
    sessions.destroy(sid);
    expect((await follow({ sinceMs: 2_000 })).status).toBe(401);
  });

  it('does not hold up a restart, and ends without an `end` the page could trust', async () => {
    const events = eventsOf(await follow());
    await events.next();
    const closing = app.close();
    expect(await events.next()).toBeNull();
    await closing;
    expect(oap.closed).toBe(true);
  });
});

describe('a page that asks while Horizon closes', () => {
  it('is not given a stream that would hold up the restart', async () => {
    let checked!: () => void;
    checking = new Promise((ok) => { checked = ok; });
    const asking = follow();
    await new Promise((ok) => setTimeout(ok, 50));
    const closing = app.close();
    await new Promise((ok) => setTimeout(ok, 50));
    checked();
    expect(await (await asking).json()).toMatchObject({ outcome: 'unreachable' });
    await closing;
  });
});

describe('a page that no longer reads', () => {
  async function stalled(): Promise<Socket> {
    const socket = connect(Number(new URL(base).port), '127.0.0.1');
    const body = JSON.stringify(POD);
    socket.on('error', () => undefined);
    socket.write(
      `POST /api/layer/k8s_service/pod-logs/follow HTTP/1.1\r\nhost: x\r\ncookie: horizon_sid=${sid}\r\n`
      + `content-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
    );
    await new Promise((ok) => socket.once('data', ok));
    socket.pause();
    // More than the sockets between the two hold.
    for (let i = 0; i < 32; i += 1) oap.send(log(i, 'x'.repeat(1_000_000)));
    await new Promise((ok) => setImmediate(ok));
    return socket;
  }

  it('loses its connection after a minute, and the read in OAP with it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const socket = await stalled();
    await expect.poll(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      return oap.closed;
    }).toBe(true);
    socket.destroy();
  });

  it('does not hold up a restart either', async () => {
    const socket = await stalled();
    const closed = await Promise.race([
      app.close().then(() => true),
      new Promise<boolean>((ok) => setTimeout(() => ok(false), 3_500)),
    ]);
    socket.destroy();
    expect(closed).toBe(true);
    expect(oap.closed).toBe(true);
  });
});

describe('reading one window', () => {
  const readWindow = async (): Promise<Record<string, unknown>> =>
    (await (await fetch(`${base}/api/layer/k8s_service/pod-logs`, {
      method: 'POST',
      headers: { cookie: `horizon_sid=${sid}`, 'content-type': 'application/json' },
      body: JSON.stringify(POD),
    })).json()) as Record<string, unknown>;
  const answers = (text: string) => (): Response =>
    new Response(HEADER + text, { headers: { 'content-type': 'application/x-ndjson' } });

  it('keeps the newest lines, and counts the older ones', async () => {
    const all = Array.from({ length: 10_003 }, (_, i) => log(i, `line ${i}`)).join('');
    oap.answer = answers(all + line({ trailer: { rows: 10_003, completion: 'EXHAUSTED' } }));
    const read = await readWindow();
    expect(oap.body!.follow).toBe(false);
    expect(read).toMatchObject({ dropped: 3, errorReason: null, reachable: true });
    const lines = read.lines as Array<{ content: string; timestamp: number }>;
    expect(lines).toHaveLength(10_000);
    expect(lines[0]).toEqual({ content: 'line 3', timestamp: 3 });
  });

  it('gives the lines that came before the stream broke, and says so', async () => {
    oap.answer = answers(log(1, 'one') + line({ error: { status: 500, detail: 'Kubernetes went away' } }));
    expect(await readWindow()).toMatchObject({
      lines: [{ content: 'one' }], incomplete: 'Kubernetes went away', reachable: true, errorReason: null,
    });
    oap.answer = answers(line({ error: { status: 500, detail: 'Kubernetes went away' } }));
    expect(await readWindow()).toMatchObject({ lines: [], reachable: false, error: 'Kubernetes went away' });
  });

  it("gives OAP's reason when there is no such container", async () => {
    oap.answer = () => new Response(JSON.stringify({ status: 404, detail: 'no such container' }), {
      status: 404, headers: { 'content-type': 'application/problem+json' },
    });
    expect(await readWindow()).toMatchObject({ lines: [], errorReason: 'no such container', reachable: true });
  });

  it('is read over GraphQL when OAP does not stream, whose times are in seconds', async () => {
    oap.answer = () => new Response('', { status: 404 });
    oap.graphqlLogs = { errorReason: null, logs: [{ content: 'hello', timestamp: 7 }] };
    expect(await readWindow()).toMatchObject({ lines: [{ content: 'hello', timestamp: 7_000 }], errorReason: null });
  });
});

describe('what OAP is asked', () => {
  it('starts at the window and passes the filters', async () => {
    const page = new AbortController();
    await follow({ windowSeconds: 300, keywordsOfContent: ['.*ERROR.*'], excludingKeywordsOfContent: ['.*ping.*'] }, page.signal);
    const { condition, follow: following } = oap.body!;
    expect(following).toBe(true);
    expect(condition).toMatchObject({ ...POD, keywordsOfContent: ['.*ERROR.*'], excludingKeywordsOfContent: ['.*ping.*'] });
    expect(Math.abs(at(condition.duration.start) - (Date.now() - 300_000))).toBeLessThan(3_000);
    page.abort();
  });

  it('goes on from the last line the page holds, up to half an hour back', async () => {
    const page = new AbortController();
    const since = Date.now() - 10 * 60_000;
    await follow({ windowSeconds: 60, sinceMs: since }, page.signal);
    expect(at(oap.body!.condition.duration.start)).toBe(Math.floor(since / 1000) * 1000);
    await follow({ sinceMs: Date.now() - 24 * 3_600_000 }, page.signal);
    expect(Math.abs(at(oap.body!.condition.duration.start) - (Date.now() - 1_800_000))).toBeLessThan(3_000);
    page.abort();
  });

  it('keeps the end after the start when the node clock is ahead', async () => {
    const page = new AbortController();
    await follow({ sinceMs: Date.now() + 5_000 }, page.signal);
    const { start, end } = oap.body!.condition.duration;
    expect(at(end)).toBeGreaterThan(at(start));
    page.abort();
  });

  it('refuses a field it does not know', async () => {
    expect((await follow({ sinceMS: 1 })).status).toBe(400);
  });
});

describe('when there is no stream', () => {
  it('says so, for the page to poll', async () => {
    oap.answer = () => new Response('', { status: 404 });
    expect(await (await follow()).json()).toEqual({ outcome: 'unavailable' });
  });

  it("gives OAP's reason when the Pod is gone", async () => {
    oap.answer = () => new Response(JSON.stringify({ status: 404, detail: 'no such container' }), {
      status: 404, headers: { 'content-type': 'application/problem+json' },
    });
    expect(await (await follow()).json()).toEqual({ outcome: 'refused', reason: 'no such container' });
  });

  it('says that OAP cannot be reached', async () => {
    oap.answer = () => { throw new Error('connect ECONNREFUSED'); };
    expect(await (await follow()).json()).toEqual({ outcome: 'unreachable', error: 'connect ECONNREFUSED' });
  });

  it('needs a session', async () => {
    sid = 'nobody';
    expect((await follow()).status).toBe(401);
  });
});
