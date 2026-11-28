import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, websocketUrl, ConfigError } from '../../src/config.mjs';

const base = {
  DICECLOUD_URL: 'http://dicecloud:3000',
  DICECLOUD_USERNAME: 'hermes',
  DICECLOUD_PASSWORD: 'secret',
  MCP_TOKEN: '0123456789abcdef0123',
};

test('websocketUrl turns the app address into its DDP endpoint', () => {
  assert.equal(websocketUrl('http://dicecloud:3000'), 'ws://dicecloud:3000/websocket');
  assert.equal(websocketUrl('https://dice.example.com/'), 'wss://dice.example.com/websocket');
  assert.equal(websocketUrl('https://dice.example.com/sub/path'), 'wss://dice.example.com/sub/path/websocket');
  assert.equal(websocketUrl('ws://dicecloud:3000/websocket'), 'ws://dicecloud:3000/websocket');
  assert.throws(() => websocketUrl('ftp://x'), ConfigError);
  assert.throws(() => websocketUrl('not a url'), ConfigError);
});

test('a complete environment loads with defaults', () => {
  const config = loadConfig(base);
  assert.equal(config.wsUrl, 'ws://dicecloud:3000/websocket');
  assert.equal(config.port, 8080);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.readOnly, false);
  assert.equal(config.token, base.MCP_TOKEN);
});

test('every missing setting is reported at once', () => {
  assert.throws(() => loadConfig({}), (e) => e instanceof ConfigError
    && /DICECLOUD_URL/.test(e.message) && /DICECLOUD_USERNAME/.test(e.message)
    && /DICECLOUD_PASSWORD/.test(e.message) && /MCP_TOKEN/.test(e.message));
});

test('a token is required unless explicitly waived, and must not be short', () => {
  const { MCP_TOKEN, ...noToken } = base;
  assert.throws(() => loadConfig(noToken), /MCP_TOKEN/);
  assert.equal(loadConfig({ ...noToken, MCP_ALLOW_NO_TOKEN: 'true' }).token, undefined);
  assert.throws(() => loadConfig({ ...base, MCP_TOKEN: 'short' }), /at least 16/);
});

test('secrets can come from files, which win over the variable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dicecloud-mcp-config-'));
  try {
    fs.writeFileSync(path.join(dir, 'password'), 'from-file\n');
    fs.writeFileSync(path.join(dir, 'token'), 'token-from-file-0123456789\n');
    const config = loadConfig({
      ...base,
      DICECLOUD_PASSWORD_FILE: path.join(dir, 'password'),
      MCP_TOKEN_FILE: path.join(dir, 'token'),
    });
    assert.equal(config.password, 'from-file');
    assert.equal(config.token, 'token-from-file-0123456789');
    assert.throws(() => loadConfig({ ...base, DICECLOUD_PASSWORD_FILE: path.join(dir, 'missing') }), /cannot read/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read-only mode, port and bad ports', () => {
  assert.equal(loadConfig({ ...base, MCP_READ_ONLY: 'true' }).readOnly, true);
  assert.equal(loadConfig({ ...base, MCP_READ_ONLY: 'no' }).readOnly, false);
  assert.equal(loadConfig({ ...base, PORT: '9000' }).port, 9000);
  assert.throws(() => loadConfig({ ...base, PORT: 'eighty' }), /PORT/);
});
