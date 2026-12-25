import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { getConfig } from '../src/config.mjs';

test('getConfig returns canonical defaults when env is empty', () => {
  const cfg = getConfig({});
  const home = os.homedir();

  assert.equal(cfg.handoffRoot, path.join(home, 'Agy-Handoff'));
  assert.equal(cfg.stateDir, path.join(home, '.gemini', 'agy-bridge'));
  assert.equal(cfg.defaultWorkspaceRoot, path.join(home, 'workspace'));
  assert.equal(cfg.hubWorkspace, path.join(home, 'workspace', '_hub'));
  assert.equal(cfg.debounceMs, 3000);
  assert.equal(cfg.pollIntervalMs, 5000);
});

test('getConfig accepts valid numeric debounceMs (>= 0) and pollIntervalMs (> 0)', () => {
  const zeroDebounce = getConfig({
    AGY_BRIDGE_DEBOUNCE_MS: '0',
    AGY_BRIDGE_POLL_MS: '250',
  });
  assert.equal(zeroDebounce.debounceMs, 0);
  assert.equal(zeroDebounce.pollIntervalMs, 250);

  const custom = getConfig({
    AGY_BRIDGE_DEBOUNCE_MS: '1200',
    AGY_BRIDGE_POLL_MS: '15000',
  });
  assert.equal(custom.debounceMs, 1200);
  assert.equal(custom.pollIntervalMs, 15000);
});

test('getConfig falls back to defaults for invalid, non-finite, or out-of-range timing env vars', () => {
  const invalidCases = [
    { AGY_BRIDGE_DEBOUNCE_MS: 'abc', AGY_BRIDGE_POLL_MS: 'xyz' },
    { AGY_BRIDGE_DEBOUNCE_MS: 'NaN', AGY_BRIDGE_POLL_MS: 'Infinity' },
    { AGY_BRIDGE_DEBOUNCE_MS: '-1', AGY_BRIDGE_POLL_MS: '0' },
    { AGY_BRIDGE_DEBOUNCE_MS: '-100', AGY_BRIDGE_POLL_MS: '-50' },
    { AGY_BRIDGE_DEBOUNCE_MS: '   ', AGY_BRIDGE_POLL_MS: '' },
  ];

  for (const env of invalidCases) {
    const cfg = getConfig(env);
    assert.equal(cfg.debounceMs, 3000, `Expected debounceMs fallback for ${JSON.stringify(env)}`);
    assert.equal(cfg.pollIntervalMs, 5000, `Expected pollIntervalMs fallback for ${JSON.stringify(env)}`);
  }
});
