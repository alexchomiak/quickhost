import {spawn} from 'node:child_process';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Problem, object} from '../../packages/shared/bundle.ts';

const MAX_FRAME = 2 * 1024 * 1024;
const MAX_CALLS = 32;
const storageProgram = fileURLToPath(new URL('./storage.ts', import.meta.url));
const timeout = (code = 'backend_timeout') => new Problem(504, code, 'The application backend timed out.');

class LineProcess {
  private child: ChildProcessWithoutNullStreams;
  private remainder: Buffer = Buffer.alloc(0);
  private frames: Record<string, unknown>[] = [];
  private wake?: () => void;
  private failure?: Error;

  constructor(program: string, args: string[]) {
    this.child = spawn(program, args, {cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe']});
    this.child.stderr.resume();
    this.child.once('error', error => this.fail(error));
    this.child.once('close', () => this.fail(new Error('Worker exited.')));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.stdout.on('data', (chunk: Buffer) => {
      try {
        this.remainder = Buffer.concat([this.remainder, chunk]);
        let newline: number;
        while ((newline = this.remainder.indexOf(10)) >= 0) {
          if (newline >= MAX_FRAME || this.frames.length >= 4) throw new Error('Runtime frame limit exceeded.');
          this.frames.push(object(JSON.parse(this.remainder.subarray(0, newline).toString())));
          this.remainder = this.remainder.subarray(newline + 1);
          this.wake?.();
        }
        if (this.remainder.length >= MAX_FRAME) throw new Error('Runtime frame limit exceeded.');
      } catch (error) {
        this.fail(error as Error);
        this.stop();
      }
    });
  }

  get alive() { return !this.failure && !this.child.killed; }

  private fail(error: Error) {
    this.failure ??= error;
    this.wake?.();
  }

  stop() {
    this.child.kill('SIGKILL');
    this.fail(new Error('Worker stopped.'));
  }

  async read(deadline: number) {
    while (!this.frames.length) {
      if (this.failure) throw this.failure;
      const ms = deadline - performance.now();
      if (ms <= 0) throw timeout();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.wake = undefined;
          reject(timeout());
        }, ms);
        this.wake = () => {
          clearTimeout(timer);
          this.wake = undefined;
          resolve();
        };
      });
    }
    if (performance.now() > deadline) throw timeout();
    return this.frames.shift()!;
  }

  write(value: unknown) {
    if (!this.alive) throw this.failure ?? new Error('Worker is unavailable.');
    const frame = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(frame) >= MAX_FRAME) throw new Error('Runtime frame limit exceeded.');
    this.child.stdin.write(frame);
  }

  async exchange(value: unknown, deadline: number) {
    this.write(value);
    return this.read(deadline);
  }
}

export async function exploreDatabase(database: string, request: Record<string, unknown>, writable: boolean) {
  const program = fileURLToPath(new URL('./database-explorer.ts', import.meta.url));
  const worker = new LineProcess(process.execPath, ['--max-old-space-size=32', '--disable-warning=ExperimentalWarning',
    program, database, writable ? 'write' : 'read']);
  try {
    const response = await worker.exchange(request, performance.now() + 2000);
    if (!response.ok) throw new Problem(Number(response.status), String(response.code), String(response.message));
    return response.result;
  } catch (error) {
    if (error instanceof Problem && error.status === 504) {
      throw new Problem(504, 'database_timeout', 'The database operation took too long.');
    }
    if (error instanceof Problem) throw error;
    throw new Problem(503, 'database_unavailable', 'QuickHost could not open the application database.');
  } finally {
    worker.stop();
  }
}

export class Runtime {
  private executable: string;
  private cacheSize: number;
  private ttl: number;
  private worker?: LineProcess;
  private busy = false;
  private waiting: (() => void)[] = [];
  private expired = new Set<string>();

  constructor(executable: string, cacheSize = 16, ttl = 300) {
    this.executable = resolve(executable);
    this.cacheSize = cacheSize;
    this.ttl = ttl;
  }

