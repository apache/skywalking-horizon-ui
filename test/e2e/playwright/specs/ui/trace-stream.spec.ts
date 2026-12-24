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
import { LAYER } from '../fixture.js';

// On BanyanDB, OAP streams a trace query, and Horizon reads both trace lists
// from that stream. When it cannot, it reads the same rows over GraphQL without
// a word, so the page that names the API it read is the one place a stream that
// never worked would show. The `es` case holds the other half: a storage that
// cannot stream, and a list read over GraphQL.

const STREAM = '/query/stream/traces';

test('the traces tab reads its list from the stream', async ({ page, pageErrors }) => {
  await page.goto(`/layer/${LAYER}/trace`);
  await page.locator('button.tr-run-btn').click();

  await expect(page.locator('.tr-rowlist .tr-row-card').first()).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('.tr-api-banner code')).toHaveText(STREAM);
  await expect(page.locator('.banner.err')).toHaveCount(0);

  expect(pageErrors, 'an uncaught error during mount blanks the page').toEqual([]);
});

test('Trace inspect reads its list from the stream', async ({ page, pageErrors }) => {
  await page.goto('/operate/trace-inspect');
  await page.locator('button.iq-run').click();

  await expect(page.locator('.iq-list-card .tr-row-card').first()).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('.iq-api-banner code')).toHaveText(STREAM);
  await expect(page.locator('.iq-incomplete')).toHaveCount(0);

  expect(pageErrors, 'an uncaught error during mount blanks the page').toEqual([]);
});
