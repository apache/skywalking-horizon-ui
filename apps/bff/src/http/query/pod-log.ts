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
 * On-demand Pod logs — live-tail a Kubernetes pod's container logs,
 * fetched on demand straight from the K8s API through OAP and NEVER
 * persisted. Backs the per-layer "Pod Logs" tab.
 *
 *   GET  /api/layer/:key/pod-logs/containers?instance=<id>
 *        → list the pod's containers (OAP `listContainers`).
 *   POST /api/layer/:key/pod-logs
 *        → one container's logs over a rolling SECOND window (OAP
 *          `/query/stream/pod-logs`, or `ondemandPodLogs` without it).
 *   POST /api/layer/:key/pod-logs/follow
 *        → the same window, and then every line as the container writes it,
 *          relayed as NDJSON. Without OAP's stream it answers `unavailable`,
 *          and the caller polls the window instead.
 *
 * OAP sharp edges these routes smooth:
 *   - The feature is DISABLED by default on OAP (logs can leak secrets).
 *     When off — or when the pod can't be resolved (a stale instance id
 *     from a terminated pod) — OAP returns `errorReason` instead of data.
 *     We forward it verbatim so the UI can show a hint rather than an
 *     empty pane.
 *   - The window is SECOND-precision (live tail), formatted in OAP-local
 *     time via the cached server offset. `container` is REQUIRED by the
 *     OAP condition.
 */

import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { FetchLike, PodLogFollowEvent, PodLogFollowRefusal, PodLogLine } from '@skywalking-horizon-ui/api-client';
import type { AuthDeps } from '../../user/middleware.js';
import { requireAuth } from '../../user/middleware.js';
import { graphqlPost, buildOapOpts, type GraphqlOptions } from '../../client/graphql.js';
import { openOapStream, type StreamAnswer } from '../../client/stream-query.js';
import { clientGone } from '../client-gone.js';
import { fmtSecond, getServerOffsetMinutes } from '../../util/window.js';

export interface PodLogRouteDeps extends AuthDeps {
  fetch?: FetchLike;
}

/** Default tail window in seconds when the client omits one. Matches
 *  the UI picker's smallest sensible "recent" slice. */
const DEFAULT_WINDOW_SEC = 60;
const MAX_WINDOW_SEC = 30 * 60; // cap at 30m — same ceiling as booster-ui
/** A followed log ends after this long, and the page opens it anew from its
 *  last line. Who may read is decided when a request arrives, so this is how
 *  long an expired token, a sign-out or a narrowed role can go unnoticed. */
const RENEW_MS = 60_000;
/** How long a browser may leave what was written to it unread. */
const UNREAD_MS = 60_000;
/** The same once Horizon is closing. */
const CLOSING_GRACE_MS = 1_000;

const QUERY_CONTAINERS = /* GraphQL */ `
  query ListContainers($condition: OndemandContainergQueryCondition) {
    containers: listContainers(condition: $condition) {
      errorReason
      containers
    }
  }
`;

const QUERY_POD_LOGS = /* GraphQL */ `
  query OndemandPodLogs($condition: OndemandLogQueryCondition) {
    logs: ondemandPodLogs(condition: $condition) {
      errorReason
      logs {
        content
        timestamp
      }
    }
  }
`;

interface OapContainers {
  errorReason?: string | null;
  containers?: string[] | null;
}
interface OapPodLogLine {
  content?: string | null;
  timestamp?: number | null;
}
interface OapPodLogs {
  errorReason?: string | null;
  logs?: OapPodLogLine[] | null;
}

const logBodySchema = z
  .object({
    serviceInstanceId: z.string().min(1),
    container: z.string().min(1),
    windowSeconds: z.number().int().positive().optional(),
    keywordsOfContent: z.array(z.string().min(1)).optional(),
    excludingKeywordsOfContent: z.array(z.string().min(1)).optional(),
  })
  .strict();

const followBodySchema = logBodySchema.extend({
  /** Go on from here instead of from the start of the window: the time of the
   *  last line the caller holds. */
  sinceMs: z.number().int().positive().optional(),
});

function windowSecondsOf(body: { windowSeconds?: number }): number {
  return Math.min(MAX_WINDOW_SEC, body.windowSeconds ?? DEFAULT_WINDOW_SEC);
}

/** `OndemandLogQueryCondition`, for GraphQL and for the stream alike. */
function conditionOf(
  body: z.infer<typeof logBodySchema>,
  startMs: number,
  endMs: number,
  offsetMinutes: number,
): Record<string, unknown> & { duration: { start: string; end: string; step: 'SECOND' } } {
  return {
    serviceInstanceId: body.serviceInstanceId,
    container: body.container,
    duration: { start: fmtSecond(startMs, offsetMinutes), end: fmtSecond(endMs, offsetMinutes), step: 'SECOND' },
    ...(body.keywordsOfContent?.length ? { keywordsOfContent: body.keywordsOfContent } : {}),
    ...(body.excludingKeywordsOfContent?.length
      ? { excludingKeywordsOfContent: body.excludingKeywordsOfContent }
      : {}),
  };
}

