// Settings come from the environment only. Each secret can instead be read from a file named by
// <NAME>_FILE (Docker secrets), which wins when both are set.
import fs from 'node:fs';

/** Thrown for settings the server cannot start with. The message lists every problem. */
export class ConfigError extends Error {}

function readSetting(env, name) {
  const file = env[`${name}_FILE`];
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch (e) {
      throw new ConfigError(`${name}_FILE: cannot read ${file} (${e.code || e.message})`);
    }
  }
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

const isTrue = (value) => ['1', 'true', 'yes'].includes(String(value ?? '').toLowerCase());

/**
 * The websocket address of a DiceCloud app from its base URL. http(s) becomes ws(s), and
 * Meteor's DDP endpoint is /websocket.
 */
export function websocketUrl(base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new ConfigError(`DICECLOUD_URL is not a URL: ${base}`);
  }
  const protocols = { 'http:': 'ws:', 'https:': 'wss:', 'ws:': 'ws:', 'wss:': 'wss:' };
  if (!protocols[url.protocol]) throw new ConfigError(`DICECLOUD_URL must be http(s) or ws(s): ${base}`);
  url.protocol = protocols[url.protocol];
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/websocket') ? path : `${path}/websocket`;
  return url.toString();
}

export function loadConfig(env = process.env) {
  const problems = [];
  const read = (name) => {
    try {
      return readSetting(env, name);
    } catch (e) {
      problems.push(e.message);
      return undefined;
    }
  };

  const base = read('DICECLOUD_URL');
  const username = read('DICECLOUD_USERNAME');
  const password = read('DICECLOUD_PASSWORD');
  const token = read('MCP_TOKEN');
  const allowNoToken = isTrue(env.MCP_ALLOW_NO_TOKEN);

  let wsUrl;
  if (!base) problems.push('DICECLOUD_URL is required, for example http://dicecloud:3000');
  else {
    try {
      wsUrl = websocketUrl(base);
    } catch (e) {
      problems.push(e.message);
    }
  }
  if (!username) problems.push('DICECLOUD_USERNAME is required');
  if (!password) problems.push('DICECLOUD_PASSWORD (or DICECLOUD_PASSWORD_FILE) is required');
  if (!token && !allowNoToken) {
    problems.push('MCP_TOKEN (or MCP_TOKEN_FILE) is required; set MCP_ALLOW_NO_TOKEN=true to run without one');
  }
  if (token && token.length < 16) problems.push('MCP_TOKEN must be at least 16 characters');

  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PORT is not a port number: ${env.PORT}`);

  if (problems.length) throw new ConfigError(problems.join('\n'));

  return {
    wsUrl,
    username,
    password,
    token,
    readOnly: isTrue(env.MCP_READ_ONLY),
    host: env.HOST || '0.0.0.0',
    port,
  };
}
