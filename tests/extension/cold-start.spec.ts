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

import { test, expect, clickAllowAndSelect, extensionId, startWithExtensionFlag } from './extension-fixtures';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Page } from 'playwright';

// The relay opens the connect page from Chrome's command line. When that also starts Chrome, the
// page can be requested before the extension is enabled and end up as ERR_BLOCKED_BY_CLIENT.
// Loading the extension only after the page was blocked reproduces that order without a race.
test(`connect page blocked before the extension was enabled is reloaded`, async ({ browserWithExtension, startClient, server }) => {
  let connectPage: Page;
  let navigateResponse: ReturnType<Client['callTool']>;
  await browserWithExtension.launch('cdp-unpacked', async browserContext => {
    const client = await startWithExtensionFlag(browserWithExtension, startClient);
    const connectPagePromise = browserContext.waitForEvent('page');
    navigateResponse = client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });
    connectPage = await connectPagePromise;
    await expect.poll(() => connectPage.url()).toBe('chrome-error://chromewebdata/');
  });

  // There is no token, so the relay never opens its recovery page and only a reload can help.
  await clickAllowAndSelect(connectPage, 'Welcome');
  expect(await navigateResponse).toHaveResponse({
    snapshot: expect.stringContaining(`- generic [active] [ref=e1]: Hello, world!`),
  });
});

// The first page is reloaded and the relay opens its recovery page at about the same time. The relay
// accepts one connection, so closing the page that is getting it would end the session.
test(`recovery page gives way to the first page while that one is connecting`, async ({ browserWithExtension, server, protocolVersion }) => {
  const browserContext = await browserWithExtension.launch();
  const firstPage = await browserContext.newPage();
  await firstPage.goto(`chrome-extension://${extensionId}/status.html`);
  const [, token] = (await firstPage.locator('.auth-token-code').textContent())!.split('=');

  // Stands in for the relay and holds back the first connection until the recovery page is there.
  const upgrade = server.waitForUpgrade();
  const connection = server.waitForWebSocket();
  const params = new URLSearchParams({ mcpRelayUrl: `ws://127.0.0.1:${server.PORT}/relay`, protocolVersion: String(protocolVersion), token, client: '{"name":"test"}', attempt: '00000000-0000-4000-8000-000000000001' });
  await firstPage.goto(`chrome-extension://${extensionId}/connect.html?${params}`);
  const { doUpgrade } = await upgrade;
  const recoveryPage = await browserContext.newPage();
  await recoveryPage.goto(`chrome-extension://${extensionId}/connect.html?${params}&recoveryAttempt=1`);
  await expect(recoveryPage.getByText('is trying to connect')).toBeVisible();
  doUpgrade();

  await expect(firstPage.getByText('"test" connected.')).toBeVisible();
  await expect.poll(() => recoveryPage.isClosed()).toBe(true);
  expect((await connection).readyState).toBe(1 /* OPEN */);
});

test(`connect page waiting for approval is not reloaded when the worker restarts`, async ({ browserWithExtension }) => {
  const browserContext = await browserWithExtension.launch();
  const connectPage = await browserContext.newPage();
  const params = new URLSearchParams({ mcpRelayUrl: 'ws://127.0.0.1:1/no-relay', protocolVersion: '2', expires: String(Date.now() + 600_000) });
  await connectPage.goto(`chrome-extension://${extensionId}/connect.html?${params}`);
  await expect(connectPage.getByRole('button', { name: 'Allow & select' }).first()).toBeVisible();
  await connectPage.evaluate(() => { (window as any).__loadedOnce = true; });

  const [worker] = browserContext.serviceWorkers();
  await worker.evaluate(() => { (self as any).__beforeRestart = true; });
  const cdp = await browserContext.browser()!.newBrowserCDPSession();
  const findWorker = async () => (await cdp.send('Target.getTargets')).targetInfos.find(info => info.type === 'service_worker' && info.url.includes(extensionId));
  await cdp.send('Target.closeTarget', { targetId: (await findWorker())!.targetId });
  await expect.poll(findWorker).toBe(undefined);
  // Any message starts the worker again. Playwright keeps using the same Worker object for it.
  await connectPage.evaluate(() => (window as any).chrome.runtime.sendMessage({ type: 'getConnectionStatus' }));
  expect(await worker.evaluate(() => (self as any).__beforeRestart)).toBe(undefined);

  // Outlast the checks for blocked pages that the worker makes in its first 3 seconds.
  await worker.evaluate(() => new Promise(f => setTimeout(f, 3_500)));
  expect(await connectPage.evaluate(() => (window as any).__loadedOnce)).toBe(true);
});
