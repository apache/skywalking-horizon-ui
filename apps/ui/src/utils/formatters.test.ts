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
import { fmtMetricAs, formatDuration } from './formatters';

describe('fmtMetricAs — elapsed and duration formats', () => {
  it('renders elapsed seconds adaptively without an " ago" suffix', () => {
    expect(fmtMetricAs(45, 'elapsed')).toBe('45s');
    expect(fmtMetricAs(90, 'elapsed')).toBe('1m 30s');
    expect(fmtMetricAs(602_000, 'elapsed')).toBe('6d 23h');
    expect(fmtMetricAs(0, 'elapsed')).toBe('0s');
    expect(fmtMetricAs(-5, 'elapsed')).toBe('0s');
    expect(fmtMetricAs(null, 'elapsed')).toBe('—');
  });

  it('keeps the " ago" suffix for duration and compact single-unit form for axes', () => {
    expect(fmtMetricAs(90, 'duration')).toBe('1m 30s ago');
    expect(formatDuration(602_000, true)).toBe('6d');
    expect(formatDuration(7_200, true)).toBe('2h');
  });
});
