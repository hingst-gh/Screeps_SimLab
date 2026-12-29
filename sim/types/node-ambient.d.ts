// sim/types/node-ambient.d.ts — Minimal ambient types for Node v25 built-in modules
// used by Screeps Sim Lab so `tsc -p tsconfig.sim.json` runs with zero extra deps.

interface ImportMeta {
  url: string;
}

declare var process: {
  argv: string[];
  version: string;
  platform: string;
  arch: string;
  execPath: string;
  exitCode?: number;
  cwd(): string;
  env: Record<string, string | undefined>;
  exit(code?: number): never;
  stdin: {
    setEncoding?(enc: string): void;
    on(event: string, listener: (...args: any[]) => void): any;
  };
  stdout: { write(chunk: string): boolean; isTTY?: boolean };
  stderr: { write(chunk: string): boolean };
  features?: { typescript?: string };
  memoryUsage(): { rss: number; heapTotal: number; heapUsed: number; external: number };
  on(event: string, listener: (...args: any[]) => void): any;
  send?(message: any): boolean;
};

declare var performance: {
  now(): number;
};

declare var console: {
  log(...args: any[]): void;
  info(...args: any[]): void;
  warn(...args: any[]): void;
  error(...args: any[]): void;
  debug(...args: any[]): void;
  trace(...args: any[]): void;
  table(data: any): void;
};

declare function setTimeout(cb: (...args: any[]) => void, ms?: number): any;
declare function clearTimeout(handle: any): void;
declare function setInterval(cb: (...args: any[]) => void, ms?: number): any;
declare function clearInterval(handle: any): void;

declare var URL: {
  new (input: string, base?: string | URL): {
    pathname: string;
    searchParams: { get(k: string): string | null };
    toString(): string;
    href: string;
  };
};

declare function fetch(
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
): Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<any>;
}>;

declare var Buffer: {
  new (size: number): Uint8Array;
  byteLength(str: string, encoding?: string): number;
  from(data: string, encoding?: string): Uint8Array & { toString(enc?: string): string };
  from(data: ArrayLike<number> | ArrayBufferLike): Uint8Array & { toString(enc?: string): string };
  alloc(size: number, fill?: number): Uint8Array & {
    writeUInt32BE(val: number, offset: number): number;
    writeUInt32LE(val: number, offset: number): number;
    writeUInt8(val: number, offset: number): number;
    readUInt32BE(offset: number): number;
    toString(enc?: string): string;
    copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  };
  concat(list: Uint8Array[]): Uint8Array & {
    readUInt32BE(offset: number): number;
    toString(enc?: string): string;
    length: number;
  };
};

declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readFileSync(path: string): Uint8Array & { toString(enc?: string): string };
  export function writeFileSync(path: string, data: string | Uint8Array, encoding?: string): void;
  export function mkdirSync(path: string, opts?: { recursive?: boolean }): void;
  export function existsSync(path: string): boolean;
  export function readdirSync(path: string): string[];
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
  export function statSync(path: string): { isDirectory(): boolean; isFile(): boolean; size: number };
  export function copyFileSync(src: string, dest: string): void;
  export function openSync(path: string, flags: string, mode?: number): number;
  export function writeSync(fd: number, data: string | Uint8Array, position?: number | null, encoding?: string): number;
  export function closeSync(fd: number): void;
  export function createWriteStream(
    path: string | null,
    opts?: { fd?: number; autoClose?: boolean },
  ): { write(chunk: string | Uint8Array, cb?: () => void): boolean; end(cb?: () => void): void };
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string, ext?: string): string;
  export function extname(p: string): string;
  export function isAbsolute(p: string): boolean;
  export function relative(from: string, to: string): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}

declare module "node:os" {
  export function availableParallelism(): number;
  export function cpus(): unknown[];
  export function tmpdir(): string;
}

declare module "node:zlib" {
  export const constants: {
    Z_SYNC_FLUSH: number;
    Z_FINISH: number;
  };
  export function crc32(data: string | Uint8Array, value?: number): number;
  export function deflateRawSync(data: string | Uint8Array, opts?: { level?: number; finishFlush?: number }): Uint8Array;
  export function inflateRawSync(data: Uint8Array, opts?: { info?: boolean }): any;
  export function deflateSync(data: Uint8Array, opts?: { level?: number }): Uint8Array;
  export function gzipSync(data: string | Uint8Array, opts?: { level?: number }): Uint8Array & { toString(enc?: string): string };
  export function gunzipSync(data: Uint8Array): Uint8Array & { toString(enc?: string): string };
}

declare module "node:crypto" {
  export function randomBytes(size: number): Uint8Array & {
    readUInt32BE(offset: number): number;
    toString(encoding?: string): string;
  };
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): { digest(encoding: "hex"): string };
    digest(encoding: "hex"): string;
  };
}

