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

import { test, expect } from '../support/diagnostics.js';
import { OTLP_GENAI_CALLER, OTLP_LAYER } from '../fixture.js';

// On BanyanDB, OAP streams the OTLP trace list. When it cannot, Horizon lists
// the same traces from the TraceQL search without a word, so the header that
// names the stream is the one place a stream that never worked would show.

test('the OTLP Traces tab reads its list from the stream', async ({ page, pageErrors }) => {
  await page.goto(`/layer/${OTLP_LAYER}/traceql-otlp-trace`);
  await page.locator('button.tql-run-btn').click();

  const list = page.locator('.tql-list-card');
  await expect(list.locator('.tr-row-card').first()).toBeVisible({ timeout: 45_000 });
  await expect(list.locator('.tql-api')).toHaveText('/query/stream/otlp-traces');
  await expect(list.locator('.tql-incomplete')).toHaveCount(0);

  // A trace of the list opens through the TraceQL API, by the id the stream gave.
  await list.locator('.tr-row-card').first().click();
  await expect(page.locator('.tql-detail-split')).toContainText(OTLP_GENAI_CALLER, { timeout: 45_000 });

  expect(pageErrors, 'an uncaught error during mount blanks the page').toEqual([]);
});
