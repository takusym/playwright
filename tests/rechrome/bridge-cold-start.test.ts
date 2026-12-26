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

import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';

const realSetTimeout = globalThis.setTimeout;
const connect = (expires?: number) => `chrome-extension://test/connect.html?mcpRelayUrl=ws%3A%2F%2F127.0.0.1%3A12345%2Frelay${expires ? `&expires=${expires}` : ''}`;
const later = () => connect(Date.now() + 60_000);

type Tab = { id: number, url?: string, pendingUrl?: string, status: string };
let tabs: Tab[];
let loadedTabIds: number[];
let reloads: number[];
let extensionReloads: number;
let checks: number;
let onQuery: (check: number) => void;
let onReload: () => Promise<void>;
let background: typeof import('../../packages/extension/src/background');
let reloadBlockedConnectPages: () => Promise<void>;

beforeEach(async () => {
  tabs = [];
  loadedTabIds = [];
  reloads = [];
  extensionReloads = 0;
  onQuery = () => {};
  onReload = async () => {};
  const event = { addListener() {}, removeListener() {} };
  (globalThis as any).chrome = {
    runtime: { id: 'test', onMessage: event, onStartup: event, onInstalled: event, reload: () => extensionReloads++, getManifest: () => ({ version: '1.0.0' }),
      ContextType: { TAB: 'TAB' },
      getURL: (p: string) => 'chrome-extension://test/' + p,
      getContexts: async () => loadedTabIds.map(tabId => ({ tabId })),
    },
    action: { onClicked: event },
    alarms: { onAlarm: event, create: async () => {}, clear: async () => {} },
    storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
    windows: { onRemoved: event },
    tabGroups: { query: async () => [] },
    tabs: { onRemoved: event, onReplaced: event, onUpdated: event, onActivated: event, onCreated: event,
      query: async () => {
        onQuery(++checks);
        return tabs.map(tab => ({ ...tab }));
      },
      reload: (id: number) => {
        reloads.push(id);
        return onReload();
      },
    },
  };
  // Run the delayed checks right away.
  (globalThis as any).setTimeout = (callback: () => void) => queueMicrotask(callback);
  background = await import('../../packages/extension/src/background');
  reloadBlockedConnectPages = () => background.reloadBlockedConnectPages(() => {});
  // The module creates an instance of its own. Let that one finish while there are no tabs.
  await new Promise(resolve => realSetTimeout(resolve, 0));
  checks = 0;
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
});

test('reloads a blocked connect page once, even if it stays blocked', async () => {
  tabs = [{ id: 1, url: later(), status: 'complete' }, { id: 2, url: later(), status: 'complete' }];
  await reloadBlockedConnectPages();
  expect(reloads).toEqual([1, 2]);
  expect(extensionReloads).toBe(0);
});

test('the worker looks for blocked pages when it starts', async () => {
  tabs = [{ id: 1, url: later(), status: 'complete' }];
  new background.PlaywrightExtension();
  await new Promise(resolve => realSetTimeout(resolve, 0));
  expect(reloads).toEqual([1]);
});

// The daemon can ask for that as soon as the worker runs. It would close the page that is just loading.
test('the extension does not reload itself while a page that it reloaded is loading', async () => {
  tabs = [{ id: 1, url: later(), status: 'complete' }, { id: 2, url: later(), status: 'complete' }];
  const extension: any = new background.PlaywrightExtension();
  expect(extension._inTheWay([])).toBeUndefined();
  await new Promise(resolve => realSetTimeout(resolve, 0));
  expect([...extension._loading.keys()]).toEqual([1, 2]);
  expect(extension._inTheWay([])).toBe('A session is just starting');
  try {
    // The client of the first page is gone by the time it asks. The second one stays blocked and never does.
    const answer = await new Promise(resolve => extension._onMessage({ type: 'connectionRequested', mcpRelayUrl: 'ws://127.0.0.1:1/gone', protocolVersion: 1 }, { tab: { id: 1 } }, resolve));
    expect(answer).toMatchObject({ success: false });
    expect([...extension._loading.keys()]).toEqual([2]);
    setSystemTime(Date.now() + 31_000);
    expect(extension._inTheWay([])).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

// The link can be up before Chrome has shown the error in the tab.
test('the extension does not reload itself while a connect page is blocked or loading', async () => {
  const { local } = (globalThis as any).chrome.storage;
  Object.assign(local, { set: async () => {}, remove: async () => {} });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ json: async () => ({ version: '99.0.0' }) })) as any;
  try {
    const extension: any = new background.PlaywrightExtension();
    const reload = () => extension._daemonLinks._do('reload', { version: '99.0.0' });
    await new Promise(resolve => realSetTimeout(resolve, 0)); // the worker is done with its own checks
    for (const tab of [{ status: 'loading', url: later() }, { status: 'loading', url: '', pendingUrl: later() }, { status: 'complete', url: later() }]) {
      extension._loading.clear();
      tabs = [{ id: 1, ...tab }];
      await expect(reload()).rejects.toThrow('A session is just starting');
    }
    expect(extensionReloads).toBe(0);

    // It stays blocked. That is no reason to wait for ever.
    setSystemTime(Date.now() + 31_000);
    await reload();
    expect(extensionReloads).toBe(1);

    // Nor are these: a page that has loaded, and one whose client has given up.
    setSystemTime();
    extension._loading.clear();
    loadedTabIds = [1];
    tabs = [{ id: 1, url: later(), status: 'complete' }, { id: 2, url: connect(Date.now() - 1), status: 'complete' }];
    await reload();
    expect(extensionReloads).toBe(2);
  } finally {
    setSystemTime();
    globalThis.fetch = realFetch;
  }
});

test('leaves every other tab alone', async () => {
  tabs = [
    { id: 1, url: later(), status: 'complete' }, // loaded, may be waiting for the user
    { id: 2, url: connect(Date.now() - 1), status: 'complete' }, // its client has given up
    { id: 3, url: connect(), status: 'complete' }, // no deadline
    { id: 4, url: later(), status: 'loading' },
    { id: 5, url: later().replace('//test/', '//other/'), status: 'complete' },
    { id: 6, url: 'https://example.com/?next=' + encodeURIComponent(later()), status: 'complete' },
    { id: 7, url: later().replace('connect.html', 'status.html'), status: 'complete' },
    { id: 8, status: 'complete' },
  ];
  loadedTabIds = [1];
  await reloadBlockedConnectPages();
  expect(reloads).toEqual([]);
});

test('finds a page that is blocked after the first check', async () => {
  tabs = [{ id: 1, url: later(), status: 'loading' }];
  onQuery = check => {
    if (check === 3)
      tabs[0].status = 'complete';
  };
  await reloadBlockedConnectPages();
  expect(reloads).toEqual([1]);
});

test('a failing check does not reject and does not stop later checks', async () => {
  tabs = [{ id: 1, url: later(), status: 'complete' }];
  onQuery = check => {
    if (check < 3)
      throw new Error('Tabs cannot be queried right now');
  };
  await reloadBlockedConnectPages();
  expect(reloads).toEqual([1]);
});

test('a tab that is closed during the check does not affect the other tabs', async () => {
  tabs = [{ id: 1, url: later(), status: 'complete' }, { id: 2, url: later(), status: 'complete' }];
  onReload = async () => { throw new Error('No tab with id'); };
  await reloadBlockedConnectPages();
  expect(reloads).toEqual([1, 2]);
});
