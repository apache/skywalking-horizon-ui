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
import { selectService } from '../support/layer.js';
import { MESH_DP_SUFFIX, MESH_LAYER, ROVER_SERVICE } from '../fixture.js';

// In this project, not beside the Pod Logs test: a second name for a Pod can
// only come from rover, and the readiness check ahead of this project is what
// waits for rover to have reported on this service.

test('a mesh Pod is listed once, by the name its logs are read by', async ({ page, pageErrors }) => {
  await page.goto(`/layer/${MESH_LAYER}/pod-logs`);
  await selectService(page, ROVER_SERVICE);

  // Every entry but the placeholder: a second name may not start like the first.
  const picker = page.locator('.pod-logs label.ctrl').filter({ has: page.locator('.lbl', { hasText: 'Pod' }) });
  await expect(picker.locator('option:not([value=""])')).toHaveText([
    new RegExp(`^${ROVER_SERVICE}-.+${MESH_DP_SUFFIX}$`),
  ]);

  expect(pageErrors, 'an uncaught error during mount blanks the page').toEqual([]);
});
