import { generateApiKey, hashApiKey } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import {
  InMemoryThoughtSignatureStore,
  ProviderRegistry,
  createMockLlmServer,
} from '@tomato/providers';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { createApp } from '../app';
import type { ApiKeyRepository } from '../modules/auth/api-key.repository';
import { AuthService } from '../modules/auth/auth.service';
import type { ApiKeyRecord } from '../modules/auth/auth.types';
import { ChatService } from '../modules/chat/chat.service';

export const PEPPER = 'test-pepper-test-pepper-test-pepper';

export class InMemoryApiKeyRepository implements ApiKeyRepository {
  readonly records = new Map<string, ApiKeyRecord>();
  calls = 0;

  add(record: Partial<ApiKeyRecord> = {}): string {
    const { key, prefix } = generateApiKey();
    this.records.set(hashApiKey(key, PEPPER), {
      keyId: 'key-1',
      keyPrefix: prefix,
      keyStatus: 'active',
      teamId: 'team-1',
      teamName: 'checkout',
      teamStatus: 'active',
      rpm: 60,
      ...record,
    });
    return key;
  }

  async findByHash(hash: string) {
    this.calls++;
    return this.records.get(hash);
  }
}

/** A real gateway (Express + real HTTP) in front of the real mock LLM. */
export async function startTestGateway() {
  const mock = createMockLlmServer({ firstTokenMs: 5, tokenDelayMs: 1, tokens: 12 });
  const mockUrl = await mock.listen();

  const logs: Array<Record<string, unknown>> = [];
  const destination = new Writable({
    write(chunk, _enc, cb) {
      for (const line of String(chunk).split('\n')) if (line) logs.push(JSON.parse(line));
      cb();
    },
  });
  const logger = createLogger({ service: 'gateway-test', level: 'info', destination });

  const keys = new InMemoryApiKeyRepository();
  const registry = new ProviderRegistry({
    mockBaseUrl: mockUrl,
    signatureStore: new InMemoryThoughtSignatureStore(),
  });
  const app = createApp({
    logger,
    authService: new AuthService(keys, { pepper: PEPPER }),
    chatService: new ChatService(registry, 'mock-fast'),
    registry,
    readinessChecks: { fake: async () => {} },
  });
  const server: Server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    mock,
    keys,
    logs,
    /** Waits for the finalizer line of a request (it runs after the response). */
    async finalLog(requestId: string) {
      for (let i = 0; i < 50; i++) {
        const line = logs.find((l) => l.requestId === requestId && l.msg === 'request completed');
        if (line) return line;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no final log for ${requestId}`);
    },
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await registry.close();
      await mock.close();
    },
  };
}
