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
 * Live-tail engine for on-demand Kubernetes pod logs.
 *
 * The page is INSTANCE-pinned: the operator picks a pod, then a
 * container, then taps Start. Horizon then follows the container's log
 * (`usePodLogFollow`): the trailing `windowSeconds` first, and every line
 * after it as it is written. An OAP that cannot stream the log is polled
 * instead: each poll fetches the window again and replaces the buffer,
 * every `intervalSeconds` until the operator pauses. Either way this is a
 * true tail — there is no stored history to page through, the logs come
 * live from the K8s API through OAP and are never persisted.
 *
 * Why not vue-query: this is an imperative stream or timer loop, not a
 * declarative cache. The composable owns it and tears it down on unmount
 * + whenever the pinned inputs (instance / container) change, so a stale
 * loop never keeps hitting OAP after the operator navigates away or
 * re-targets.
 *
 * The "no pod can be found" gotcha: a stale instance id (a terminated
 * pod) makes OAP return `errorReason` instead of containers/logs. We
 * surface it verbatim so the view can tell the operator to re-pick a
 * live pod rather than showing a silent empty pane.
 */

import { computed, onUnmounted, readonly, ref, shallowReadonly, shallowRef, watch, type Ref } from 'vue';
import { bff } from '@/api/client';
import type { PodLogLine, PodLogsRequest } from '@/api/scopes/log';
import { usePodLogFollow } from './usePodLogFollow';

/** Tail look-back window per poll (seconds). */
export const WINDOW_OPTS = [
  { label: 'Last 30s', value: 30 },
  { label: 'Last 1m', value: 60 },
  { label: 'Last 5m', value: 300 },
  { label: 'Last 15m', value: 900 },
  { label: 'Last 30m', value: 1800 },
] as const;

/** Poll cadence while tailing (seconds). */
export const INTERVAL_OPTS = [
  { label: '2s', value: 2 },
  { label: '5s', value: 5 },
  { label: '10s', value: 10 },
  { label: '30s', value: 30 },
] as const;

