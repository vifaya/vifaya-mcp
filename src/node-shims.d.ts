// Minimal Node 22+ ambient declarations so @vifaya/mcp-server builds with zero external npm dependencies.

declare namespace NodeJS {
  type Platform = string;
  interface ProcessEnv {
    [key: string]: string | undefined;
  }
  interface ErrnoException extends Error {
    code?: string;
    errno?: number;
    path?: string;
    syscall?: string;
  }
  interface ReadableStream {
    on(event: string, listener: (...args: any[]) => void): this;
  }
  interface WritableStream {
    on(event: 'error', listener: (err: Error) => void): this;
    write(chunk: string | Uint8Array): boolean;
    end(): void;
  }
  interface Timeout {
    unref?(): this;
  }
}

declare var process: {
  argv: string[];
  pid: number;
  platform: string;
  execPath: string;
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  exitCode?: number;
  cwd(): string;
  exit(code?: number): never;
  kill(pid: number, signal?: string | number): boolean;
  getuid?(): number;
  on(event: string, listener: (...args: any[]) => void): void;
  once(event: string, listener: (...args: any[]) => void): void;
  off(event: string, listener: (...args: any[]) => void): void;
};

interface Buffer extends Uint8Array {
  toString(encoding?: string): string;
  readUInt16LE(offset?: number): number;
  readInt16LE(offset?: number): number;
  subarray(start?: number, end?: number): Buffer;
}

interface BufferConstructor {
  from(input: string, encoding?: string): Buffer;
  from(input: Uint8Array | ArrayLike<number>): Buffer;
  concat(list: readonly Uint8Array[]): Buffer;
  byteLength(input: string, encoding?: string): number;
}

declare var Buffer: BufferConstructor;

declare function setTimeout(callback: (...args: any[]) => void, ms?: number): NodeJS.Timeout;
declare function clearTimeout(id?: NodeJS.Timeout | number): void;
declare function setInterval(callback: (...args: any[]) => void, ms?: number): NodeJS.Timeout;
declare function clearInterval(id?: NodeJS.Timeout | number): void;

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array, inputEncoding?: string): this;
    digest(encoding: 'hex' | 'base64'): string;
  }
  export function createHash(algorithm: string): Hash;
  export function createHmac(algorithm: string, key: string | Uint8Array): Hash;
  export function randomUUID(): string;
  export function randomBytes(size: number): Buffer;
  export function randomInt(min: number, max: number): number;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

declare module 'node:os' {
  export function homedir(): string;
}

declare module 'node:path' {
  export const delimiter: string;
  export function dirname(p: string): string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function isAbsolute(p: string): boolean;
}

declare module 'node:util' {
  export function promisify<T = (...args: any[]) => Promise<any>>(fn: (...args: any[]) => any): T;
}

declare module 'node:fs' {
  export const constants: {
    F_OK: number;
    R_OK: number;
    W_OK: number;
    X_OK: number;
  };
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
}

declare module 'node:readline' {
  export interface Interface {
    on(event: 'line', listener: (line: string) => void): this;
    on(event: 'close', listener: () => void): this;
  }
  export function createInterface(opts: { input: NodeJS.ReadableStream; crlfDelay?: number }): Interface;
}

declare module 'node:http' {
  export interface IncomingMessage {
    method?: string;
    url?: string;
    statusCode?: number;
    headers: Record<string, string | undefined>;
    socket?: { remoteAddress?: string };
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    on(event: 'end', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    destroy(): void;
  }
  export interface ClientRequest {
    write(chunk: string | Uint8Array): boolean;
    end(): void;
    destroy(error?: Error): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'timeout', listener: () => void): this;
  }
  export interface RequestOptions {
    host?: string;
    family?: number;
    port?: number;
    path?: string;
    method?: string;
    agent?: boolean;
    headers?: Record<string, string | number>;
    timeout?: number;
  }
  export interface ServerResponse {
    writeHead(statusCode: number, headers?: Record<string, string | number>): this;
    end(data?: string | Uint8Array): this;
  }
  export interface Server {
    once(event: string, listener: (...args: any[]) => void): this;
    listen(port: number, host: string, cb?: () => void): this;
    address(): string | { port: number; address: string } | null;
    close(cb?: () => void): this;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
  export function request(
    options: RequestOptions,
    callback: (res: IncomingMessage) => void
  ): ClientRequest;
}

declare module 'node:fs/promises' {
  export interface FileHandle {
    writeFile(data: string | Uint8Array): Promise<void>;
    close(): Promise<void>;
  }
  export interface Stats {
    mtimeMs: number;
    mode: number;
    size: number;
  }
  export function readFile(path: string): Promise<Buffer>;
  export function readFile(path: string, encoding: 'utf8'): Promise<string>;
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: string; mode?: number }
  ): Promise<void>;
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function open(path: string, flags: string, mode?: number): Promise<FileHandle>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function stat(path: string): Promise<Stats>;
  export function unlink(path: string): Promise<void>;
  export function link(existingPath: string, newPath: string): Promise<void>;
  export function readdir(path: string): Promise<string[]>;
  export function access(path: string, mode?: number): Promise<void>;
  export function realpath(path: string): Promise<string>;
  export function cp(src: string, dest: string, options?: { recursive?: boolean }): Promise<void>;
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  export interface Stats {
    mtimeMs: number;
    mode: number;
    size: number;
    isDirectory?(): boolean;
    isFile?(): boolean;
  }
}

declare module 'node:child_process' {
  export interface ChildProcess {
    pid?: number;
    exitCode?: number | null;
    killed?: boolean;
    stdin: NodeJS.WritableStream;
    stdout: NodeJS.ReadableStream;
    stderr: NodeJS.ReadableStream;
    kill(signal?: string): boolean;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'close', listener: (code: number | null) => void): this;
    once(event: 'close' | 'exit', listener: (...args: any[]) => void): this;
  }
  export function execFile(
    file: string,
    args: readonly string[],
    opts: { timeout?: number },
    cb: (err: Error | null, stdout: string, stderr: string) => void
  ): ChildProcess;
  export function spawn(
    command: string,
    args: readonly string[],
    opts?: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      shell?: boolean;
      detached?: boolean;
      stdio?: unknown;
    }
  ): ChildProcess;
}
