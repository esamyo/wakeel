/**
 * Wakeel — in-process MCP test harness.
 *
 * The public tests must run on locked-down Windows hosts where Node cannot
 * create the named pipes behind `child_process.spawn({ stdio: 'pipe' })`.
 * Connecting the real server object to the SDK's in-memory transport exercises
 * exactly the same handlers and tools without a pipe.
 *
 * Import this module only AFTER the test has set WAKEEL_* environment
 * variables: it loads server.mjs lazily on first use.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

/**
 * @param {object} [options]
 * @param {string} [options.name] client name shown in the SDK
 * @returns {Promise<{client: Client, server: import('@modelcontextprotocol/sdk/server/index.js').Server, close: () => Promise<void>}>}
 */
export async function connectInProcess({ name = 'wakeel-test' } = {}) {
  const { createWakeelServer } = await import('../src/server.mjs');
  const server = createWakeelServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name, version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);

  return {
    client,
    server,
    close: async () => {
      try {
        await client.close();
      } catch {
        /* already closed */
      }
      try {
        await server.close();
      } catch {
        /* already closed */
      }
    },
  };
}
