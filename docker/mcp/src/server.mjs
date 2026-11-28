// MCP server for a self-hosted DiceCloud, over streamable HTTP at /mcp.
import http from 'node:http';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig, ConfigError } from './config.mjs';
import { DiceCloud } from './dicecloud.mjs';
import { INSTRUCTIONS, registerTools } from './tools.mjs';

const VERSION = '1.0.0';
const MAX_BODY = 1024 * 1024;

const log = (fields) => console.log(JSON.stringify({ time: new Date().toISOString(), ...fields }));

/** Constant-time comparison of the Authorization header with the configured token */
export function authorized(header, token) {
  if (!token) return true;
  const match = /^Bearer (.+)$/i.exec(header || '');
  if (!match) return false;
  const given = crypto.createHash('sha256').update(match[1]).digest();
  const expected = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(given, expected);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code, message) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

export function createHttpServer(config, dc) {
  return http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;

    if (path === '/healthz' && req.method === 'GET') {
      // Healthy when DiceCloud can be reached and the account can log in
      try {
        await dc.connection();
        sendJson(res, 200, { ok: true, readOnly: config.readOnly });
      } catch (e) {
        sendJson(res, 503, { ok: false, error: `${e.code || 'error'}: ${e.message}` });
      }
      return;
    }

    if (path !== '/mcp') {
      sendJson(res, 404, { error: 'not found; the MCP endpoint is /mcp' });
      return;
    }
    if (!authorized(req.headers.authorization, config.token)) {
      sendJson(res, 401, rpcError(-32001, 'Unauthorized: send Authorization: Bearer <MCP_TOKEN>'),
        { 'www-authenticate': 'Bearer' });
      return;
    }
    // Stateless: every request is a complete JSON-RPC exchange, so there is no stream to open or close
    if (req.method !== 'POST') {
      sendJson(res, 405, rpcError(-32000, 'Method not allowed: this server is stateless, use POST'), { allow: 'POST' });
      return;
    }

    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      sendJson(res, e.status || 400, rpcError(-32700, e.status ? e.message : 'Parse error: body is not JSON'));
      return;
    }

    const server = new McpServer({ name: 'dicecloud', version: VERSION }, { instructions: INSTRUCTIONS });
    registerTools(server, dc, { readOnly: config.readOnly, log });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      log({ level: 'error', message: e.message });
      if (!res.headersSent) sendJson(res, 500, rpcError(-32603, 'Internal error'));
    }
  });
}

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`dicecloud-mcp: cannot start:\n${e.message}`);
      process.exit(2);
    }
    throw e;
  }

  const dc = new DiceCloud({ wsUrl: config.wsUrl, username: config.username, password: config.password });
  const server = createHttpServer(config, dc);
  server.listen(config.port, config.host, () => {
    log({ message: 'listening', port: config.port, dicecloud: config.wsUrl, readOnly: config.readOnly, auth: !!config.token });
  });

  // Log in at start so a wrong password shows up in the log straight away; requests retry later
  dc.connection()
    .then(() => log({ message: 'logged in to DiceCloud', userId: dc.userId }))
    .catch((e) => log({ level: 'error', message: `DiceCloud: ${e.code}: ${e.message}` }));

  const stop = () => {
    log({ message: 'stopping' });
    server.close();
    dc.close();
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
