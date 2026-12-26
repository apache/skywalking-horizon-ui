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
import { MESH_DP_SUFFIX, MESH_LAYER, POD_LOG_SERVICE } from '../fixture.js';

// A Pod log comes from the Kubernetes API, so it needs a cluster, and following
// it is what no unit test proves: every hop from the container to the page has
// to hand a line on while the response is still open. When OAP cannot follow,
// the page polls and still fills with lines, so the test also asks that no poll
// was sent.

test('the Pod Logs tab follows a container as it writes', async ({ page, pageErrors }) => {
  const asked = new Set<string>();
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/pod-logs')) asked.add(new URL(r.url()).pathname);
  });

  const control = (label: string) =>
    page.locator('.pod-logs label.ctrl').filter({ has: page.locator('.lbl', { hasText: label }) }).locator('select');

  // OAP can know the Pod before the attributes it finds the Pod by, and the page
  // asks for the list once: load it again until the Pod's containers are there,
  // each time after OAP has answered.
  const pod = control('Pod').locator('option', { hasText: new RegExp(`^${POD_LOG_SERVICE}-.+${MESH_DP_SUFFIX}$`) });
  const container = control('Container').locator(`option[value="${POD_LOG_SERVICE}"]`);
  await expect(async () => {
    await page.goto(`/layer/${MESH_LAYER}/pod-logs`);
    await selectService(page, POD_LOG_SERVICE);
    await expect(pod).toHaveCount(1, { timeout: 5_000 });
    await control('Pod').selectOption((await pod.getAttribute('value'))!);
    await expect(container.or(page.locator('.pod-logs .banner')).first()).toBeAttached({ timeout: 20_000 });
    await expect(container).toBeAttached({ timeout: 1_000 });
  }).toPass({ timeout: 45_000 });
  // The Pod also runs the Envoy sidecar, so say which container.
  await control('Container').selectOption(POD_LOG_SERVICE);
  await page.locator('.tail-btn').click();

  await expect(page.locator('.pane .view-line', { hasText: `/${POD_LOG_SERVICE}/0` }).first()).toBeVisible({
    timeout: 45_000,
  });
  await expect(page.locator('.ph-state')).toHaveText('Live');

  const lines = async (): Promise<number> =>
    Number((await page.locator('.ph-count').first().innerText()).match(/\d+/)?.[0] ?? 0);
  const before = await lines();
  await expect.poll(lines, { timeout: 30_000, message: 'no new line arrived' }).toBeGreaterThan(before);

  await expect(control('Interval'), 'the page is polling').toHaveCount(0);
  expect([...asked]).toEqual([`/api/layer/${MESH_LAYER}/pod-logs/follow`]);
  await expect(page.locator('.pod-logs .banner')).toHaveCount(0);

  await page.locator('.tail-btn').click();
  await expect(page.locator('.ph-state')).toHaveText('Paused');

  expect(pageErrors, 'an uncaught error during mount blanks the page').toEqual([]);
});