export function useLayerPodLogs(layerKey: Ref<string>, instanceId: Ref<string | null>) {
  const containers = ref<string[]>([]);
  const selectedContainer = ref<string | null>(null);
  const windowSeconds = ref<number>(60);
  const intervalSeconds = ref<number>(5);
  const keywords = ref<string[]>([]);
  const excludes = ref<string[]>([]);

  const lines = shallowRef<PodLogLine[]>([]);
  /** Older lines the pane no longer holds. */
  const dropped = ref(0);
  /** The container stopped while it was followed. */
  const ended = ref(false);
  /** OAP does not stream this log, so the tail polls. Known after a Start. */
  const polling = ref(false);
  const errorReason = ref<string | null>(null);
  /** Why OAP stopped before the end of the window it was read for. */
  const incomplete = ref<string | null>(null);
  const loadingContainers = ref(false);
  const fetching = ref(false);
  const tailing = ref(false);
  const lastUpdatedAt = ref<number | null>(null);

  let timer: ReturnType<typeof setInterval> | null = null;
  let containerRequestGeneration = 0;
  let logRequestGeneration = 0;
  /** Ends the read in flight, and the one it started in OAP. */
  let cancelLogRequest: AbortController | null = null;
  const logRequestsInFlight = new Set<number>();

  const follow = usePodLogFollow({
    publish: (held, letGo) => {
      lines.value = held;
      dropped.value = letGo;
      incomplete.value = null;
      lastUpdatedAt.value = held.length > 0 ? Date.now() : null;
    },
    opened: () => {
      polling.value = false;
    },
    unavailable: startPolling,
    stopped: (why) => {
      tailing.value = false;
      ended.value = why.kind === 'ended';
      if (why.kind !== 'ended') errorReason.value = why.reason;
    },
  });

  interface LogRequestSnapshot {
    layer: string;
    instanceId: string;
    container: string;
    windowSeconds: number;
    keywords: string[] | undefined;
    excludes: string[] | undefined;
  }

  function sameOptionalList(a: string[] | undefined, b: string[]): boolean {
    if (a === undefined) return b.length === 0;
    return a.length === b.length && a.every((value, index) => value === b[index]);
  }

  function isCurrentLogRequest(generation: number, request: LogRequestSnapshot): boolean {
    return generation === logRequestGeneration
      && request.layer === layerKey.value
      && request.instanceId === instanceId.value
      && request.container === selectedContainer.value
      && request.windowSeconds === windowSeconds.value
      && sameOptionalList(request.keywords, keywords.value)
      && sameOptionalList(request.excludes, excludes.value);
  }

  function clearLogResult(): void {
    lines.value = [];
    dropped.value = 0;
    incomplete.value = null;
    ended.value = false;
    errorReason.value = null;
    lastUpdatedAt.value = null;
  }

  function invalidateContainerRequest(): void {
    containerRequestGeneration += 1;
    loadingContainers.value = false;
  }

  function invalidateLogRequest(): void {
    logRequestGeneration += 1;
    cancelLogRequest?.abort();
    cancelLogRequest = null;
    fetching.value = false;
  }

  function stopTail(): void {
    tailing.value = false;
    // Clearing the timer is not enough: the most recent tick may still be
    // awaiting OAP. Orphan it so Pause / re-target can never publish that
    // reply into the current pane.
    invalidateLogRequest();
    follow.stop();
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  /** Reset everything tied to the pinned pod — called when the instance
   *  changes so a tail never bleeds across pods. */
  function resetForInstance(): void {
    stopTail();
    invalidateContainerRequest();
    containers.value = [];
    selectedContainer.value = null;
    clearLogResult();
  }

  async function loadContainers(): Promise<void> {
    const id = instanceId.value;
    const layer = layerKey.value;
    if (!layer || !id) {
      resetForInstance();
      return;
    }
    const generation = ++containerRequestGeneration;
    loadingContainers.value = true;
    errorReason.value = null;
    try {
      const r = await bff.log.podContainers(layer, id);
      if (generation !== containerRequestGeneration || layer !== layerKey.value || id !== instanceId.value) return;
      if (r.errorReason) {
        containers.value = [];
        selectedContainer.value = null;
        errorReason.value = r.errorReason;
        return;
      }
      if (!r.reachable) {
        containers.value = [];
        errorReason.value = r.error ?? 'OAP unreachable';
        return;
      }
      containers.value = r.containers;
      // Auto-pick the first container — the operator almost always wants
      // the app container, and it's listed first by OAP. They can switch.
      selectedContainer.value = r.containers[0] ?? null;
    } catch (err) {
      if (generation !== containerRequestGeneration || layer !== layerKey.value || id !== instanceId.value) return;
      containers.value = [];
      errorReason.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (generation === containerRequestGeneration) loadingContainers.value = false;
    }
  }

  function logConditions(id: string, container: string): PodLogsRequest {
    return {
      serviceInstanceId: id,
      container,
      windowSeconds: windowSeconds.value,
      keywordsOfContent: keywords.value.length ? [...keywords.value] : undefined,
      excludingKeywordsOfContent: excludes.value.length ? [...excludes.value] : undefined,
    };
  }

  async function fetchOnce(): Promise<void> {
    const id = instanceId.value;
    const container = selectedContainer.value;
    const layer = layerKey.value;
    if (!layer || !id || !container) return;
    const generation = logRequestGeneration;
    // A slow poll may outlast the cadence. Skip ticks for this exact input
    // generation; a changed target/window/filter gets a new generation and
    // can start immediately while the now-orphaned transport winds down.
    if (logRequestsInFlight.has(generation)) return;
    logRequestsInFlight.add(generation);
    const body = logConditions(id, container);
    const cancel = new AbortController();
    cancelLogRequest = cancel;
    const request: LogRequestSnapshot = {
      layer,
      instanceId: id,
      container,
      windowSeconds: windowSeconds.value,
      keywords: body.keywordsOfContent,
      excludes: body.excludingKeywordsOfContent,
    };
    fetching.value = true;
    try {
      const r = await bff.log.podLogs(layer, body, cancel.signal);
      if (!isCurrentLogRequest(generation, request)) return;
      if (r.errorReason) {
        // A pod that vanished mid-tail (rollout / scale-down) — stop the
        // loop and surface the reason rather than spinning on errors.
        errorReason.value = r.errorReason;
        stopTail();
        return;
      }
      if (!r.reachable) {
        errorReason.value = r.error ?? 'OAP unreachable';
        stopTail();
        return;
      }
      errorReason.value = null;
      lines.value = r.lines;
      dropped.value = r.dropped ?? 0;
      incomplete.value = r.incomplete ?? null;
      lastUpdatedAt.value = Date.now();
    } catch (err) {
      if (!isCurrentLogRequest(generation, request)) return;
      errorReason.value = err instanceof Error ? err.message : String(err);
      stopTail();
    } finally {
      logRequestsInFlight.delete(generation);
      if (generation === logRequestGeneration) fetching.value = false;
    }
  }

  /** Follows the log, or polls it when OAP turns out not to stream it. Every
   *  Start asks again: what OAP can do changes when it is upgraded, and it
   *  refuses a stream when it already serves too many. */
  function startTail(): void {
    // First, because a restart under a cleared container ends the tail.
    stopTail();
    const id = instanceId.value;
    if (!id || !selectedContainer.value) return;
    clearLogResult();
    tailing.value = true;
    follow.start(layerKey.value, logConditions(id, selectedContainer.value));
  }

  function startPolling(): void {
    polling.value = true;
    if (timer !== null) clearInterval(timer);
    void fetchOnce();
    timer = setInterval(() => void fetchOnce(), intervalSeconds.value * 1000);
  }

  function toggleTail(): void {
    if (!tailing.value) return startTail();
    follow.pause();
    stopTail();
  }

  // Re-fetch containers whenever the pinned pod changes; tear down any
  // running tail first so it can't keep hitting the old pod.
  watch(
    [layerKey, instanceId],
    () => {
      resetForInstance();
      void loadContainers();
    },
    { immediate: true },
  );

  // Changing container / window / filters while tailing restarts the tail
  // so OAP re-runs the query with the new condition;
  // while paused it just clears the now-stale buffer for the next Start.
  watch([selectedContainer, windowSeconds], () => {
    invalidateLogRequest();
    clearLogResult();
    if (tailing.value) startTail();
  });
  watch(intervalSeconds, () => {
    invalidateLogRequest();
    // `polling` still holds the last Start's answer while the next one is asked.
    if (timer !== null) startPolling();
  });
  watch([keywords, excludes], () => {
    invalidateLogRequest();
    clearLogResult();
    if (tailing.value) startTail();
  }, { deep: true });

  onUnmounted(() => {
    stopTail();
    invalidateContainerRequest();
  });

  /** Nothing to show yet, because the answer is not here. */
  const reading = computed(() => lines.value.length === 0 && (follow.reading.value || fetching.value));

  return {
    containers: readonly(containers),
    selectedContainer,
    windowSeconds,
    intervalSeconds,
    keywords,
    excludes,
    lines: shallowReadonly(lines),
    dropped: readonly(dropped),
    ended: readonly(ended),
    polling: readonly(polling),
    reading,
    errorReason: readonly(errorReason),
    incomplete: readonly(incomplete),
    loadingContainers: readonly(loadingContainers),
    fetching: readonly(fetching),
    tailing: readonly(tailing),
    lastUpdatedAt: readonly(lastUpdatedAt),
    loadContainers,
    fetchOnce,
    startTail,
    stopTail,
    toggleTail,
  };
}
