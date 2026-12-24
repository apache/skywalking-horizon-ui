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

/** One line of a container's log, as it was written. */
export interface PodLogLine {
  content: string;
  /** ms epoch, or null when OAP sent none. */
  timestamp: number | null;
}

/**
 * What a followed Pod log sends, one JSON object per line.
 *
 * Only `end` means that OAP ended the stream itself. A stream that stops
 * without it was cut, and the log goes on without the reader.
 */
export type PodLogFollowEvent =
  /** The container was found. It may still write nothing for a long time, so
   *  `silenceMs` says how long the stream may send nothing before it is dead. */
  | { type: 'open'; silenceMs: number }
  | { type: 'lines'; lines: PodLogLine[] }
  | { type: 'alive' }
  /** `SOURCE_ENDED`: the container stopped. `TIME_LIMIT`: Horizon ends a
   *  stream after a minute, to check anew who may read it, and OAP has a limit
   *  of its own. A new stream goes on. */
  | { type: 'end'; reason: 'SOURCE_ENDED' | 'TIME_LIMIT' }
  | { type: 'error'; message: string };

/** The JSON answer to a follow request that opened no stream. */
export type PodLogFollowRefusal =
  /** OAP does not offer the stream; the log can still be polled. */
  | { outcome: 'unavailable' }
  /** OAP's own reason: no such Pod, no such container, Kubernetes failed. */
  | { outcome: 'refused'; reason: string }
  | { outcome: 'unreachable'; error: string };