/** What one window may hold, as OAP's GraphQL query limits it too. */
const MAX_LINES = 10_000;

/** The log's own terms in the page's: milliseconds here, unlike the GraphQL
 *  query. */
function lineOf(row: OapPodLogLine): PodLogLine {
  return { content: row.content ?? '', timestamp: row.timestamp ?? null };
}

/** One window from the stream, its newest `MAX_LINES`, or null when OAP does
 *  not stream Pod logs. `incomplete` says why the stream broke after the lines
 *  that are here. */
async function readStreamedWindow(
  opts: GraphqlOptions,
  condition: Record<string, unknown>,
): Promise<{ lines: PodLogLine[]; dropped: number; errorReason: string | null; incomplete?: string } | null> {
  const answer = await openOapStream<OapPodLogLine>(opts, 'pod-logs', { condition, follow: false });
  if (answer.kind === 'unavailable') return null;
  if (answer.kind === 'refused') return { lines: [], dropped: 0, errorReason: answer.detail };
  let lines: PodLogLine[] = [];
  let dropped = 0;
  const keepNewest = (): void => {
    const over = Math.max(0, lines.length - MAX_LINES);
    dropped += over;
    lines = lines.slice(over);
  };
  let incomplete: string | undefined;
  try {
    for await (const { rows } of answer.batches) {
      for (const row of rows) lines.push(lineOf(row));
      if (lines.length > 2 * MAX_LINES) keepNewest();
    }
  } catch (err) {
    if (lines.length === 0) throw err;
    incomplete = err instanceof Error ? err.message : String(err);
  }
  keepNewest();
  return { lines, dropped, errorReason: null, ...(incomplete ? { incomplete } : {}) };
}

type OpenPodLog = Extract<StreamAnswer<OapPodLogLine>, { kind: 'open' }>;

/** OAP's stream in the terms the page reads: one `lines` event for whatever
 *  arrived together, so a burst costs the browser one update.
 *
 *  `renewal` ends the read in OAP. It has a timer of its own, because a quiet
 *  container may send nothing for longer than `RENEW_MS`. */
