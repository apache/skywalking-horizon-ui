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
 * Follows one container's log: the lines of the window, then every new line as
 * the container writes it. Shared by the Pod Logs tab and Log inspect, which
 * own the target, the buttons and what a stop looks like.
 *
 * Three things end a stream while the operator still wants it, and none of them
 * is theirs to deal with: OAP follows for a limited time, a connection breaks,
 * and a browser tab in the background gives its connection back. The follow
 * then goes on from the last line it holds. OAP's window starts at whole
 * seconds, so the lines of that second arrive twice and replace the ones held.
 */

import { onScopeDispose, readonly, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { bff } from '@/api/client';
import type { PodLogLine, PodLogsRequest } from '@/api/scopes/log';

/** The newest lines kept, the same number a polled window holds at most. */
export const MAX_LINES = 10_000;

/** Lines that arrive within this time reach the screen as one update. */
const FLUSH_MS = 150;

/** A stream that lived this long and then broke is worth opening again. One
 *  that breaks sooner would only break again, over and over. */
const STABLE_MS = 10_000;

/** The BFF gives up on a silent OAP first and says so; this is for a BFF that
 *  is no longer there to say anything. */
const SILENCE_GRACE_MS = 10_000;

/** A browser opens about six connections to one HTTP/1.1 server, over all its
 *  tabs. A tab nobody looks at gives its one back. */
const HIDDEN_GRACE_MS = 30_000;

/** The BFF goes back this far at most. After a longer break the log has a hole,
 *  so it is read afresh instead of continued. */
const MAX_WINDOW_SECONDS = 30 * 60;

export type PodLogStop =
  /** The container stopped. */
  | { kind: 'ended' }
  /** OAP will not give this log, in its own words. */
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; reason: string };

export interface PodLogFollowHandlers {
  /** The lines held, after every change. `dropped` counts the older ones that
   *  were let go. */
  publish: (lines: PodLogLine[], dropped: number) => void;
  /** The container was found and its log is being followed. */
  opened: () => void;
  /** OAP does not stream this log. Nothing was read, and polling can. */
  unavailable: () => void;
  /** Nothing more will come. The lines published before stay as they are. */
  stopped: (why: PodLogStop) => void;
}

export function usePodLogFollow(handlers: PodLogFollowHandlers) {
  const { t } = useI18n({ useScope: 'global' });
  /** A stream is being opened: what is on screen may not be all there is. */
  const reading = ref(false);

  let target: { layer: string; request: PodLogsRequest } | null = null;
  /** The stream whose events count. Every other one is on its way out. */
  let current: AbortController | null = null;
  let startedAt = 0;
  let lines: PodLogLine[] = [];
  let dropped = 0;
  let arrived: PodLogLine[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  let suspendedAt: number | null = null;

  function flush(): void {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (arrived.length === 0) return;
    const all = lines.concat(arrived);
    arrived = [];
    const over = Math.max(0, all.length - MAX_LINES);
    dropped += over;
    lines = over > 0 ? all.slice(over) : all;
    handlers.publish(lines, dropped);
  }

  function reset(): void {
    lines = [];
    arrived = [];
    dropped = 0;
    startedAt = Date.now();
    handlers.publish(lines, dropped);
  }

  function closeStream(): void {
    const closing = current;
    current = null;
    clearTimeout(silenceTimer);
    closing?.abort();
  }

  function start(layer: string, request: PodLogsRequest): void {
    stop();
    target = { layer, request };
    reset();
    void read(false);
  }

  function stop(): void {
    closeStream();
    clearTimeout(flushTimer);
    clearTimeout(hiddenTimer);
    flushTimer = undefined;
    suspendedAt = null;
    target = null;
    reading.value = false;
  }

  function end(why: PodLogStop): void {
    flush();
    stop();
    handlers.stopped(why);
  }

  /** Where a stream that goes on has to start: at the last line held or, when
   *  the container wrote none, where the first stream started. */
  function goOn(request: PodLogsRequest): PodLogsRequest & { sinceMs?: number } {
    const last = lines.at(-1)?.timestamp;
    if (last) return { ...request, sinceMs: last };
    const since = Math.ceil((Date.now() - startedAt) / 1000) + (request.windowSeconds ?? 0);
    return { ...request, windowSeconds: Math.min(MAX_WINDOW_SECONDS, since) };
  }

  async function read(goingOn: boolean): Promise<void> {
    if (!target) return;
    const { layer, request } = target;
    flush();
    closeStream();
    const mine = new AbortController();
    current = mine;
    reading.value = true;
    let openedAt = 0;
    let replacing = goingOn;
    try {
      const follow = await bff.log.followPodLogs(layer, goingOn ? goOn(request) : request, mine.signal);
      if (current !== mine) return;
      if (follow.outcome === 'unavailable') {
        stop();
        handlers.unavailable();
        return;
      }
      if (follow.outcome === 'refused') return end({ kind: 'refused', reason: follow.reason });
      if (follow.outcome === 'unreachable') return end({ kind: 'failed', reason: follow.error });
      let silenceMs = 0;
      for await (const event of follow.events) {
        if (current !== mine) return;
        clearTimeout(silenceTimer);
        if (event.type === 'open') {
          openedAt = Date.now();
          silenceMs = event.silenceMs + SILENCE_GRACE_MS;
          reading.value = false;
          handlers.opened();
        } else if (event.type === 'lines') {
          if (replacing) dropFrom(event.lines[0]?.timestamp);
          replacing = false;
          for (const line of event.lines) arrived.push(line);
          flushTimer ??= setTimeout(flush, FLUSH_MS);
        } else if (event.type === 'end') {
          if (event.reason === 'SOURCE_ENDED') return end({ kind: 'ended' });
          break;
        } else if (event.type === 'error') {
          throw new Error(event.message);
        }
        silenceTimer = setTimeout(() => mine.abort(cut()), silenceMs);
      }
      throw cut();
    } catch (err) {
      if (current !== mine) return;
      if (openedAt > 0 && Date.now() - openedAt >= STABLE_MS) return void read(true);
      end({ kind: 'failed', reason: err instanceof Error ? err.message : String(err) });
    }
  }

  function cut(): Error {
    return new Error(t('The connection closed before the log ended.'));
  }

  /** Lets go of the lines from `timestamp` on, which are arriving again. */
  function dropFrom(timestamp: number | null | undefined): void {
    if (!timestamp) return;
    let keep = lines.length;
    while (keep > 0 && (lines[keep - 1]!.timestamp ?? 0) >= timestamp) keep -= 1;
    lines = lines.slice(0, keep);
  }

  function suspend(): void {
    if (!target) return;
    flush();
    closeStream();
    suspendedAt = Date.now();
  }

  function onVisibility(): void {
    clearTimeout(hiddenTimer);
    if (document.hidden) {
      if (target) hiddenTimer = setTimeout(suspend, HIDDEN_GRACE_MS);
      return;
    }
    if (suspendedAt === null) return;
    const hole = Date.now() - suspendedAt >= MAX_WINDOW_SECONDS * 1000;
    suspendedAt = null;
    if (hole) reset();
    void read(!hole);
  }

  document.addEventListener('visibilitychange', onVisibility);
  onScopeDispose(() => {
    document.removeEventListener('visibilitychange', onVisibility);
    stop();
  });

  return { reading: readonly(reading), start, stop };
}
