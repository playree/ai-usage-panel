import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonRpcClient, RpcRequestError, type RpcNotification } from '../../src/providers/codex/rpc';

/** A client connected to in-memory streams: `server` writes what app-server would print, `sent` holds what it got. */
function connect(options: { maxLineLength?: number } = {}) {
  const server = new PassThrough();
  const sent: unknown[] = [];
  const input = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of chunk.toString('utf8').split('\n')) if (line !== '') sent.push(JSON.parse(line));
      callback();
    },
  });
  const notifications: RpcNotification[] = [];
  const closes: Array<[string, string]> = [];
  const client = new JsonRpcClient(server, input, {
    ...options,
    onNotification: (notification) => notifications.push(notification),
    onClose: (reason, detail) => closes.push([reason, detail]),
  });
  const reply = (message: unknown) => server.write(`${JSON.stringify(message)}\n`);
  return { client, server, input, sent, notifications, closes, reply };
}

async function rejection(promise: Promise<unknown>): Promise<RpcRequestError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RpcRequestError);
  return error as RpcRequestError;
}

/** Lets the stream events run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('JsonRpcClient', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends one JSON message per line without "jsonrpc" and matches the responses by ID', async () => {
    const { client, sent, reply } = connect();
    const first = client.request('initialize', { clientInfo: { name: 'a' } }, 1000);
    const second = client.request('account/read', {}, 1000);
    client.notify('initialized');
    expect(sent).toEqual([
      { method: 'initialize', id: 1, params: { clientInfo: { name: 'a' } } },
      { method: 'account/read', id: 2, params: {} },
      { method: 'initialized' },
    ]);
    reply({ id: 2, result: { account: null } });
    reply({ id: 1, result: { platformOs: 'linux' } });
    await expect(second).resolves.toEqual({ account: null });
    await expect(first).resolves.toEqual({ platformOs: 'linux' });
  });

  it('reads responses split across chunks and CRLF line ends', async () => {
    const { client, server } = connect();
    const request = client.request('account/read', {}, 1000);
    server.write('{"id":1,"res');
    server.write('ult":{"ok":true}}\r\n');
    await expect(request).resolves.toEqual({ ok: true });
  });

  it('rejects with the code of a JSON-RPC error but not its message', async () => {
    const { client, reply } = connect();
    const request = client.request('account/rateLimits/read', {}, 1000);
    reply({ id: 1, error: { code: -32600, message: 'codex account authentication required <email>' } });
    const error = await rejection(request);
    expect(error).toMatchObject({ reason: 'rpcError', method: 'account/rateLimits/read', code: -32600 });
    expect(error.message).not.toContain('<email>');
    expect(client.closed).toBe(false);
  });

  it('times out a request and drops its late response', async () => {
    const { client, reply } = connect();
    const request = client.request('account/read', {}, 1000);
    vi.advanceTimersByTime(1000);
    expect(await rejection(request)).toMatchObject({ reason: 'timeout', method: 'account/read' });
    reply({ id: 1, result: {} });
    await flush();
    expect(client.closed).toBe(false);
    const next = client.request('account/read', {}, 1000);
    reply({ id: 2, result: { next: true } });
    await expect(next).resolves.toEqual({ next: true });
  });

  it('delivers notifications', async () => {
    const { reply, notifications } = connect();
    reply({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex' } } });
    reply({ method: 'account/updated', params: null, id: null });
    await flush();
    expect(notifications).toEqual([
      { method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex' } } },
      { method: 'account/updated', params: null },
    ]);
  });

  it('answers a request from the server with an error', async () => {
    const { reply, sent } = connect();
    reply({ method: 'item/commandExecution/requestApproval', id: 'srv-1', params: {} });
    await flush();
    expect(sent).toEqual([{ id: 'srv-1', error: { code: -32601, message: 'Not supported by this client' } }]);
  });

  it.each([
    ['invalid JSON', '{"id":1,'],
    ['a JSON value that is not an object', '[1,2]'],
  ])('closes on %s and rejects every pending request', async (_name, line) => {
    const { client, server, closes } = connect();
    const requests = [client.request('a', {}, 1000), client.request('b', {}, 1000)];
    server.write(`${line}\n`);
    for (const request of requests) expect(await rejection(request)).toMatchObject({ reason: 'protocol' });
    expect(client.closed).toBe(true);
    expect(closes).toHaveLength(1);
    expect(await rejection(client.request('c', {}, 1000))).toMatchObject({ reason: 'closed' });
  });

  it('closes on a line longer than the limit, even before its end', async () => {
    const { client, server } = connect({ maxLineLength: 10 });
    const request = client.request('a', {}, 1000);
    server.write('{"id":1,"result":');
    expect(await rejection(request)).toMatchObject({ reason: 'protocol', detail: 'line too long' });
  });

  it('closes when the output of the server ends', async () => {
    const { client, server } = connect();
    const request = client.request('a', {}, 1000);
    server.end();
    expect(await rejection(request)).toMatchObject({ reason: 'closed', detail: 'output ended' });
  });

  it('closes when writing to the server fails', async () => {
    const { client, input } = connect();
    const request = client.request('a', {}, 1000);
    input.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(await rejection(request)).toMatchObject({ reason: 'closed', detail: 'input failed' });
  });

  it('closes once and clears the timers', async () => {
    const { client, closes } = connect();
    const request = client.request('a', {}, 1000);
    client.close('closed', 'stopped');
    client.close('closed', 'again');
    expect(await rejection(request)).toMatchObject({ reason: 'closed', detail: 'stopped' });
    expect(closes).toEqual([['closed', 'stopped']]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
