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
 * The stream client against a real HTTP server, because what it promises is
 * about connections: a line split over writes is one line, a reader that stops
 * ends the query, and a result that did not reach its trailer is never taken
 * for a complete one.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetStreamAvailability, openOapStream, type StreamAnswer, type StreamSource } from './stream-query.js';
import { wireLog } from './wire-log.js';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let server: Server;
let handler: Handler;
let requests = 0;
let sockets: Set<unknown>;
let queryUrl = '';

beforeEach(async () => {
  forgetStreamAvailability();
  requests = 0;
  sockets = new Set();
  server = createServer((req, res) => {
    requests += 1;
    sockets.add(req.socket);
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
    req.on('end', () => handler(req, res, body));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  queryUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

const line = (event: unknown): string => `${JSON.stringify(event)}\n`;
const HEADER = line({ header: { source: 'traces', incremental: true, limit: 2, idsMayRepeat: false } });
const TRAILER = line({ trailer: { rows: 2, completion: 'LIMIT_REACHED' } });
const row = (id: string): string => line({ trace: { traceId: id, spans: [] } });

const ndjson = (res: ServerResponse): ServerResponse => res.writeHead(200, { 'content-type': 'application/x-ndjson' });
const problem = (status: number, detail: string): Handler => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/problem+json' });
  res.end(JSON.stringify({ type: 'about:blank', title: 'T', status, detail }));
};
const plain = (status: number, text = 'no'): Handler => (_req, res) => {
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(text);
};

const open = (source: StreamSource = 'traces', timeoutMs = 5_000, signal?: AbortSignal) =>
  openOapStream<{ traceId: string }>(
    { queryUrl, timeoutMs, auth: { username: 'u', password: 'p' }, ...(signal ? { signal } : {}) },
    source,
    { condition: { a: 1 } },
  );

function opened<T>(answer: StreamAnswer<T>): Extract<StreamAnswer<T>, { kind: 'open' }> {
  if (answer.kind !== 'open') throw new Error(`expected an open stream, got ${JSON.stringify(answer)}`);
  return answer;
}

/** Everything a stream gave: its rows, how it completed, and how it failed. */
async function readAll(answer: StreamAnswer<{ traceId: string }>) {
  const out = { ids: [] as string[], completion: undefined as string | undefined, failure: undefined as string | undefined };
  try {
    for await (const b of opened(answer).batches) {
      out.ids.push(...b.rows.map((r) => r.traceId));
      out.completion ??= b.completion;
    }
  } catch (err) {
    out.failure = (err as Error).message;
  }
  return out;
}

describe('reading a stream', () => {
  it('sends the query with the credentials to the route of the source', async () => {
    let seen: { url?: string; auth?: string; body?: string } = {};
    handler = (req, res, body) => {
      seen = { url: req.url, auth: req.headers.authorization, body };
      ndjson(res).end(HEADER + TRAILER);
    };
    await readAll(await open());
    expect(seen).toEqual({ url: '/query/stream/traces', auth: 'Basic dTpw', body: '{"condition":{"a":1}}' });
  });

  it('gives the rows and how the result completed', async () => {
    handler = (_req, res) => ndjson(res).end(HEADER + row('a') + row('b') + TRAILER);
    expect(await readAll(await open())).toEqual({ ids: ['a', 'b'], completion: 'LIMIT_REACHED', failure: undefined });
  });

  it('joins a line that arrives in pieces, also when a character is cut in two', async () => {
    const all = Buffer.from(HEADER + row('café-日志') + row('b') + TRAILER, 'utf8');
    handler = (_req, res) => {
      ndjson(res);
      let at = 0;
      const next = (): void => {
        if (at >= all.length) { res.end(); return; }
        res.write(all.subarray(at, at + 7));
        at += 7;
        setImmediate(next);
      };
      next();
    };
    expect((await readAll(await open())).ids).toEqual(['café-日志', 'b']);
  });

  it('ignores events and members it does not know', async () => {
    handler = (_req, res) =>
      ndjson(res).end(HEADER + line({ hint: { x: 1 } }) + line({ progress: { rows: 0, more: true } }) + row('a') + TRAILER);
    expect(await readAll(await open())).toMatchObject({ ids: ['a'], completion: 'LIMIT_REACHED' });
  });

  it('reuses the connection once a stream has been read to its end', async () => {
    handler = (_req, res) => {
      ndjson(res).write(HEADER + row('a') + TRAILER);
      setTimeout(() => res.end(), 20);
    };
    await readAll(await open());
    // The pool takes the connection back a moment after the last byte.
    await new Promise((r) => setTimeout(r, 30));
    await readAll(await open());
    expect(requests).toBe(2);
    expect(sockets.size).toBe(1);
  });

  it('says how long the stream may be silent, from what OAP declares', async () => {
    const withInterval = (ms?: number): Handler => (_req, res) =>
      ndjson(res).end(line({ header: { idsMayRepeat: true, ...(ms ? { progressIntervalMs: ms } : {}) } }) + TRAILER);
    handler = withInterval(60_000);
    const declared = opened(await open());
    expect(declared.header).toEqual({ idsMayRepeat: true, progressIntervalMs: 60_000 });
    expect(declared.silenceMs).toBe(180_000);
    handler = withInterval(1_000);
    expect(opened(await open()).silenceMs).toBe(30_000);
    handler = withInterval();
    expect(opened(await open()).silenceMs).toBe(90_000);
  });
});

describe('a stream that does not reach its trailer', () => {
  it('keeps the rows and fails with the reason OAP gave', async () => {
    handler = (_req, res) => ndjson(res).end(HEADER + row('a') + line({ error: { title: 'x', status: 500, detail: 'storage is gone' } }));
    expect(await readAll(await open())).toEqual({ ids: ['a'], completion: undefined, failure: 'storage is gone' });
  });

  it('fails when the response just ends, whole line or half', async () => {
    handler = (_req, res) => ndjson(res).end(HEADER + row('a') + '{"trace":{"traceId":"b"');
    const cut = await readAll(await open());
    expect(cut.ids).toEqual(['a']);
    expect(cut.failure).toMatch(/closed the stream before the end/);
  });

  it('fails when the connection breaks', async () => {
    handler = (_req, res) => {
      ndjson(res).write(HEADER + row('a'));
      setTimeout(() => res.destroy(), 20);
    };
    const broken = await readAll(await open());
    expect(broken.ids).toEqual(['a']);
    expect(broken.failure).toBeTruthy();
  });

  it('hands over the rows that came with a broken line, then fails', async () => {
    handler = (_req, res) => ndjson(res).end(`${HEADER}${row('a')}oops\n${row('b')}${TRAILER}`);
    expect(await readAll(await open())).toEqual({ ids: ['a'], completion: undefined, failure: 'OAP sent a line that is not JSON: oops' });
  });

  it('fails when OAP falls silent for longer than it said it would', async () => {
    handler = (_req, res) => { ndjson(res).write(HEADER + row('a')); };
    const answer = opened(await open());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const all = readAll(answer);
      // The rest of the first read is handed over before the wait begins.
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(answer.silenceMs + 1);
      const silent = await all;
      expect(silent.ids).toEqual(['a']);
      expect(silent.failure).toBe('OAP sent nothing for 90 seconds');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an answer that is not a stream', () => {
  it.each([
    ['501, the storage cannot stream', problem(501, 'cannot stream')],
    ['404 without a problem, OAP has no such route', plain(404)],
    ['404 with one, which only Pod logs have an answer for', problem(404, 'no such source')],
    ['403 from a proxy that lets only /graphql through', plain(403)],
    ['403 from one that says so in a problem', problem(403, 'not allowed')],
    ['405 from one that says so in a problem', problem(405, 'POST is not allowed')],
    ['200 with a page, from a proxy with a fallback', plain(200, '<html>')],
  ])('%s: GraphQL is used, and the stream is not asked for again', async (_name, h) => {
    handler = h;
    expect((await open()).kind).toBe('unavailable');
    expect((await open()).kind).toBe('unavailable');
    expect(requests).toBe(1);
  });

  it.each([
    ['429, OAP serves as many streams as it may', problem(429, 'too many')],
    ['502 from a proxy', plain(502)],
    ['502 from a proxy that says so in a problem', problem(502, 'bad gateway')],
    ['413 from a proxy, for a query it finds too long', plain(413)],
  ])('%s: GraphQL is used for this request only', async (_name, h) => {
    handler = h;
    expect((await open()).kind).toBe('unavailable');
    expect((await open()).kind).toBe('unavailable');
    expect(requests).toBe(2);
  });

  it.each([400, 500, 503])('%i with a problem is the answer, not a reason to ask elsewhere', async (status) => {
    handler = problem(status, 'why');
    expect(await open()).toEqual({ kind: 'refused', status, detail: 'why' });
  });

  it('tells a Pod that is gone from a route that is missing, both 404', async () => {
    handler = problem(404, 'no such container');
    expect(await open('pod-logs')).toEqual({ kind: 'refused', status: 404, detail: 'no such container' });
    handler = plain(404);
    expect(await open('pod-logs')).toEqual({ kind: 'unavailable' });
  });

  it('remembers per source, and forgets after five minutes', async () => {
    handler = plain(404);
    await open('traces');
    handler = (_req, res) => ndjson(res).end(HEADER + TRAILER);
    expect((await open('pod-logs')).kind).toBe('open');
    expect((await open('traces')).kind).toBe('unavailable');
    const later = Date.now() + 5 * 60_000 + 1;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect((await open('traces')).kind).toBe('open');
    } finally {
      clock.mockRestore();
    }
  });

  it('asks again when Horizon is pointed at another OAP', async () => {
    handler = plain(404);
    await open();
    queryUrl = queryUrl.replace('127.0.0.1', 'localhost');
    handler = (_req, res) => ndjson(res).end(HEADER + TRAILER);
    expect((await open()).kind).toBe('open');
  });

  it('throws when OAP is not there, so no second request is tried', async () => {
    await expect(
      openOapStream({ queryUrl: 'http://127.0.0.1:1', timeoutMs: 1_000 }, 'traces', {}),
    ).rejects.toThrow();
  });

  it('throws when OAP does not answer in time, or stops before the header', async () => {
    handler = () => {};
    await expect(open('traces', 40)).rejects.toThrow(/sent nothing/);
    handler = (_req, res) => { ndjson(res).flushHeaders(); };
    await expect(open('traces', 40)).rejects.toThrow(/sent nothing/);
    handler = (_req, res) => { ndjson(res).end(); };
    await expect(open('traces')).rejects.toThrow(/before it sent a header/);
  });
});

describe('a reader that stops', () => {
  /** Resolves once the server sees the connection close. */
  function closing(): { gone: Promise<void>; handler: Handler } {
    let seen: () => void;
    const gone = new Promise<void>((r) => { seen = r; });
    return {
      gone,
      handler: (_req, res) => {
        res.on('close', () => seen());
        ndjson(res).write(HEADER + row('a'));
      },
    };
  }

  it('ends the query in OAP when it leaves the loop', async () => {
    const c = closing();
    handler = c.handler;
    for await (const b of opened(await open()).batches) if (b.rows.length > 0) break;
    await c.gone;
  });

  it('ends the query in OAP when the caller cancels', async () => {
    const c = closing();
    handler = c.handler;
    const caller = new AbortController();
    const all = readAll(await open('traces', 5_000, caller.signal));
    setTimeout(() => caller.abort(), 20);
    await c.gone;
    expect((await all).failure).toBeTruthy();
  });
});

describe('the wire log', () => {
  const file = (): string => join(mkdtempSync(join(tmpdir(), 'wire-stream-')), 'wire.jsonl');
  const entries = (path: string): Array<Record<string, unknown>> =>
    readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const settings = { enabled: true, file: '', maxBodyChars: 60, redactAuthHeaders: true };

  afterEach(async () => {
    await wireLog.close();
    wireLog.init(() => ({ ...settings, enabled: false }));
  });

  it('passes the rows through as they arrive and writes one entry at the end', async () => {
    const path = file();
    wireLog.init(() => ({ ...settings, file: path }));
    let finish: () => void = () => {};
    handler = (_req, res) => {
      ndjson(res).write(HEADER + row('a'));
      finish = () => res.end(row('b') + TRAILER);
    };
    const batches = opened(await open()).batches;
    const first = await batches.next();
    // The server has not ended the response, so nothing was held back.
    expect(first.value?.rows).toEqual([{ traceId: 'a', spans: [] }]);
    finish();
    for await (const _ of batches);
    await wireLog.close();
    const [entry, ...others] = entries(path);
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ method: 'POST', status: 200, requestBody: '{"condition":{"a":1}}' });
    expect(entry).not.toHaveProperty('error');
    expect(entry.responseBody).toMatch(/^\{"header".{50}.*…\[truncated, \d+ bytes total\]$/);
    expect((entry.requestHeaders as Record<string, string>).authorization).toBe('<redacted>');
  });

  it('writes the entry of a stream that Horizon closed', async () => {
    const path = file();
    wireLog.init(() => ({ ...settings, file: path }));
    handler = (_req, res) => { ndjson(res).write(HEADER + row('a')); };
    for await (const b of opened(await open()).batches) if (b.rows.length > 0) break;
    await vi.waitFor(async () => {
      await wireLog.close();
      expect(entries(path)).toHaveLength(1);
    });
    expect(entries(path)[0]).toMatchObject({ status: 200, error: 'closed by Horizon' });
  });

  it.each([
    ['is an error', line({ error: { status: 500, detail: 'storage is gone' } }), { kind: 'refused', status: 500, detail: 'storage is gone' }],
    ['is not JSON', 'oops\n', /not JSON: oops/],
  ])('writes the entry of a stream whose first line %s', async (_name, firstLine, outcome) => {
    const path = file();
    wireLog.init(() => ({ ...settings, file: path }));
    handler = (_req, res) => { ndjson(res).write(firstLine); };
    if (outcome instanceof RegExp) await expect(open()).rejects.toThrow(outcome);
    else expect(await open()).toEqual(outcome);
    await vi.waitFor(async () => {
      await wireLog.close();
      expect(entries(path)).toHaveLength(1);
    });
    expect(entries(path)[0]).toMatchObject({ status: 200, responseBody: firstLine, error: 'closed by Horizon' });
  });
});
