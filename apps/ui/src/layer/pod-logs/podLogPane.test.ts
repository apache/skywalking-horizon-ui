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

import { describe, expect, it, vi } from 'vitest';
import type { PodLogLine } from '@/api/scopes/log';

vi.mock('monaco-editor', () => ({}));
const { lineChange } = await import('./podLogPane');

const lines = (...names: string[]): PodLogLine[] => names.map((content, i) => ({ content, timestamp: i }));

describe('lineChange', () => {
  const [a, b, c, d, e] = lines('a', 'b', 'c', 'd', 'e');

  it.each([
    ['only adds', [a, b], [a, b, c], { top: 0, keep: 2 }],
    ['lets the oldest go and adds', [a, b, c], [b, c, d], { top: 1, keep: 2 }],
    ['replaces the last second', [a, b, c], [a, b, d, e], { top: 0, keep: 2 }],
    ['does all three', [a, b, c], [b, d, e], { top: 1, keep: 1 }],
    ['changes nothing', [a, b], [a, b], { top: 0, keep: 2 }],
    ['fills an empty pane', [], [a], { top: 0, keep: 0 }],
    ['empties it', [a, b], [], { top: 2, keep: 0 }],
  ])('%s', (_name, prev, next, change) => {
    expect(lineChange(prev as PodLogLine[], next as PodLogLine[])).toEqual(change);
  });

  it('takes a polled window for a new log, though the text is the same', () => {
    expect(lineChange(lines('a', 'b'), lines('a', 'b'))).toEqual({ top: 2, keep: 0 });
  });
});
