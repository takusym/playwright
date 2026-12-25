/**
 * Modified by rechrome contributors (2026); see MODIFICATIONS.md.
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

import { RelayConnection, debugLog } from './relayConnection';

interface PendingEntry {
  connect(): Promise<RelayConnection>;
  close(reason: string): void;
}

class EagerPending implements PendingEntry {
  private _connection: RelayConnection;
  onclose?: () => void;

  constructor(connection: RelayConnection) {
    this._connection = connection;
    this._connection.onclose = () => this.onclose?.();
  }

  async connect(): Promise<RelayConnection> {
    return this._connection;
  }

  close(reason: string): void {
    this._connection.close(reason);
  }
}

class DeferredPending implements PendingEntry {
  constructor(private _open: () => Promise<RelayConnection>) {}

  async connect(): Promise<RelayConnection> {
    return this._open();
  }

  close(_reason: string): void {
  }
}

export class PendingConnections {
  private _map = new Map<number, PendingEntry>();
  // The page that may connect to each relay. A relay accepts one connection in its lifetime, but
  // after a slow cold start both the first page and the relay's recovery page can be live. Without
  // an owner, one of them could close the other while the relay is already bound to it.
  private _owners = new Map<string, { tabId: number, connected?: Promise<boolean> }>();

  constructor() {
    chrome.tabs.onRemoved.addListener(this._onTabRemoved.bind(this));
  }

  // v1 opens the relay WS eagerly — the daemon expects a prompt connection.
  // v2 records only the descriptor; the WS opens lazily in `take` once the
  // user clicks Allow.
  async create(selectorTabId: number, mcpRelayUrl: string, protocolVersion: number): Promise<void> {
    const open = () => this._open(selectorTabId, mcpRelayUrl, protocolVersion);
    if (protocolVersion !== 1) {
      this._map.set(selectorTabId, new DeferredPending(open));
      return;
    }
    const entry = new EagerPending(await open());
    entry.onclose = () => {
      if (this._map.get(selectorTabId) !== entry)
        return;
      this._map.delete(selectorTabId);
      chrome.tabs.sendMessage(selectorTabId, { type: 'pendingConnectionClosed' }).catch(() => {});
    };
    this._map.set(selectorTabId, entry);
  }

  async take(selectorTabId: number): Promise<RelayConnection | undefined> {
    const entry = this._map.get(selectorTabId);
    if (!entry)
      return undefined;
    this._map.delete(selectorTabId);
    return entry.connect();
  }

  // Makes the relay's recovery page the owner, so that the other pages can be closed safely.
  // Returns false if another page has already connected.
  async takeOver(selectorTabId: number, mcpRelayUrl: string): Promise<boolean> {
    const owner = this._owners.get(mcpRelayUrl);
    if (owner && owner.tabId !== selectorTabId && await owner.connected)
      return false;
    this._owners.set(mcpRelayUrl, { tabId: selectorTabId });
    return true;
  }

  private async _open(selectorTabId: number, mcpRelayUrl: string, protocolVersion: number): Promise<RelayConnection> {
    const owner = this._owners.get(mcpRelayUrl);
    if (owner && owner.tabId !== selectorTabId)
      throw new Error('Another page is connecting this client');
    const connection = openRelayConnection(mcpRelayUrl, protocolVersion);
    const connected = connection.then(() => true, () => {
      this._owners.delete(mcpRelayUrl);
      return false;
    });
    this._owners.set(mcpRelayUrl, { tabId: selectorTabId, connected });
    return connection;
  }

  private _onTabRemoved(tabId: number): void {
    const entry = this._map.get(tabId);
    if (!entry)
      return;
    this._map.delete(tabId);
    entry.close('Browser tab closed');
  }
}

async function openRelayConnection(mcpRelayUrl: string, protocolVersion: number): Promise<RelayConnection> {
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    socket = new WebSocket(mcpRelayUrl);
    await new Promise<void>((resolve, reject) => {
      socket!.onopen = () => resolve();
      socket!.onerror = () => reject(new Error('WebSocket error'));
      timer = setTimeout(() => reject(new Error('Connection timeout')), 5000);
    });
    return new RelayConnection(socket, protocolVersion);
  } catch (error: any) {
    socket?.close();
    const message = `Failed to connect to MCP relay: ${error.message}`;
    debugLog(message);
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}
