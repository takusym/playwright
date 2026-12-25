import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeAttempt } from '../../packages/playwright-core/src/tools/mcp/bridgeAttempt';

test('phase logs retain separate attempts and never accept arbitrary error text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-log-test-'));
  try {
    const a = new BridgeAttempt(dir), b = new BridgeAttempt(dir);
    a.record('launch'); a.record('timeout'); b.record('launch'); b.record('initialized');
    a.record('ws://secret:token@localhost/private' as any);
    const files = readdirSync(dir);
    expect(files.length).toBe(2);
    for (const file of files) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
      const raw = readFileSync(join(dir, file), 'utf8');
      expect(raw).not.toContain('secret');
      const entries = raw.trim().split('\n').map(line => JSON.parse(line));
      expect(entries.length).toBe(2);
      for (const entry of entries) expect(Object.keys(entry).sort()).toEqual(['attempt', 'elapsedMs', 'phase', 'pid', 'time']);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a new attempt prunes old logs beyond the newest ones, except those of live processes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-log-test-'));
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const createLog = (started: number, pid?: number) => {
    const file = join(dir, `${started}-${crypto.randomUUID()}.bridge.jsonl`);
    writeFileSync(file, pid ? JSON.stringify({ pid, phase: 'launch' }) + '\n' : '');
    return file;
  };
  try {
    const deadPid = spawnSync('true').pid;
    const live = createLog(now - 30 * day, process.pid);
    const dead = [createLog(now - 20 * day, deadPid), createLog(now - 8 * day), createLog(now - 9 * day, deadPid)];
    const recent = Array.from({ length: 60 }, (_, i) => createLog(now - 6 * day + i, deadPid));
    const unrelated = join(dir, 'notes.bridge.jsonl');
    writeFileSync(unrelated, '');
    new BridgeAttempt(dir);
    for (let i = 0; i < 100 && dead.some(existsSync); i++)
      await sleep(20);
    expect(dead.filter(existsSync)).toEqual([]);
    expect([live, unrelated, ...recent].every(existsSync)).toBe(true);
    expect(readdirSync(dir).length).toBe(63);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('old logs are kept while there are only a few of them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-log-test-'));
  try {
    for (let i = 0; i < 49; i++)
      writeFileSync(join(dir, `${1000 + i}-${crypto.randomUUID()}.bridge.jsonl`), '');
    new BridgeAttempt(dir);
    await sleep(200);
    expect(readdirSync(dir).length).toBe(50);
    new BridgeAttempt(dir);
    for (let i = 0; i < 100 && readdirSync(dir).length > 50; i++)
      await sleep(20);
    expect(readdirSync(dir).length).toBe(50);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
