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

import { afterAll, beforeEach, expect, test } from 'bun:test';

// After a slow cold start the reloaded first page and the relay's recovery page can be live at the
// same time. The relay accepts one connection, so closing the page that has it ends the session.
const relay = 'ws://127.0.0.1:12345/extension/relay';
const connect = (query = '') => `chrome-extension://test/connect.html?attempt=00000000-0000-4000-8000-000000000001&mcpRelayUrl=${encodeURIComponent(relay)}${query}`;
const first = { id: 1, windowId: 1, url: connect() };
const recovery = { id: 2, windowId: 1, url: connect('&recoveryAttempt=1') };

class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor() { sockets.push(this); }
  accept() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  send() {}
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

let sockets: FakeWebSocket[];
let tabs: { id: number, windowId: number, url: string }[];
let openTabs: number[];
let navigated: Map<number, string>;
let beforeRemove: () => Promise<void>;
let queryGroups: () => Promise<[]>;
let request: (tab: typeof first, protocolVersion?: number) => Promise<{ success: boolean }>;
let allow: (tab: typeof first) => Promise<{ success: boolean }>;
let extension: any;

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const requestAndAllow = async (tab: typeof first, protocolVersion: number) => {
  const response = await request(tab, protocolVersion);
  return response.success ? await allow(tab) : response;
};

// Bun runs all test files in one process.
const realWebSocket = globalThis.WebSocket;
afterAll(() => { globalThis.WebSocket = realWebSocket; });

beforeEach(async () => {
  sockets = [];
  openTabs = [1, 2];
  navigated = new Map();
  beforeRemove = async () => {};
  queryGroups = async () => [];
  tabs = [first, recovery];
  const event = () => ({ addListener() {}, removeListener() {} });
  const createdListeners: ((tab: any) => void)[] = [];
  const removedListeners = new Set<(tabId: number, info: any) => void>();
  const messageListeners: ((message: any, sender: any, sendResponse: (response: any) => void) => void)[] = [];
  (globalThis as any).WebSocket = FakeWebSocket;
  (globalThis as any).chrome = {
    runtime: { id: 'test', onStartup: event(), onInstalled: event(), getURL: (p: string) => 'chrome-extension://test/' + p, ContextType: { TAB: 'TAB' },
      getContexts: async () => [{ tabId: 1 }, { tabId: 2 }],
      onMessage: { addListener: (listener: any) => messageListeners.push(listener) },
    },
    action: { onClicked: event() },
    alarms: { onAlarm: event(), create: async () => {}, clear: async () => {} },
    debugger: { onEvent: event(), onDetach: event() },
    storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
    tabGroups: { query: () => queryGroups() },
    webNavigation: { onCreatedNavigationTarget: event() },
    windows: { onRemoved: event(), update: async () => {} },
    tabs: { onUpdated: event(), onActivated: event(), onReplaced: event(), update: async () => {},
      onCreated: { addListener: (listener: any) => createdListeners.push(listener), removeListener() {} },
      onRemoved: { addListener: (listener: any) => removedListeners.add(listener), removeListener: (listener: any) => removedListeners.delete(listener) },
      query: async () => tabs.filter(tab => openTabs.includes(tab.id)),
      get: async (id: number) => openTabs.includes(id) ? { id, url: navigated.get(id) ?? tabs.find(tab => tab.id === id)!.url } : Promise.reject(new Error('No tab with id')),
      remove: async (id: number) => {
        await beforeRemove();
        openTabs = openTabs.filter(openTab => openTab !== id);
        for (const listener of removedListeners)
          listener(id, { windowId: 1, isWindowClosing: false });
      },
    },
  };
  const { PlaywrightExtension } = await import('../../packages/extension/src/background');
  messageListeners.length = 0;
  createdListeners.length = 0;
  extension = new PlaywrightExtension();
  for (const tab of tabs)
    createdListeners[0](tab);
  const send = (tab: typeof first, message: any) => new Promise<any>(resolve => messageListeners[0](message, { tab, url: tab.url }, resolve));
  request = (tab, protocolVersion = 2) => send(tab, { type: 'connectionRequested', mcpRelayUrl: relay, protocolVersion, recoveryAttempt: tab === recovery });
  allow = tab => send(tab, { type: 'connectToTab', clientName: 'test' });
});

for (const protocolVersion of [1, 2]) {
  test(`v${protocolVersion}: the recovery page gives way to a first page that is connecting`, async () => {
    const firstPage = requestAndAllow(first, protocolVersion);
    await settle();
    expect(sockets.length).toBe(1);
    const recoveryPage = requestAndAllow(recovery, protocolVersion);
    await settle();
    expect(openTabs).toEqual([1, 2]);
    sockets[0].accept();
    expect((await firstPage).success).toBe(true);
    expect((await recoveryPage).success).toBe(false);
    expect(openTabs).toEqual([1]);
    expect(sockets.length).toBe(1);
    expect(sockets[0].readyState).toBe(FakeWebSocket.OPEN);
  });

  test(`v${protocolVersion}: the recovery page connects if the first page fails to`, async () => {
    const firstPage = requestAndAllow(first, protocolVersion);
    await settle();
    const recoveryPage = requestAndAllow(recovery, protocolVersion);
    await settle();
    sockets[0].onerror!();
    expect((await firstPage).success).toBe(false);
    await settle();
    expect(sockets.length).toBe(2);
    sockets[1].accept();
    expect((await recoveryPage).success).toBe(true);
    expect(openTabs).toEqual([2]);
  });
}

