import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import crossSpawn from 'cross-spawn';

import type { AnyRecord } from '@/shared/types.js';

/**
 * Minimal Agent Client Protocol (ACP) client for `agy acp`.
 *
 * ACP is JSON-RPC 2.0 over stdio, one message per line. Messages with an `id`
 * and no `method` answer our requests; messages with a `method` are either
 * notifications (`session/update`) or requests the agent makes of us
 * (`session/request_permission`), which carry an `id` we must answer.
 */

/** Where the agy binary lives: AGY_CLI_PATH, else the installer's ~/.local/bin, else PATH. */
export function resolveAgyCommand(): string {
  const fromEnv = process.env.AGY_CLI_PATH?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const installerPath = path.join(os.homedir(), '.local', 'bin', 'agy');
  return existsSync(installerPath) ? installerPath : 'agy';
}

export const AGY_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
};

type PendingRequest = {
  resolve: (value: AnyRecord) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export type AgyAcpClientOptions = {
  args?: string[];
  cwd?: string;
  onNotification?: (method: string, params: AnyRecord) => void;
  onRequest?: (id: string | number, method: string, params: AnyRecord) => void;
  onExit?: (code: number | null, stderrTail: string) => void;
};

export class AgyAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private exited = false;
  private stderrTail = '';

  constructor(private readonly options: AgyAcpClientOptions = {}) {
    this.child = crossSpawn(resolveAgyCommand(), ['acp', ...(options.args ?? [])], {
      cwd: options.cwd || os.homedir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    }) as unknown as ChildProcessWithoutNullStreams;

    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.handleLine(line));
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000);
    });
    this.child.on('error', (error) => this.handleExit(null, error.message));
    this.child.on('close', (code) => this.handleExit(code, this.stderrTail));
  }

  get alive(): boolean {
    return !this.exited;
  }

  /** Spawns `agy acp` and runs the ACP handshake. */
  static async start(options: AgyAcpClientOptions = {}): Promise<AgyAcpClient> {
    const client = new AgyAcpClient(options);
    try {
      await client.request('initialize', { protocolVersion: 1, clientCapabilities: AGY_CLIENT_CAPABILITIES }, 60_000);
    } catch (error) {
      client.close();
      throw error;
    }
    return client;
  }

  request(method: string, params: AnyRecord, timeoutMs = 0): Promise<AnyRecord> {
    if (this.exited) {
      return Promise.reject(new Error(`agy acp is not running (${method})`));
    }
    const id = this.nextId++;
    return new Promise<AnyRecord>((resolve, reject) => {
      const entry: PendingRequest = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`agy acp did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: AnyRecord): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: string | number, result: AnyRecord): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: string | number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code: -32601, message } });
  }

  close(): void {
    if (!this.exited) {
      this.child.kill('SIGTERM');
    }
  }

  private write(message: AnyRecord): void {
    if (this.exited) {
      return;
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: AnyRecord;
    try {
      message = JSON.parse(line) as AnyRecord;
    } catch {
      return;
    }

    const method = typeof message.method === 'string' ? message.method : null;
    if (!method) {
      const entry = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (!entry) {
        return;
      }
      this.pending.delete(message.id as number);
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error) {
        const errorRecord = message.error as AnyRecord;
        entry.reject(new Error(String(errorRecord.message ?? 'agy acp request failed')));
      } else {
        entry.resolve((message.result ?? {}) as AnyRecord);
      }
      return;
    }

    const params = (message.params ?? {}) as AnyRecord;
    if (message.id !== undefined && message.id !== null) {
      if (this.options.onRequest) {
        this.options.onRequest(message.id as string | number, method, params);
      } else {
        this.respondError(message.id as string | number, `Unsupported request: ${method}`);
      }
      return;
    }
    this.options.onNotification?.(method, params);
  }

  private handleExit(code: number | null, detail: string): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    const reason = detail.trim() || `agy acp exited with code ${code}`;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    this.options.onExit?.(code, detail);
  }
}

/** Runs `fn` against a short-lived `agy acp` process, which is closed afterwards. */
export async function withAgyClient<T>(
  fn: (client: AgyAcpClient, updates: AnyRecord[]) => Promise<T>,
): Promise<T> {
  const updates: AnyRecord[] = [];
  const client = await AgyAcpClient.start({
    onNotification: (method, params) => {
      if (method === 'session/update') {
        updates.push(params);
      }
    },
  });
  try {
    return await fn(client, updates);
  } finally {
    client.close();
  }
}
