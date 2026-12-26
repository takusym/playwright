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

// A program opens such a session while the user works in another tab.
test(`a background session whose connect page was blocked stays behind the user's tab`, async ({ browserWithExtension, cli, server, protocolVersion }) => {
  test.skip(protocolVersion === 1, 'rech uses protocol v2');
  test.slow();
  // The token outlives this Chrome. The next one starts without the extension.
  const firstContext = await browserWithExtension.launch();
  const statusPage = await firstContext.newPage();
  await statusPage.goto(`chrome-extension://${extensionId}/status.html`);
  const [, token] = (await statusPage.locator('.auth-token-code').textContent())!.split('=');
  await firstContext.close();

  let pagesOpened = 0;
  let extensionLoadedAt = 0;
  let opening: ReturnType<typeof cli>;
  const browserContext = await browserWithExtension.launch('cdp-unpacked', async browserContext => {
    const usersPage = await browserContext.newPage();
    await usersPage.goto(server.PREFIX + '/users-own');
    browserContext.on('page', () => { ++pagesOpened; });
    const connectPagePromise = browserContext.waitForEvent('page');
    opening = cli(['open', server.PREFIX + '/a'], { env: {
      PWTEST_EXTENSION_USER_DATA_DIR: browserWithExtension.userDataDir,
      PLAYWRIGHT_MCP_EXTENSION: '1',
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: token,
      PLAYWRIGHT_MCP_EXTENSION_SESSION: JSON.stringify({ session: 'test-session', graceMs: 2_000, policy: 'all', background: true }),
      PLAYWRIGHT_MCP_BACKGROUND: '1',
    } });
    const connectPage = await connectPagePromise;
    await expect.poll(() => connectPage.url()).toBe('chrome-error://chromewebdata/');
    await usersPage.bringToFront();
    extensionLoadedAt = Date.now();
  });

  const { output, error } = await opening!;
  expect(error).toBe('');
  const openPaths = () => browserContext.pages().map(page => new URL(page.url()).pathname).filter(path => path !== 'blank').sort();
  expect(openPaths()).toEqual(['/a', '/users-own']);
  expect(pagesOpened, 'pages opened by the relay').toBe(1);
  const [front] = await browserContext.serviceWorkers()[0].evaluate(() => (globalThis as any).chrome.tabs.query({ active: true }));
  expect(front.url).toBe(server.PREFIX + '/users-own');
  expect(front.lastAccessed, 'no other tab came to the front since').toBeLessThanOrEqual(extensionLoadedAt);

  // The reloaded page became the session's tab, so it closes once the session is lost.
  process.kill(Number(output.match(/opened with pid (\d+)/)![1]), 'SIGKILL');
  await expect.poll(openPaths, { timeout: 20_000 }).toEqual(['/users-own']);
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

// Chrome enables the extension only after the recovery page has opened, so both pages load together.
test(`recovery page connects when the first page is closed before it has read the token`, async ({ browserWithExtension, server, protocolVersion }) => {
  // The token outlives this Chrome. In the next one no page has read it yet.
  const firstContext = await browserWithExtension.launch();
  const statusPage = await firstContext.newPage();
  await statusPage.goto(`chrome-extension://${extensionId}/status.html`);
  const [, token] = (await statusPage.locator('.auth-token-code').textContent())!.split('=');
  await firstContext.close();

  const browserContext = await browserWithExtension.launch();
  await browserContext.addInitScript(() => {
    if (window.name === 'first')
      window.stop(); // The first page has not got to its own script yet.
    if (!location.search.includes('recoveryAttempt=1'))
      return;
    const { runtime } = (window as any).chrome;
    const sendMessage = runtime.sendMessage;
    runtime.sendMessage = (message: any) => {
      const response = sendMessage(message);
      if (message.type === 'connectionRequested') {
        // Both pages run in one thread. Keep it busy while the worker closes the first page, then read the token there.
        const end = performance.now() + 1_000;
        while (performance.now() < end) {}
        window.open('', 'first')!.localStorage.getItem('auth-token');
      }
      return response;
    };
  });
  const connection = server.waitForWebSocket();
  const params = new URLSearchParams({ mcpRelayUrl: `ws://127.0.0.1:${server.PORT}/ws`, protocolVersion: String(protocolVersion), token, client: '{"name":"test"}', attempt: '00000000-0000-4000-8000-000000000001' });
  const recoveryPage = await browserContext.newPage();
  await recoveryPage.goto(`chrome-extension://${extensionId}/manifest.json`);
  const firstPagePromise = browserContext.waitForEvent('page');
  await recoveryPage.evaluate(url => { window.open(url, 'first'); }, `connect.html?${params}`);
  const firstPage = await firstPagePromise;
  await expect.poll(() => firstPage.url()).toContain('connect.html');
  await recoveryPage.goto(`chrome-extension://${extensionId}/connect.html?${params}&recoveryAttempt=1`);

  await expect(recoveryPage.getByText('"test" connected.')).toBeVisible();
  await expect.poll(() => firstPage.isClosed()).toBe(true);
  expect((await connection).readyState).toBe(1 /* OPEN */);
});

test(`a token that the user replaces while the page connects is no longer valid`, async ({ browserWithExtension, server, protocolVersion }) => {
  const browserContext = await browserWithExtension.launch();
  const statusPage = await browserContext.newPage();
  await statusPage.goto(`chrome-extension://${extensionId}/status.html`);
  const [, token] = (await statusPage.locator('.auth-token-code').textContent())!.split('=');

  // Holds back what the worker says until there is a new token.
  await browserContext.addInitScript(() => {
    const { runtime } = (window as any).chrome;
    const sendMessage = runtime.sendMessage;
    runtime.sendMessage = async (message: any) => {
      const response = await sendMessage(message);
      if (message.type === 'connectionRequested')
        await new Promise(resolve => { (window as any).__goOn = resolve; });
      return response;
    };
  });
  const connectPage = await browserContext.newPage();
  const params = new URLSearchParams({ mcpRelayUrl: `ws://127.0.0.1:${server.PORT}/ws`, protocolVersion: String(protocolVersion), token, client: '{"name":"test"}' });
  await connectPage.goto(`chrome-extension://${extensionId}/connect.html?${params}`);
  await connectPage.waitForFunction(() => (window as any).__goOn);
  await statusPage.getByRole('button', { name: 'Generate new token' }).click();
  await expect(statusPage.locator('.auth-token-code')).not.toContainText(token);
  await connectPage.evaluate(() => (window as any).__goOn());
  await expect(connectPage.getByText('Invalid token provided.')).toBeVisible();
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
