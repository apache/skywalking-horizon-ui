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
import { mount, type DOMWrapper } from '@vue/test-utils';
import { i18n } from '@/i18n';
import ChatComposer from './ChatComposer.vue';
import ChatStarters from './ChatStarters.vue';

const global = { plugins: [i18n] };

async function pressEnterWhileComposing(field: Pick<DOMWrapper<Element>, 'trigger'>) {
  await field.trigger('keydown', { key: 'Enter', isComposing: true });
  await field.trigger('keydown', { key: 'Enter', keyCode: 229 });
}

describe('AI chat fields during IME composition', () => {
  it('leaves Enter to the IME rather than sending the half-composed question', async () => {
    const w = mount(ChatComposer, { global });
    const input = w.get('textarea');
    await input.setValue('느린 서비스 알려줘');
    await pressEnterWhileComposing(input);
    expect(w.emitted('send')).toBeUndefined();

    await input.trigger('keydown', { key: 'Enter' });
    expect(w.emitted('send')).toEqual([['느린 서비스 알려줘']]);
    w.unmount();
  });

  it('leaves Enter to the IME rather than asking a starter with a half-composed name', async () => {
    const w = mount(ChatStarters, { props: { starters: ['Why is <service> slow?'] }, global });
    await w.get('.stx__chip').trigger('click');
    const input = w.get('input');
    await input.setValue('결제');
    await pressEnterWhileComposing(input);
    expect(w.emitted('ask')).toBeUndefined();

    await input.trigger('keydown', { key: 'Enter' });
    expect(w.emitted('ask')).toEqual([['Why is 결제 slow?']]);
    w.unmount();
  });
});
