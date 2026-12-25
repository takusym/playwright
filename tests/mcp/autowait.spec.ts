/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { test, expect } from './fixtures';

test('racy navigation destroys context', async ({ client, server }) => {
  server.setContent('/', `
    <button onclick='setTimeout(() => window.location = "about:blank", 100)'>Submit</button>
  `, 'text/html');

  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: {
      element: 'Submit button',
      target: 'e2',
    },
  })).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Submit' }).click();`,
    page: expect.stringContaining(`about:blank`),
  });
});

test('waits for the requested time after an action', async ({ client, server }) => {
  server.setContent('/data', 'data', 'text/plain');
  server.setContent('/', `
    <button onclick="fetch('/data').then(r => r.text())">Submit</button>
    <script>
      window.delays = [];
      const originalSetTimeout = window.setTimeout;
      window.setTimeout = (callback, delay) => {
        window.delays.push(delay);
        return originalSetTimeout(callback, delay);
      };
    </script>
  `, 'text/html');

  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_click',
    arguments: {
      element: 'Submit button',
      target: 'e2',
    },
  });

  // Once after the click, once more after the request it has started.
  expect(await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: '() => window.delays.join()' },
  })).toHaveResponse({
    result: `"500,500"`,
  });
});