declare module "node:child_process" {
  export interface ExecSyncOptions {
    cwd?: string;
    env?: Record<string, string | undefined>;
    encoding?: "utf8";
    timeout?: number;
    stdio?: "pipe" | "ignore" | "inherit" | Array<"pipe" | "ignore" | "inherit">;
  }
  export interface SpawnSyncResult {
    status: number | null;
    stdout: string;
    stderr: string;
    error?: Error;
  }
  export interface ChildProcess {
    connected?: boolean;
    pid?: number;
    stdin: { write(chunk: string): boolean; end(): void } | null;
    stdout: { setEncoding?(enc: string): void; on(event: string, listener: (...args: any[]) => void): any } | null;
    stderr: { setEncoding?(enc: string): void; on(event: string, listener: (...args: any[]) => void): any } | null;
    stdio: Array<{ setEncoding?(enc: string): void; on(event: string, listener: (...args: any[]) => void): any } | null | undefined>;
    send(message: any): boolean;
    kill(signal?: string): boolean;
    on(event: string, listener: (...args: any[]) => void): any;
  }
  export interface ForkOptions {
    cwd?: string;
    env?: Record<string, string | undefined>;
    execArgv?: string[];
    stdio?: any;
  }
  export interface SpawnOptions {
    cwd?: string;
    env?: Record<string, string | undefined>;
    stdio?: any;
  }
  export function execFileSync(file: string, args?: string[], options?: ExecSyncOptions): string;
  export function spawnSync(file: string, args?: string[], options?: ExecSyncOptions): SpawnSyncResult;
  export function fork(modulePath: string, args?: string[], options?: ForkOptions): ChildProcess;
  export function spawn(command: string, args?: string[], options?: SpawnOptions): ChildProcess;
}

declare module "node:vm" {
  export interface Context {
    [key: string]: any;
  }
  export class Script {
    constructor(code: string, opts?: { filename?: string });
    runInThisContext(opts?: { timeout?: number; breakOnSigint?: boolean }): any;
    runInContext(context: Context, opts?: { timeout?: number; breakOnSigint?: boolean }): any;
  }
  export function createContext(sandbox?: Context): Context;
  export function runInContext(code: string, context: Context, opts?: { filename?: string; timeout?: number }): any;
}

declare module "node:module" {
  export function createRequire(filename: string | URL): {
    (id: string): any;
    resolve(id: string): string;
  };
  export class Module {
    constructor(id?: string, parent?: any);
    filename: string;
    paths: string[];
    exports: any;
    loaded: boolean;
    _compile(code: string, filename: string): void;
    static _nodeModulePaths(from: string): string[];
  }
}

declare module "node:worker_threads" {
  export const isMainThread: boolean;
  export const parentPort: {
    on(event: string, listener: (msg: any) => void): void;
    postMessage(msg: any): void;
  } | null;
  export const workerData: any;
  export class Worker {
    constructor(filename: string | URL, opts?: { workerData?: any; execArgv?: string[]; eval?: boolean });
    on(event: "message" | "error" | "exit", listener: (...args: any[]) => void): this;
    postMessage(value: any): void;
    terminate(): Promise<number>;
  }
}

declare module "node:sqlite" {
  export interface StatementSync {
    run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
    get(...params: any[]): any;
    all(...params: any[]): any[];
  }
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}

declare module "node:http" {
  export interface IncomingMessage {
    url?: string;
    method?: string;
    headers: Record<string, string | string[] | undefined>;
    on(event: string, cb: (...args: any[]) => void): this;
  }
  export interface ServerResponse {
    statusCode: number;
    writeHead(statusCode: number, headers?: Record<string, string | number>): this;
    write(chunk: string | Uint8Array): boolean;
    end(chunk?: string | Uint8Array): this;
    flushHeaders?(): void;
  }
  export interface Server {
    listen(port: number, host?: string, cb?: () => void): this;
    address(): { port: number; address: string } | string | null;
    close(cb?: () => void): this;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
}

declare module "node:test" {
  export function describe(name: string, fn: () => void | Promise<void>): void;
  export function it(name: string, fn: () => void | Promise<void>): void;
  export function it(name: string, opts: { todo?: boolean | string; skip?: boolean | string }, fn?: () => void | Promise<void>): void;
  export function test(name: string, fn: () => void | Promise<void>): void;
}

declare module "node:assert/strict" {
  const assert: {
    (value: unknown, message?: string): asserts value;
    ok(value: unknown, message?: string): asserts value;
    equal<T>(actual: T, expected: T, message?: string): void;
    notEqual<T>(actual: T, expected: T, message?: string): void;
    deepEqual<T>(actual: T, expected: T, message?: string): void;
    throws(fn: () => unknown, err?: RegExp | ((e: any) => boolean) | string): void;
    match(actual: string, regexp: RegExp, message?: string): void;
    rejects(fn: () => Promise<unknown>, err?: RegExp | ((e: any) => boolean)): Promise<void>;
  };
  export default assert;
}
