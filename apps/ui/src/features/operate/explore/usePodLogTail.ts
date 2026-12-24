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
 * Pods live-tail engine for the Log inspect tool. Start follows the
 * container's log (`usePodLogFollow`, shared with the per-layer Pod Logs
 * tab); an OAP that cannot stream it is polled instead, `runOnce` every
 * interval over the rolling Window. Pause stops either. The tail is torn
 * down on unmount, on switching away from pods, and on any entity change,
 * and restarted when a window or filter changes, so a stale loop never keeps
 * hitting OAP or stacks fetches. The one-shot read (`runOnce`) and the pane
 * state stay with the view, so its Refresh path can reuse them verbatim.
 *
 * `runOnce` is the view's `runPodQuery` — the reentrancy-guarded tick wraps
 * it (so overlapping ticks never stack when a slow OAP response outlasts the
 * interval), marks the pane queried + clears the prior soft-error before
 * fetching, and stops the loop on a hard error so it doesn't spin on
 * failures.
 */

import { computed, onUnmounted, readonly, ref, watch, type Ref } from 'vue';
import type { PodLogLine } from '@/api/scopes/log';
import { usePodLogFollow } from '@/layer/pod-logs/usePodLogFollow';
import type { PodLogTarget } from './usePodLogSource';

export interface PodLogTailDeps {
  /** Active log source — the tail only arms while this is `pods`. */
  logSource: Ref<string>;
  /** Whether a pod + container are both selected (run is allowed). */
  canRun: Ref<boolean>;
  /** The container and conditions to follow, or null when none is picked. */
  target: () => PodLogTarget | null;
  /** Puts the held lines in the pane. `dropped` counts older ones let go. */
  publish: (lines: PodLogLine[], dropped: number) => void;
  /** Poll cadence (seconds). */
  intervalSeconds: Ref<number>;
  /** Re-targeting inputs — any change tears the tail down. */
  retargetWatch: Array<Ref<unknown>>;
  /** Window inputs — changes restart while tailing. */
  windowWatch: Array<Ref<unknown>>;
  /** Deep-watched filter inputs (chip arrays) — restart while tailing. */
  filterWatch: Array<Ref<unknown>>;
  /** Marks the pane as queried before a tick fetches. */
  hasQueried: Ref<boolean>;
  /** Hard error — set by `runOnce`; a non-null value stops the loop. */
  errorMsg: Ref<string | null>;
  /** OAP soft-error reason — cleared before each tick. */
  podErrorReason: Ref<string | null>;
  /** The actual fetch (the view's `runPodQuery`). */
  runOnce: () => Promise<void>;
  /** Orphan a request that may still be awaiting OAP when this polling
   *  generation is stopped or replaced. */
  invalidateRun?: () => void;
}

export function usePodLogTail(deps: PodLogTailDeps) {
  const tailing = ref(false);
  /** OAP does not stream this log, so the tail polls. Known after a Start. */
  const polling = ref(false);
  /** The container stopped while it was followed. */
  const ended = ref(false);
  const ticking = ref(false);
  let timer: ReturnType<typeof setInterval> | null = null;
  let tickGeneration = 0;
  const ticksInFlight = new Set<number>();

  const follow = usePodLogFollow({
    publish: deps.publish,
    opened: () => {
      polling.value = false;
    },
    unavailable: startPolling,
    stopped: (why) => {
      tailing.value = false;
      ended.value = why.kind === 'ended';
      if (why.kind === 'refused') deps.podErrorReason.value = why.reason;
      else if (why.kind === 'failed') deps.errorMsg.value = why.reason;
    },
  });

  function stopTail(): void {
    tailing.value = false;
    tickGeneration += 1;
    ticking.value = false;
    ended.value = false;
    follow.stop();
    deps.invalidateRun?.();
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
  function startTail(): void {
    stopTail();
    const target = deps.logSource.value === 'pods' && deps.canRun.value ? deps.target() : null;
    if (!target) return;
    tailing.value = true;
    deps.hasQueried.value = true;
    deps.errorMsg.value = null;
    deps.podErrorReason.value = null;
    follow.start(target.layer, target.body);
  }
  function startPolling(): void {
    polling.value = true;
    tickGeneration += 1;
    deps.invalidateRun?.();
    if (timer !== null) clearInterval(timer);
    void tick();
    timer = setInterval(() => void tick(), deps.intervalSeconds.value * 1000);
  }
  function toggleTail(): void {
    if (!tailing.value) return startTail();
    follow.pause();
    stopTail();
  }
  function onConditionChange(): void {
    if (tailing.value) startTail();
    // The pane is cleared for the new condition, and the note about the log it
    // held goes with it.
    else ended.value = false;
  }

  // One poll tick: a reentrancy-guarded `runOnce` so overlapping ticks
  // never stack (a slow OAP response can outlast the interval). Marks the
  // pane as queried + clears the prior soft-error before fetching, then
  // resolves; a hard error stops the loop so it doesn't spin on failures.
  async function tick(): Promise<void> {
    const generation = tickGeneration;
    if (ticksInFlight.has(generation)) return;
    ticksInFlight.add(generation);
    ticking.value = true;
    deps.hasQueried.value = true;
    deps.errorMsg.value = null;
    deps.podErrorReason.value = null;
    try {
      await deps.runOnce();
      if (generation === tickGeneration && deps.errorMsg.value) stopTail();
    } finally {
      ticksInFlight.delete(generation);
      if (generation === tickGeneration) ticking.value = false;
    }
  }

  // Re-targeting the pod (pod / container / layer / service change) tears the
  // tail down — a loop must never bleed across pods. Window / filter changes
  // while tailing restart it so OAP re-runs with the new
  // condition (mirrors the per-layer Pod Logs tab); paused, they just take
  // effect on the next Start.
  watch(deps.retargetWatch, stopTail);
  watch(deps.windowWatch, onConditionChange);
  watch(deps.filterWatch, onConditionChange, { deep: true });
  watch(deps.intervalSeconds, () => {
    // `polling` still holds the last Start's answer while the next one is asked.
    if (timer !== null) startPolling();
  });
  onUnmounted(stopTail);

  return {
    tailing,
    polling: readonly(polling),
    ended: readonly(ended),
    /** An answer is on its way. */
    reading: computed(() => follow.reading.value || ticking.value),
    startTail,
    stopTail,
    toggleTail,
  };
}
