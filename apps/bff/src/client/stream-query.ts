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
 * OAP's streaming query API: `POST <queryUrl>/query/stream/<source>`, answered
 * as NDJSON while the storage — or, for Pod logs, Kubernetes — finds the rows.
 *
 * It is an alternative to another OAP query — GraphQL, or the TraceQL search
 * for OTLP traces — never the only way to read something: an OAP before 11.2.0
 * does not have it, and a storage may not be able to stream. So opening a
 * stream has three outcomes the caller must tell apart, and a fourth it gets as
 * an exception:
 *
 *   - `open`: read the batches.
 *   - `unavailable`: nothing was read and nothing is wrong. Ask the other query.
 *   - `refused`: OAP understood the query and this IS its answer — a bad
 *     condition, a Pod that is gone, a storage that failed. The other query
 *     would give the same, so `detail` goes to the screen.
 *   - thrown: OAP was not reached, or sent nothing within `timeoutMs`.
 *
 * A result is complete only when a batch carries `completion`. Everything else
 * that can end a stream throws from the iteration, AFTER the rows before it
 * were handed over: those rows are real, and the caller decides how to say that
 * they are not all.
 */

import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { basicAuthHeader, type GraphqlOptions } from './graphql.js';
import { wireFetchStream } from './wire-log.js';

export type StreamSource = 'traces' | 'otlp-traces' | 'pod-logs';

/** `LIMIT_REACHED`: a next page exists. `SOURCE_ENDED` and `TIME_LIMIT` end a
 *  stream that follows: the container stopped, or OAP's `maxFollowTime`. */
export type StreamCompletion = 'EXHAUSTED' | 'LIMIT_REACHED' | 'SOURCE_ENDED' | 'TIME_LIMIT';

export interface StreamHeader {
  /** A trace may be in more than one row, each with different spans. */
  idsMayRepeat: boolean;
  /** The longest silence OAP keeps after the header before it sends a
   *  `progress` line. Absent from an OAP that does not say. */
  progressIntervalMs?: number;
  /** The window OAP read, in milliseconds, its end exclusive. Absent for a
   *  stream that follows. */
  retrievedTimeRange?: { startTime: number; endTime: number };
}

/** What one read from the connection held. `rows` is empty for a sign of life. */
export interface StreamBatch<Row> {
  rows: Row[];
  completion?: StreamCompletion;
}

export type StreamAnswer<Row> =
  | {
      kind: 'open';
      header: StreamHeader;
      /** How long the stream may say nothing before it is taken for dead. */
      silenceMs: number;
      batches: AsyncGenerator<StreamBatch<Row>, void>;
      /** Ends a stream whose batches are not read after all. */
      close: () => void;
    }
  | { kind: 'unavailable' }
  | { kind: 'refused'; status: number; detail: string };

const ROW_EVENT: Record<StreamSource, string> = {
  traces: 'trace',
  'otlp-traces': 'otlpTrace',
  'pod-logs': 'log',
};

/** An OAP that does not say its `progressInterval` may be set above the
 *  default of 10 seconds, so its silence is judged as if it were 30. */
const ASSUMED_PROGRESS_INTERVAL_MS = 30_000;
const MIN_SILENCE_MS = 30_000;
/** How long the response may take to end once its last line has arrived. */
const DRAIN_MS = 1_000;

const UNAVAILABLE_TTL_MS = 5 * 60_000;
/** Which streams this OAP is known not to serve. One entry per source, holding
 *  the `queryUrl` it was learnt from, so a hot reload to another OAP asks
 *  again. */
const unavailable = new Map<StreamSource, { queryUrl: string; until: number }>();

/** Tests only. */
export function forgetStreamAvailability(): void {
  unavailable.clear();
}

interface Problem {
  title?: string;
  status?: number;
  detail?: string;
}

function problemText(p: Problem, status: number): string {
  return p.detail || p.title || `HTTP ${status}`;
}

async function readProblem(res: Response): Promise<Problem | null> {
  if (!(res.headers.get('content-type') ?? '').includes('application/problem+json')) return null;
  try {
    return (await res.json()) as Problem;
  } catch {
    return {};
  }
}

/**
 * What a non-stream answer means.
 *
 * `absent` is remembered: the storage cannot stream (501), OAP has no such
 * route (its own 404 is plain text), or a proxy in front of OAP lets only
 * `/graphql` through. `notNow` holds for this request alone: OAP serves as many
 * streams as it is allowed to, or something between here and OAP failed or
 * refused this request, for its size say.
 */
function verdictOf(source: StreamSource, status: number, problem: Problem | null): 'absent' | 'notNow' | 'answer' {
  if (status === 501) return 'absent';
  // These are OAP's own, about the query. For Pod logs a 404 is one too: no
  // such Pod, or no such container. A gateway may send problems as well.
  const aboutQuery = status === 400 || status === 500 || status === 503 || (status === 404 && source === 'pod-logs');
  if (problem && aboutQuery) return 'answer';
  return status === 403 || status === 404 || status === 405 ? 'absent' : 'notNow';
}

/** Settles with `work`, or fails and aborts `controller` once `ms` have passed. */
function within<T>(ms: number, controller: AbortController, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const silent = new Error(`OAP sent nothing for ${Math.round(ms / 1000)} seconds`);
      reject(silent);
      controller.abort(silent);
    }, ms);
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function parseLine(line: string): Record<string, unknown> {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`OAP sent a line that is not JSON: ${line.slice(0, 120)}`);
  }
}

/**
 * The lines of an NDJSON body, as many as each read completed. A line may be
 * megabytes long and arrive in many reads, so its pieces are joined once, at
 * the line break.
 */
