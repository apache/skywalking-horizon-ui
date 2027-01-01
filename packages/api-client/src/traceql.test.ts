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

import { describe, expect, it } from 'vitest';
import { traceqlLiteral, traceqlLiteralValue } from './traceql.js';

describe('a TraceQL string literal', () => {
  it('escapes quotes, backslashes and line breaks', () => {
    expect(traceqlLiteral('SELECT "id"')).toBe('"SELECT \\"id\\""');
    expect(traceqlLiteral('C:\\temp\\new')).toBe('"C:\\\\temp\\\\new"');
    expect(traceqlLiteral('SELECT 1\r\nFROM t')).toBe('"SELECT 1\\r\\nFROM t"');
  });

  it('reads back the value it was written from', () => {
    for (const value of ['a', 'a"b', 'C:\\new\\', 'a\\\nb', '\\n', 'a\r\n"b"\\']) {
      expect(traceqlLiteralValue(traceqlLiteral(value).slice(1, -1))).toBe(value);
    }
  });

  it('keeps a backslash that starts no escape, as OAP does', () => {
    expect(traceqlLiteralValue('\\d+\\t')).toBe('\\d+\t');
  });
});
