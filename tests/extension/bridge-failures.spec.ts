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

import fs from 'fs/promises';
import net from 'net';
import path from 'path';
import { chromium } from 'playwright';
import { test, expect, extensionId } from './extension-fixtures';

import type { BrowserContext } from 'playwright';

// Definite failures must end the attempt long before this deadline.
const handshakeTimeout = 30_000;

test.describe.configure({ timeout: 180_000 });

async function readLog(logDir: string): Promise<{ phase: string, cause?: string }[]> {
  const [file] = await fs.readdir(logDir);
  const log = await fs.readFile(path.join(logDir, file), 'utf8');
  return log.trim().split('\n').map(line => JSON.parse(line));
}

async function readPhases(logDir: string): Promise<string[]> {
  return (await readLog(logDir)).map(({ phase }) => phase);
}

async function readToken(browserContext: BrowserContext): Promise<string> {
  const tokenPage = await browserContext.newPage();
  await tokenPage.goto(`chrome-extension://${extensionId}/status.html`);
  const [, token] = (await tokenPage.locator('.auth-token-code').textContent())?.split('=') || [];
  await tokenPage.close();
  return token;
}

async function createLauncher(name: string, script: string): Promise<string> {
  const launcher = test.info().outputPath(name);
  await fs.writeFile(launcher, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return launcher;
}

test(`fails at once when the browser cannot be spawned`, async ({ cli }) => {
  const logDir = test.info().outputPath('bridge-logs');
  const start = Date.now();
  const { error } = await cli(['attach', '--extension=chromium'], { env: {
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: test.info().outputPath('no-such-browser'),
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'secret-token',
    PLAYWRIGHT_MCP_BRIDGE_LOG_DIR: logDir,
  } });
  expect(Date.now() - start).toBeLessThan(handshakeTimeout / 2);
  expect(error).toContain('Browser failed to launch: spawn');
  expect(error).toContain('ENOENT');
  expect(error).not.toContain('secret-token');
  expect(await readPhases(logDir)).toEqual(['launch', 'launch-failed', 'failed']);
});

test.describe('browser exit during launch', () => {
  test.skip(process.platform !== 'linux', 'Exit codes are only interpreted on Linux');

  test(`fails at once when the browser exits with an error`, async ({ cli }) => {
    const logDir = test.info().outputPath('bridge-logs');
    const start = Date.now();
    const { error } = await cli(['attach', '--extension=chromium'], { env: {
      PLAYWRIGHT_MCP_EXECUTABLE_PATH: await createLauncher('broken-browser', 'exit 7'),
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'secret-token',
      PLAYWRIGHT_MCP_BRIDGE_LOG_DIR: logDir,
    } });
    expect(Date.now() - start).toBeLessThan(handshakeTimeout / 2);
    expect(error).toContain('Browser exited during launch with code 7');
    expect(error).not.toContain('secret-token');
    expect(await readPhases(logDir)).toEqual(['launch', 'launch-failed', 'failed']);
  });

  for (const [title, name, script] of [
    ['a successful hand-off', 'browser', 'exit 0'],
    ['a Windows browser driven from WSL', 'chrome.exe', 'exit 7'],
  ]) {
    test(`keeps waiting for the extension after ${title}`, async ({ cli }) => {
      const logDir = test.info().outputPath('bridge-logs');
      const { error } = await cli(['attach', '--extension=chromium'], { env: {
        PLAYWRIGHT_MCP_EXECUTABLE_PATH: await createLauncher(name, script),
        PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'secret-token',
        PLAYWRIGHT_MCP_BRIDGE_LOG_DIR: logDir,
        PWMCP_TEST_CONNECTION_TIMEOUT: '2000',
      } });
      expect(error).toContain('Extension connection timeout after 2000ms');
      expect(await readPhases(logDir)).toEqual(['launch', 'timeout']);
    });
  }

  test(`a late launcher failure does not drop the established connection`, async ({ browserWithExtension, cli, server }) => {
    const browserContext = await browserWithExtension.launch();
    const token = await readToken(browserContext);
    const logDir = test.info().outputPath('bridge-logs');
    const marker = test.info().outputPath('launcher-exited');
    const { error } = await cli(['attach', '--extension=chromium'], { env: {
      PLAYWRIGHT_MCP_EXECUTABLE_PATH: await createLauncher('late-failure', `"${process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH ?? chromium.executablePath()}" "$@"\nsleep 3\ntouch "${marker}"\nexit 7`),
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: token,
      PLAYWRIGHT_MCP_BRIDGE_LOG_DIR: logDir,
      PWTEST_EXTENSION_USER_DATA_DIR: browserWithExtension.userDataDir,
    } });
    expect(error).toBe('');
    await expect.poll(() => fs.access(marker).then(() => true, () => false), { timeout: 20_000 }).toBe(true);
    const { output } = await cli(['-s=chromium', 'goto', server.HELLO_WORLD]);
    expect(output).toContain('- Page Title: Title');
    expect(await readPhases(logDir)).toEqual(['launch', 'ws-accepted', 'initialized']);
  });
});

test(`fails at once when the extension rejects the token`, async ({ browserWithExtension, cli, protocolVersion }) => {
  test.skip(protocolVersion === 1, 'v1 opens the relay connection before the token is checked');

  await browserWithExtension.launch();
  const logDir = test.info().outputPath('bridge-logs');
  const start = Date.now();
  const { error } = await cli(['attach', '--extension=chromium'], { env: {
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'wrong-token',
    PLAYWRIGHT_MCP_BRIDGE_LOG_DIR: logDir,
    PWTEST_EXTENSION_USER_DATA_DIR: browserWithExtension.userDataDir,
  } });
  expect(Date.now() - start).toBeLessThan(handshakeTimeout / 2);
  expect(error).toContain('Extension disconnected before initialization: Invalid token provided.');
  expect(error).not.toContain('wrong-token');
  expect(await readPhases(logDir)).toEqual(['launch', 'ws-accepted', 'closed', 'failed']);
  expect((await readLog(logDir)).find(({ phase }) => phase === 'closed')?.cause).toBe('rejected');
});

test(`stops the relay server once the browser is closed`, async ({ browserWithExtension, startClient, server }) => {
  const browserContext = await browserWithExtension.launch();
  const token = await readToken(browserContext);
  const { client, stderr } = await startClient({
    args: ['--extension'],
    env: {
      DEBUG: 'pw:mcp:relay',
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: token,
      PWTEST_EXTENSION_USER_DATA_DIR: browserWithExtension.userDataDir,
    },
  });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });
  const port = +stderr().match(/extension endpoint: ws:\/\/127\.0\.0\.1:(\d+)\//)![1];
  const isListening = () => new Promise<boolean>(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
  expect(await isListening()).toBe(true);
  await client.callTool({ name: 'browser_close', arguments: {} });
  await expect.poll(isListening).toBe(false);
});