async function* followEvents(
  stream: OpenPodLog,
  stopped: AbortSignal,
  renewal: AbortController,
): AsyncGenerator<string, void> {
  const write = (event: PodLogFollowEvent): string => `${JSON.stringify(event)}\n`;
  const timer = setTimeout(() => renewal.abort(), RENEW_MS);
  try {
    yield write({ type: 'open', silenceMs: stream.silenceMs });
    for await (const { rows, completion } of stream.batches) {
      if (rows.length > 0) {
        yield write({ type: 'lines', lines: rows.map(lineOf) });
      }
      if (completion) {
        yield write({ type: 'end', reason: completion === 'TIME_LIMIT' ? completion : 'SOURCE_ENDED' });
      } else if (rows.length === 0) {
        yield write({ type: 'alive' });
      }
    }
  } catch (err) {
    if (stopped.aborted) return;
    yield write(
      renewal.signal.aborted
        ? { type: 'end', reason: 'TIME_LIMIT' }
        : { type: 'error', message: err instanceof Error ? err.message : String(err) },
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Drops the connection of a browser that keeps it open and no longer reads:
 *  nothing else would end the response, nor the read in OAP behind it. */
async function* whileRead(events: AsyncGenerator<string, void>, response: FastifyReply['raw']): AsyncGenerator<string, void> {
  for await (const text of events) {
    const unread = setTimeout(() => response.destroy(), UNREAD_MS);
    try {
      yield text;
    } finally {
      clearTimeout(unread);
    }
  }
}

function validLayerKey(k: string): boolean {
  return /^[a-z0-9_]+$/i.test(k);
}

export function registerPodLogRoutes(app: FastifyInstance, deps: PodLogRouteDeps): void {
  const auth = requireAuth(deps);

  app.get(
    '/api/layer/:key/pod-logs/containers',
    { preHandler: auth },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { key } = req.params as { key: string };
      if (!validLayerKey(key)) return reply.code(400).send({ error: 'invalid_layer_key' });
      const instance = (req.query as { instance?: string }).instance ?? '';
      if (!instance) {
        return reply.send({ containers: [], errorReason: null, reachable: true, generatedAt: Date.now() });
      }
      const opts = buildOapOpts(deps.config.current, deps.fetch);
      try {
        const data = await graphqlPost<{ containers: OapContainers }>(opts, QUERY_CONTAINERS, {
          condition: { serviceInstanceId: instance },
        });
        const c = data.containers ?? {};
        return reply.send({
          containers: c.containers ?? [],
          // OAP returns a non-empty errorReason when the pod can't be
          // found (stale instance) or the feature is disabled. The
          // empty-string case is normalized to null.
          errorReason: c.errorReason ? c.errorReason : null,
          reachable: true,
          generatedAt: Date.now(),
        });
      } catch (err) {
        return reply.send({
          containers: [],
          errorReason: null,
          reachable: false,
          error: err instanceof Error ? err.message : String(err),
          generatedAt: Date.now(),
        });
      }
    },
  );

  app.post(
    '/api/layer/:key/pod-logs',
    { preHandler: auth },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { key } = req.params as { key: string };
      if (!validLayerKey(key)) return reply.code(400).send({ error: 'invalid_layer_key' });
      const parsed = logBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.flatten() });
      }
      const body = parsed.data;
      const opts = buildOapOpts(deps.config.current, deps.fetch, clientGone(reply));
      const offset = await getServerOffsetMinutes(deps.config, deps.fetch);

      const endMs = Date.now();
      const condition = conditionOf(body, endMs - windowSecondsOf(body) * 1000, endMs, offset);
      const { duration } = condition;

      try {
        const streamed = await readStreamedWindow(opts, condition);
        if (streamed) {
          return reply.send({ ...streamed, reachable: true, generatedAt: Date.now(), window: duration });
        }
        const data = await graphqlPost<{ logs: OapPodLogs }>(opts, QUERY_POD_LOGS, { condition });
        const l = data.logs ?? {};
        const lines = (l.logs ?? []).map((row) => ({
          content: row.content ?? '',
          // OAP returns timestamp in epoch SECONDS; surface milliseconds
          // so the UI's date handling matches every other timestamp it
          // renders (echarts / Date all expect ms).
          timestamp: typeof row.timestamp === 'number' ? row.timestamp * 1000 : null,
        }));
        return reply.send({
          lines,
          errorReason: l.errorReason ? l.errorReason : null,
          reachable: true,
          generatedAt: Date.now(),
          window: duration,
        });
      } catch (err) {
        return reply.send({
          lines: [],
          errorReason: null,
          reachable: false,
          error: err instanceof Error ? err.message : String(err),
          generatedAt: Date.now(),
          window: duration,
        });
      }
    },
  );

  // Streams that are open now. Fastify waits for every response before it
  // closes, and these would hold a restart for as long as OAP follows. One
  // whose browser no longer reads cannot end by itself: what was written to it
  // is still waiting.
  const following = new Map<AbortController, FastifyReply['raw']>();
  let closed = false;
  app.addHook('preClose', async () => {
    closed = true;
    for (const [stream, response] of following) {
      stream.abort();
      setTimeout(() => response.destroy(), CLOSING_GRACE_MS).unref();
    }
  });

  app.post(
    '/api/layer/:key/pod-logs/follow',
    { preHandler: auth },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { key } = req.params as { key: string };
      if (!validLayerKey(key)) return reply.code(400).send({ error: 'invalid_layer_key' });
      const parsed = followBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.flatten() });
      }
      const body = parsed.data;

      const closing = new AbortController();
      const gone = clientGone(reply);
      // A client that is gone already has closed its response, and nothing
      // would take this one off the list again.
      if (!gone.aborted) {
        following.set(closing, reply.raw);
        reply.raw.once('close', () => following.delete(closing));
      }
      // Kept alive, the connection would outlive the answer and hold a restart
      // until it had been idle for long enough.
      reply.header('connection', 'close');
      // Its access checks were still running when the others were ended.
      if (closed) closing.abort();
      const stopped = AbortSignal.any([gone, closing.signal]);
      const refuse = (r: PodLogFollowRefusal): FastifyReply => reply.send(r);
      if (stopped.aborted) return refuse({ outcome: 'unreachable', error: 'Horizon is restarting' });

      const offset = await getServerOffsetMinutes(deps.config, deps.fetch);
      const now = Date.now();
      const startMs = Math.max(body.sinceMs ?? now - windowSecondsOf(body) * 1000, now - MAX_WINDOW_SEC * 1000);
      // Following goes past the end of the duration, but OAP still wants one
      // that is after its start, which a node whose clock is ahead is not.
      const condition = conditionOf(body, startMs, Math.max(now, startMs + 1000), offset);

      const renewal = new AbortController();
      let answer: StreamAnswer<OapPodLogLine>;
      try {
        answer = await openOapStream<OapPodLogLine>(
          buildOapOpts(deps.config.current, deps.fetch, AbortSignal.any([stopped, renewal.signal])),
          'pod-logs',
          { condition, follow: true },
        );
      } catch (err) {
        return refuse({ outcome: 'unreachable', error: err instanceof Error ? err.message : String(err) });
      }
      if (answer.kind === 'unavailable') return refuse({ outcome: 'unavailable' });
      if (answer.kind === 'refused') return refuse({ outcome: 'refused', reason: answer.detail });
      return reply
        .type('application/x-ndjson')
        // A proxy that buffers would hold the lines back until there are many.
        .header('x-accel-buffering', 'no')
        .send(Readable.from(whileRead(followEvents(answer, stopped, renewal), reply.raw), { objectMode: false }));
    },
  );
}
