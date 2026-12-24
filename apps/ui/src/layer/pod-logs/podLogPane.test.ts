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

vi.mock('monaco-editor', () => ({
  Range: class { constructor(readonly fromLine: number, readonly fromCol: number, readonly toLine: number, readonly toCol: number) {} },
}));
const { createLogPane, lineChange } = await import('./podLogPane');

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

/** A pane 100 rows high, one pixel a row, whose lines wrap after 1000
 *  characters, over a model that remembers how often its whole text was set. */
function fakePane() {
  let text = '';
  let scrollTop = 0;
  const state = { sets: 0, text: () => text, scrollTop: () => scrollTop, scrollTo: (y: number) => { scrollTop = y; } };
  const rows = (): string[] => text.split('\n');
  const offset = (l: number, c: number): number => rows().slice(0, l - 1).reduce((n, r) => n + r.length + 1, 0) + c - 1;
  const model = {
    setValue: (v: string) => { text = v; state.sets += 1; scrollTop = 0; },
    getLineCount: () => rows().length,
    getLineMaxColumn: (l: number) => rows()[l - 1]!.length + 1,
    getValueLength: () => text.length,
    applyEdits: ([e]: Array<{ range: { fromLine: number; fromCol: number; toLine: number; toCol: number }; text: string }>) => {
      const { range: r } = e!;
      text = text.slice(0, offset(r.fromLine, r.fromCol)) + e!.text + text.slice(offset(r.toLine, r.toCol));
    },
  };
  const heightOf = (lines: string[]): number => lines.reduce((n, r) => n + Math.max(1, Math.ceil(r.length / 1000)), 0);
  const editor = {
    getScrollTop: () => scrollTop,
    setScrollTop: (y: number) => { scrollTop = Math.max(0, Math.min(y, heightOf(rows()) - 100)); },
    getScrollHeight: () => heightOf(rows()),
    getLayoutInfo: () => ({ height: 100 }),
    getTopForLineNumber: (l: number) => heightOf(rows().slice(0, l - 1)),
    getSelections: () => null,
    revealLine: (l: number) => { scrollTop = Math.max(0, heightOf(rows().slice(0, l - 1)) + 1 - 100); },
  };
  return { state, show: createLogPane(editor as never, model as never) };
}

describe('a log that is followed for hours', () => {
  const HELD = 500;
  const log = Array.from({ length: 20_000 }, (_, i): PodLogLine => ({ timestamp: i, content: `${i} ${'x'.repeat(200)}` }));
  const held = (upTo: number): PodLogLine[] => log.slice(Math.max(0, upTo - HELD), upTo);

  it('is built anew now and then, for Monaco to forget the lines that went', () => {
    const { state, show } = fakePane();
    for (let upTo = 100; upTo <= log.length; upTo += 100) show(held(upTo));
    // 4 MB went through a pane that lets go of what it kept after each one.
    expect(state.sets).toBeGreaterThanOrEqual(3);
    expect(state.sets).toBeLessThan(10);
    expect(state.text()).toBe(held(log.length).map((l) => l.content).join('\n'));
    expect(state.scrollTop()).toBe(HELD - 100);
  });

  it('goes on showing the end after a line that wraps many times', () => {
    const { state, show } = fakePane();
    const long: PodLogLine = { timestamp: 1, content: 'x'.repeat(80_000) };
    const lines = [...held(HELD), long];
    show(lines);
    expect(state.scrollTop()).toBe(HELD + 80 - 100);
    show([...lines, { timestamp: 2, content: 'next' }]);
    expect(state.scrollTop()).toBe(HELD + 81 - 100);
  });

  it('leaves the lines being read where they are', () => {
    const { state, show } = fakePane();
    show(held(HELD));
    state.scrollTo(300);
    const reading = (): string => state.text().split('\n')[state.scrollTop()]!;
    const line = reading();
    for (let upTo = HELD + 10; upTo <= HELD + 300; upTo += 10) show(held(upTo));
    expect(reading()).toBe(line);
  });
});
