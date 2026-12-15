import type { Readable, Writable } from 'node:stream';
import { isRecord } from '../../validation';

/*
 * A client of the JSON-RPC that `codex app-server` speaks on stdio: one JSON message per line, without the
 * `"jsonrpc": "2.0"` member. It does not depend on the VS Code API, so it is tested with in-memory streams.
 *
 * The messages hold account identifiers (e-mail address, account ID), so this module never puts a message, a result or
 * an error message into the errors it returns: only the method, the reason and the JSON-RPC error code.
 */

/**
 * - `timeout`: no response in time. The client stays open; the caller decides whether to stop the process.
 * - `closed`: the client was closed (the process exited, a stream ended or failed, or the caller closed it).
 * - `protocol`: the server wrote a line that is not a JSON object, or a line that is too long. The client is closed.
 * - `rpcError`: the server answered with a JSON-RPC error.
 */
export type RpcFailureReason = 'timeout' | 'closed' | 'protocol' | 'rpcError';

export class RpcRequestError extends Error {
  constructor(
    readonly reason: RpcFailureReason,
    readonly method: string,
    /** The JSON-RPC error code, for `rpcError`. */
    readonly code: number | null = null,
    /** Why the client was closed, for `closed` and `protocol` (such as `exited (code 1)`). Holds no message text. */
    readonly detail: string | null = null,
  ) {
    super(`${method}: ${reason}${code === null ? '' : ` ${code}`}${detail === null ? '' : ` (${detail})`}`);
    this.name = 'RpcRequestError';
  }
}

export type RpcNotification = { method: string; params: unknown };

export type JsonRpcClientOptions = {
  onNotification?: (notification: RpcNotification) => void;
  /** Called once, when the client is closed for any reason. */
  onClose?: (reason: RpcFailureReason, detail: string) => void;
  /** The longest line accepted, in UTF-16 code units. */
  maxLineLength?: number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
};

/** A line longer than this is not a response this extension expects. */
const DEFAULT_MAX_LINE_LENGTH = 1024 * 1024;

/** JSON-RPC `Method not found`, sent back for requests from the server, which this client does not handle. */
const METHOD_NOT_FOUND = -32601;

type Pending = {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: RpcRequestError) => void;
  timer: unknown;
};

/** The code of a JSON-RPC error object, if it is an integer. */
function rpcErrorCode(value: unknown): number | null {
  return isRecord(value) && typeof value.code === 'number' && Number.isInteger(value.code) ? value.code : null;
}

export class JsonRpcClient {
  private readonly pending = new Map<number, Pending>();
  private readonly maxLineLength: number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private nextId = 1;
  private buffer = '';
  private closedWith: { reason: RpcFailureReason; detail: string } | null = null;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly options: JsonRpcClientOptions = {},
  ) {
    this.maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
    this.setTimer = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => this.receive(chunk));
    input.on('end', () => this.close('closed', 'output ended'));
    input.on('error', () => this.close('closed', 'output failed'));
    output.on('error', () => this.close('closed', 'input failed'));
  }

  get closed(): boolean {
    return this.closedWith !== null;
  }

  /** An optional result handler runs before the client reads the next message, including any notification. */
  request<T>(method: string, params: unknown, timeoutMs: number, handleResult: (result: unknown) => T): Promise<T>;
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  request(method: string, params: unknown, timeoutMs: number, handleResult?: (result: unknown) => unknown): Promise<unknown> {
    if (this.closedWith !== null) {
      return Promise.reject(new RpcRequestError('closed', method, null, this.closedWith.detail));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = this.setTimer(() => {
        if (this.pending.delete(id)) reject(new RpcRequestError('timeout', method));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (result) => {
          try {
            resolve(handleResult === undefined ? result : handleResult(result));
          } catch (error) {
            reject(error);
          }
        },
        reject,
        timer,
      });
      this.write({ method, id, params });
    });
  }

  /** Sends a notification (a message without an ID, which gets no response). */
  notify(method: string, params?: unknown): void {
    if (this.closedWith === null) this.write(params === undefined ? { method } : { method, params });
  }

  /** Rejects every pending request. Later requests are rejected at once. Does nothing if already closed. */
  close(reason: RpcFailureReason = 'closed', detail = 'closed by the client'): void {
    if (this.closedWith !== null) return;
    this.closedWith = { reason, detail };
    this.buffer = '';
    for (const [id, entry] of this.pending) {
      this.clearTimer(entry.timer);
      this.pending.delete(id);
      entry.reject(new RpcRequestError(reason, entry.method, null, detail));
    }
    this.options.onClose?.(reason, detail);
  }

  private write(message: unknown): void {
    try {
      // An error after the process exited (EPIPE) also comes as an 'error' event of the stream.
      this.output.write(`${JSON.stringify(message)}\n`);
    } catch {
      this.close('closed', 'input failed');
    }
  }

  private receive(chunk: string): void {
    if (this.closedWith !== null) return;
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > this.maxLineLength) {
        this.close('protocol', 'line too long');
        return;
      }
      this.handleLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      if (this.closedWith !== null) return;
    }
    if (this.buffer.length > this.maxLineLength) this.close('protocol', 'line too long');
  }

  private handleLine(line: string): void {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.close('protocol', 'invalid JSON');
      return;
    }
    if (!isRecord(message)) {
      this.close('protocol', 'not a JSON object');
      return;
    }
    const { id, method } = message;
    if (typeof method === 'string') {
      if (id === undefined || id === null) {
        this.options.onNotification?.({ method, params: message.params });
      } else if (typeof id === 'number' || typeof id === 'string') {
        // A request from the server (such as an approval). This client starts nothing that needs one.
        this.write({ id, error: { code: METHOD_NOT_FOUND, message: 'Not supported by this client' } });
      }
      return;
    }
    if (typeof id !== 'number') return;
    const entry = this.pending.get(id);
    // A response that came after its timeout is dropped.
    if (entry === undefined) return;
    this.pending.delete(id);
    this.clearTimer(entry.timer);
    if ('error' in message && message.error !== undefined && message.error !== null) {
      entry.reject(new RpcRequestError('rpcError', entry.method, rpcErrorCode(message.error)));
    } else {
      entry.resolve(message.result);
    }
  }
}