  invalidate(slug: string) {
    if (this.expired.size >= 256) {
      this.expired.clear();
      if (!this.busy) this.close();
    }
    this.expired.add(slug);
  }

  close() {
    this.worker?.stop();
    this.worker = undefined;
  }

  private async start() {
    if (this.worker?.alive) return this.worker;
    this.close();
    const worker = this.worker = new LineProcess(this.executable, [String(this.cacheSize), String(this.ttl * 1000)]);
    if (!(await worker.read(performance.now() + 1200)).ready) throw new Error('Runtime sandbox failed to start.');
    this.expired.clear();
    return worker;
  }

  private async acquire() {
    if (!this.busy) {
      this.busy = true;
      return;
    }
    const unavailable = () => new Problem(503, 'backend_busy', 'The backend runtime is busy. Retry shortly.');
    if (this.waiting.length >= 8) throw unavailable();
    await new Promise<void>((resolve, reject) => {
      const acquire = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter(waiter => waiter !== acquire);
        reject(unavailable());
      }, 400);
      this.waiting.push(acquire);
    });
  }

  private async invoke(command: Record<string, unknown>, database?: string) {
    await this.acquire();
    const messages: string[] = [];
    let storage: LineProcess | undefined;
    try {
      const worker = await this.start();
      const invalidated = [...this.expired];
      this.expired.clear();
      for (const slug of invalidated) {
        if (!(await worker.exchange({op: 'invalidate', key: slug}, performance.now() + 400)).ok) {
          throw new Error('Cache invalidation failed.');
        }
      }
      const deadline = performance.now() + 1500;
      worker.write(command);
      for (let calls = 0; ; calls++) {
        const response = await worker.read(deadline);
        if (!Object.hasOwn(response, 'call')) {
          if (storage) {
            const result = await storage.exchange({op: 'finish', commit: Object.hasOwn(response, 'result')},
              Math.min(deadline, performance.now() + 400));
            if (!result.ok) throw new Error('Storage transaction could not be committed.');
          }
          return {response, messages};
        }
        if (calls >= MAX_CALLS) throw new Problem(500, 'backend_limit', 'Backend capability limit exceeded.');
        const request = object(response.call);
        if (request.op === 'log') {
          messages.push(JSON.stringify(request.args ?? []).slice(0, 500));
          worker.write({ok: true, result: null});
        } else if (!['query', 'execute', 'transaction'].includes(String(request.op))) {
          worker.write({ok: false, error: 'Unsupported backend capability.'});
        } else if (!database) {
          worker.write({ok: false, error: 'SQLite storage is disabled.'});
        } else {
          if (!storage) {
            storage = new LineProcess(process.execPath, ['--max-old-space-size=32', '--disable-warning=ExperimentalWarning',
              storageProgram, database]);
            if (!(await storage.read(Math.min(deadline, performance.now() + 400))).ready) throw new Error('Storage worker failed.');
          }
          try {
            worker.write(await storage.exchange(request, Math.min(deadline, performance.now() + 180)));
          } catch (error) {
            if (error instanceof Problem && error.status === 504) throw timeout('storage_timeout');
            throw error;
          }
        }
      }
    } catch (error) {
      this.close();
      if (error instanceof Problem) throw error;
      throw new Problem(503, 'backend_unavailable', 'The sandboxed runtime could not complete the request.');
    } finally {
      storage?.stop();
      const next = this.waiting.shift();
      if (next) next();
      else this.busy = false;
    }
  }

  async validate(source: string) {
    const {response} = await this.invoke({op: 'validate', key: '', source});
    if (!response.ok) throw new Problem(422, 'invalid_backend',
      typeof response.detail === 'string' && response.detail ? response.detail : 'api.js could not be loaded.');
  }

  async run(slug: string, revision: string, source: string, route: string, request: unknown, database?: string) {
    return this.invoke({op: 'run', key: `${slug}:${revision}`, source, route, request, storage: Boolean(database)}, database);
  }
}