async function* readLines(read: () => Promise<Uint8Array | null>): AsyncGenerator<string[], void> {
  const decoder = new TextDecoder();
  let pieces: string[] = [];
  for (;;) {
    const chunk = await read();
    const text = chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    const lines: string[] = [];
    let from = 0;
    for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', from)) {
      pieces.push(text.slice(from, nl));
      lines.push(pieces.join(''));
      pieces = [];
      from = nl + 1;
    }
    if (from < text.length) pieces.push(text.slice(from));
    if (lines.length > 0) yield lines;
    // What is left after the last line break is half a line: OAP ends every
    // line it finished.
    if (!chunk) return;
  }
}

export async function openOapStream<Row>(
  opts: GraphqlOptions,
  source: StreamSource,
  body: Record<string, unknown>,
): Promise<StreamAnswer<Row>> {
  const known = unavailable.get(source);
  if (known && known.queryUrl === opts.queryUrl && known.until > Date.now()) return { kind: 'unavailable' };

  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
  let close = (): void => controller.abort();
  const open = async (): Promise<StreamAnswer<Row>> => {
    const f: FetchLike = wireFetchStream(opts.fetch ?? globalThis.fetch.bind(globalThis));
    const res = await f(`${opts.queryUrl.replace(/\/$/, '')}/query/stream/${source}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/x-ndjson, application/problem+json',
        ...(opts.auth ? { authorization: basicAuthHeader(opts.auth.username, opts.auth.password) } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });

    const isStream = res.ok && (res.headers.get('content-type') ?? '').includes('application/x-ndjson');
    if (!isStream || !res.body) {
      const problem = await readProblem(res);
      const verdict = res.ok ? 'absent' : verdictOf(source, res.status, problem);
      // Read rather than cancelled: it is short, and the wire log shows it.
      if (!problem) await res.text().catch(() => '');
      if (verdict === 'answer') {
        return { kind: 'refused', status: res.status, detail: problemText(problem ?? {}, res.status) };
      }
      if (verdict === 'absent') {
        unavailable.set(source, { queryUrl: opts.queryUrl, until: Date.now() + UNAVAILABLE_TTL_MS });
      }
      return { kind: 'unavailable' };
    }

    const reader = res.body.getReader();
    // Set once the header says how long OAP may stay silent; until then the
    // whole opening runs under `timeoutMs`.
    let silenceMs = 0;
    close = (): void => {
      reader.cancel().catch(() => undefined);
      controller.abort();
    };
    const lines = readLines(async () => {
      const next = reader.read();
      const { value, done } = await (silenceMs > 0 ? within(silenceMs, controller, next) : next);
      return done ? null : value;
    });

    const first = await lines.next();
    if (first.done) throw new Error('OAP closed the stream before it sent a header');
    const [headerLine, ...rest] = first.value;
    const opening = parseLine(headerLine!) as { header?: Partial<StreamHeader>; error?: Problem };
    if (opening.error) {
      close();
      const status = opening.error.status ?? 500;
      return { kind: 'refused', status, detail: problemText(opening.error, status) };
    }
    const header: StreamHeader = {
      idsMayRepeat: opening.header?.idsMayRepeat === true,
      ...(typeof opening.header?.progressIntervalMs === 'number'
        ? { progressIntervalMs: opening.header.progressIntervalMs }
        : {}),
      ...(opening.header?.retrievedTimeRange ? { retrievedTimeRange: opening.header.retrievedTimeRange } : {}),
    };
    silenceMs = Math.max(MIN_SILENCE_MS, 3 * (header.progressIntervalMs ?? ASSUMED_PROGRESS_INTERVAL_MS));
    return { kind: 'open', header, silenceMs, batches: batchesOf<Row>(source, rest, lines, controller, close), close };
  };

  try {
    return await within(opts.timeoutMs, controller, open());
  } catch (err) {
    close();
    throw err;
  }
}

async function* batchesOf<Row>(
  source: StreamSource,
  first: string[],
  lines: AsyncGenerator<string[], void>,
  controller: AbortController,
  close: () => void,
): AsyncGenerator<StreamBatch<Row>, void> {
  const rowEvent = ROW_EVENT[source];
  try {
    for (let pending: string[] = first; ; ) {
      const batch: StreamBatch<Row> = { rows: [] };
      let failure: Error | null = null;
      try {
        for (const line of pending) {
          if (!line) continue;
          // One member per line, named after the event. Unknown ones are to be
          // ignored: OAP may add some.
          const event = parseLine(line);
          if (rowEvent in event) batch.rows.push(event[rowEvent] as Row);
          else if ('trailer' in event) batch.completion = (event.trailer as { completion: StreamCompletion }).completion;
          else if ('error' in event) {
            const problem = event.error as Problem;
            failure = new Error(problemText(problem, problem.status ?? 500));
          }
        }
      } catch (err) {
        // The rows before a broken line are as good as those of an earlier read.
        failure = err as Error;
      }
      const quiet = batch.rows.length === 0 && !batch.completion;
      // A failure is not a sign of life, and neither is reading nothing.
      if (!quiet || (pending.length > 0 && !failure)) yield batch;
      if (batch.completion) {
        // Reading to the end of the response lets the next query reuse the
        // connection; closing it here would not.
        await within(DRAIN_MS, controller, lines.next()).catch(() => undefined);
        return;
      }
      if (failure) throw failure;
      const next = await lines.next();
      if (next.done) throw new Error('OAP closed the stream before the end of the result');
      pending = next.value;
    }
  } finally {
    // Whoever stops reading ends the query in OAP and in the storage with it.
    close();
  }
}
