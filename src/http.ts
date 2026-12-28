import http from 'node:http';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';

export const DEFAULT_HTTP_BIND = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 8092;

export interface HttpOptions {
  enabled: boolean;
  bind: string;
  port: number;
}

export interface HttpHealthInfo {
  host: string;
  user: string;
  readOnly: boolean;
  configured: boolean;
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  return argv[index + 1];
}

export function parseHttpOptions(argv: readonly string[], env: NodeJS.ProcessEnv): HttpOptions {
  const transport = (env['KEENETIC_TRANSPORT'] ?? '').trim().toLowerCase();
  const enabled = argv.includes('--http') || transport === 'http';
  const bind = flagValue(argv, '--bind') ?? (env['HOST'] || DEFAULT_HTTP_BIND);
  const rawPort = flagValue(argv, '--port') ?? (env['PORT'] || String(DEFAULT_HTTP_PORT));

  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`HTTP port must be an integer between 1 and 65535, got "${rawPort}"`);
  }
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`HTTP port must be an integer between 1 and 65535, got "${rawPort}"`);
  }

  return { enabled, bind, port };
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/**
 * Stateless Streamable HTTP transport (`/mcp`) plus a lightweight `/health` probe.
 *
 * Callers construct a fresh McpServer per POST while sharing one KeeneticClient
 * session inside `buildServer`, so HTTP requests keep the router cookie warm
 * without tripping Keenetic's brute-force guard.
 */
export function createHttpServer(buildServer: () => McpServer, info: HttpHealthInfo): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/health') {
      writeJson(res, 200, {
        status: 'ok',
        service: 'keenetic-mcp',
        host: info.host,
        user: info.user,
        readOnly: info.readOnly,
        configured: info.configured
      });
      return;
    }

    if (url.pathname !== '/mcp') {
      writeJson(res, 404, { error: 'Not found. Use /mcp' });
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST /mcp.' },
        id: null
      });
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const rawBody = new Uint8Array(Buffer.concat(chunks));

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }

    const webReq = new Request(url.toString(), {
      method: req.method,
      headers,
      body: rawBody
    });

    const server = buildServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });

    const cleanup = (): void => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    };
    res.on('close', cleanup);

    try {
      await server.connect(transport);
      const webRes = await transport.handleRequest(webReq);

      const outHeaders: Record<string, string> = {};
      webRes.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(webRes.status, outHeaders);

      if (webRes.body) {
        const reader = webRes.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.writableEnded) res.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      if (!res.writableEnded) res.end();
    } catch {
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}
