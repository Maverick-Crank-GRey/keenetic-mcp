import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpServer, parseHttpOptions } from '../src/http.js';
import { createServer } from '../src/index.js';
import type { KeeneticClient } from '../src/router/client.js';
import { testContext } from './helpers/tools.js';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'http-test', version: '0.0.0' }
  }
};

const TOOLS_LIST = {
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/list',
  params: {}
};

function makeClient(): KeeneticClient {
  return {
    rci: { get: vi.fn(async () => ({})), post: vi.fn(), getText: vi.fn() },
    capabilities: vi.fn(async () => ({
      model: 'Keenetic Model (KN-0000)',
      hwId: 'KN-0000',
      firmware: '5.2.2',
      components: new Set<string>(),
      features: new Set<string>()
    }))
  } as unknown as KeeneticClient;
}

const servers: http.Server[] = [];

async function startServer(readOnly = false): Promise<string> {
  const ctx = testContext(makeClient(), { readOnly });
  const server = createHttpServer(() => createServer(ctx), {
    host: 'example.keenetic.link',
    user: 'admin',
    readOnly,
    configured: true
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe('parseHttpOptions', () => {
  it('defaults to disabled stdio mode on 127.0.0.1:8092', () => {
    expect(parseHttpOptions([], {})).toEqual({
      enabled: false,
      bind: '127.0.0.1',
      port: 8092
    });
  });

  it('enables HTTP mode via --http or KEENETIC_TRANSPORT=http', () => {
    expect(parseHttpOptions(['--http'], {}).enabled).toBe(true);
    expect(parseHttpOptions([], { KEENETIC_TRANSPORT: 'http' }).enabled).toBe(true);
    expect(parseHttpOptions([], { KEENETIC_TRANSPORT: ' HTTP ' }).enabled).toBe(true);
  });

  it('reads bind and port from flags with environment fallbacks', () => {
    expect(parseHttpOptions([], { HOST: '192.0.2.1', PORT: '9000' })).toEqual({
      enabled: false,
      bind: '192.0.2.1',
      port: 9000
    });
    expect(
      parseHttpOptions(['--http', '--bind', '127.0.0.1', '--port', '9001'], {
        HOST: '192.0.2.1',
        PORT: '9000'
      })
    ).toEqual({
      enabled: true,
      bind: '127.0.0.1',
      port: 9001
    });
  });

  it('rejects invalid port values', () => {
    expect(() => parseHttpOptions(['--port', '0'], {})).toThrow(/port/i);
    expect(() => parseHttpOptions(['--port', '70000'], {})).toThrow(/port/i);
    expect(() => parseHttpOptions(['--port', 'abc'], {})).toThrow(/port/i);
  });
});

describe('createHttpServer', () => {
  it('serves metadata without secrets on GET /health', async () => {
    const baseUrl = await startServer(true);
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: 'ok',
      service: 'keenetic-mcp',
      host: 'example.keenetic.link',
      user: 'admin',
      readOnly: true,
      configured: true
    });
    expect(body).not.toHaveProperty('password');
  });

  it('returns 404 for unknown paths and 405 for non-POST /mcp', async () => {
    const baseUrl = await startServer();
    expect((await fetch(`${baseUrl}/unknown`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/mcp`)).status).toBe(405);
  });

  it('answers MCP initialize over POST /mcp', async () => {
    const baseUrl = await startServer();
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify(INITIALIZE)
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"serverInfo"');
    expect(text).toContain('"keenetic"');
  });

  it('lists only read tools in read-only mode', async () => {
    const baseUrl = await startServer(true);
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify(TOOLS_LIST)
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"get_system_info"');
    expect(text).not.toContain('"save_config"');
  });
});