test('the first page cannot connect while the recovery page is closing it', async () => {
  expect((await request(first)).success).toBe(true);
  let finishRemove!: () => void;
  beforeRemove = () => new Promise<void>(resolve => finishRemove = resolve);
  const takeOver = request(recovery);
  await settle();
  expect(openTabs).toEqual([1, 2]);
  expect((await allow(first)).success).toBe(false);
  expect(sockets.length).toBe(0);

  finishRemove();
  expect((await takeOver).success).toBe(true);
  const connected = allow(recovery);
  await settle();
  sockets[0].accept();
  expect((await connected).success).toBe(true);
  expect(openTabs).toEqual([2]);
});

test('the recovery page takes over from a first page that got stuck before it reached the relay', async () => {
  const cleanups: ((groups: []) => void)[] = [];
  queryGroups = () => new Promise(resolve => cleanups.push(resolve));
  const firstPage = requestAndAllow(first, 2);
  await settle();
  expect(cleanups.length).toBe(1);
  expect(sockets.length).toBe(0);
  const recoveryPage = requestAndAllow(recovery, 2);
  await settle();
  expect(openTabs).toEqual([2]);

  cleanups[0]([]);
  expect((await firstPage).success).toBe(false);
  await settle();
  expect(sockets.length).toBe(1);
  sockets[0].accept();
  expect((await recoveryPage).success).toBe(true);
  expect(openTabs).toEqual([2]);
});

test('a recovery page that is connected and loads again is not closed', async () => {
  const recoveryPage = requestAndAllow(recovery, 2);
  await settle();
  sockets[0].accept();
  expect((await recoveryPage).success).toBe(true);
  expect(openTabs).toEqual([2]);
  expect((await request(recovery)).success).toBe(true);
  expect(openTabs).toEqual([2]);
});

test('a recovery page that is not needed is not closed once it has navigated', async () => {
  const firstPage = requestAndAllow(first, 2);
  await settle();
  const recoveryPage = request(recovery);
  navigated.set(2, 'https://example.com/');
  sockets[0].accept();
  expect((await firstPage).success).toBe(true);
  expect((await recoveryPage).success).toBe(false);
  expect(openTabs).toEqual([1, 2]);
});

test('another page can connect after the first page failed to', async () => {
  const duplicate = { ...first, id: 3 };
  const firstPage = requestAndAllow(first, 2);
  await settle();
  sockets[0].onerror!();
  expect((await firstPage).success).toBe(false);
  const duplicatePage = requestAndAllow(duplicate, 2);
  await settle();
  sockets[1].accept();
  expect((await duplicatePage).success).toBe(true);
});

// Until both are done, the extension must not reload itself. After that, nothing may be left that keeps it from doing so.
for (const [what, meanwhile] of [
  ['the first page connects', () => sockets[0].accept()],
  ['the first page fails', () => sockets[0].onerror!()],
  ['the user closes the first page', () => (globalThis as any).chrome.tabs.remove(1).then(() => sockets[0].onerror!())],
] as [string, () => unknown][]) {
  test(`once the client is gone, neither page is in the way of a reload (${what})`, async () => {
    const pages = [requestAndAllow(first, 2)];
    await settle();
    pages.push(requestAndAllow(recovery, 2));
    await settle();
    expect(extension._inTheWay([])).toBe('A session is just starting');
    await meanwhile();
    await settle();
    sockets[1]?.accept();
    await Promise.all(pages);
    expect(extension._inTheWay([])).toBe('Another client is connected');
    sockets.at(-1)!.close();
    expect(extension._inTheWay([])).toBeUndefined();
  });
}

// The daemon's request can take so long that the relay opens the connect page, too. The relay lets in who comes first.
test('pages of a relay that the daemon has connected already leave its session alone', async () => {
  const { chrome } = globalThis as any;
  chrome.windows.getAll = async () => [{ id: 1 }];
  chrome.tabs.create = async ({ url }: { url: string }) => {
    tabs.push({ id: 3, windowId: 1, url });
    openTabs.push(3);
    return tabs.at(-1);
  };
  const opened = extension._openForDaemon(connect(), false);
  await settle();
  expect(sockets.length).toBe(1);
  sockets[0].accept();
  await opened;
  expect(openTabs).toEqual([1, 2, 3]);

  for (const page of [first, recovery]) {
    const connected = requestAndAllow(page, 2);
    await settle();
    // The relay lets every connection in, and ends it when it has one already.
    sockets[1].accept();
    await settle();
    sockets[1].close();
    await connected;
  }
  expect(sockets.length).toBe(2);
  expect(sockets[0].readyState).toBe(FakeWebSocket.OPEN);
  expect(openTabs).toEqual([1, 3]);
});
