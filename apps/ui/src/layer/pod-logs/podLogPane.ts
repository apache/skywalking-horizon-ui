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
 * Puts a growing log into a read-only Monaco pane by changing only what
 * changed. Setting the whole text again for every line would lose the
 * operator's selection and search, and redraw ten thousand lines a few times a
 * second.
 */

import * as monaco from 'monaco-editor';
import type { PodLogLine } from '@/api/scopes/log';

/** How near the end still counts as reading the newest line, in pixels. */
const AT_END_PX = 40;

/** One log line is one line of the pane, so the pane's line numbers count log
 *  lines: a line break a program wrote inside a line becomes a space. */
function textOf(line: PodLogLine): string {
  return line.content.replace(/[\r\n]+$/, '').replace(/[\r\n]+/g, ' ');
}

export interface LineChange {
  /** Lines to remove from the top. */
  top: number;
  /** Lines after those that stay as they are. */
  keep: number;
}

/** What `next` keeps of `prev`. Lines are the same objects while they are held,
 *  so an update that shares none has replaced the log. */
export function lineChange(prev: readonly PodLogLine[], next: readonly PodLogLine[]): LineChange {
  const top = next.length > 0 ? prev.indexOf(next[0]!) : -1;
  if (top < 0) return { top: prev.length, keep: 0 };
  let keep = 0;
  while (keep < next.length && prev[top + keep] === next[keep]) keep += 1;
  return { top, keep };
}

/** Text taken out of the pane before it is built anew, at least. */
const REBUILD_CHARS = 1_000_000;

/** Returns what puts a log into the pane, called with every line it holds. */
export function createLogPane(
  editor: monaco.editor.IStandaloneCodeEditor,
  model: monaco.editor.ITextModel,
): (next: readonly PodLogLine[]) => void {
  let shown: readonly PodLogLine[] = [];
  let removed = 0;

  function setAll(): void {
    model.setValue(shown.map(textOf).join('\n'));
    removed = 0;
  }

  return (next) => {
    const { top, keep } = lineChange(shown, next);
    shown = next;
    if (keep === 0) {
      setAll();
      if (next.length > 0) toEnd(editor, model);
      return;
    }
    const following = editor.getScrollTop() + editor.getLayoutInfo().height >= editor.getScrollHeight() - AT_END_PX;

    // From the bottom up, so that no edit moves the lines of the next one.
    const added = next.slice(keep).map(textOf);
    const last = model.getLineCount();
    model.applyEdits([{
      range: new monaco.Range(top + keep, model.getLineMaxColumn(top + keep), last, model.getLineMaxColumn(last)),
      text: added.map((text) => `\n${text}`).join(''),
    }]);
    if (top > 0) {
      // Lines above the ones being read go away, and those must not move.
      const gone = editor.getTopForLineNumber(top + 1) - editor.getTopForLineNumber(1);
      const at = editor.getScrollTop();
      const before = model.getValueLength();
      model.applyEdits([{ range: new monaco.Range(1, 1, top + 1, 1), text: '' }]);
      removed += before - model.getValueLength();
      if (!following) editor.setScrollTop(Math.max(0, at - gone));
    }
    if (removed > Math.max(REBUILD_CHARS, model.getValueLength())) {
      // Monaco keeps the text an edit took out for as long as the model lives,
      // so a log that is followed for hours would never stop growing.
      const at = editor.getScrollTop();
      const selections = editor.getSelections();
      setAll();
      if (selections) editor.setSelections(selections);
      editor.setScrollTop(at);
    }
    if (following) toEnd(editor, model);
  };
}

function toEnd(editor: monaco.editor.IStandaloneCodeEditor, model: monaco.editor.ITextModel): void {
  editor.revealLine(model.getLineCount(), monaco.editor.ScrollType.Immediate);
}
