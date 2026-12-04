import { hex } from '../../browser-core/profiles/model';
import { checkAborted, samePair, TranslationError, type LanguagePair } from './engine';

interface ModelFile { name: string; url: string; sha256: string; bytes: number }
export interface ModelManifest {
  version: 1;
  models: Array<{ pair: LanguagePair; engine: string; files: ModelFile[] }>;
}

const MAX_MODELS = 256;
const MAX_FILES = 64;
const language = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i;
const filename = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function directory(pair: LanguagePair): string {
  for (const lang of [pair.from, pair.to]) {
    if (typeof lang !== 'string' || lang.length > 63 || !language.test(lang)) throw new Error('Invalid model language');
  }
  return `${pair.from}-${pair.to}`;
}

function safeName(name: unknown): name is string {
  return typeof name === 'string' && filename.test(name) && !name.includes('..');
}

function modelUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https:\/\/[^/]/i.test(value) || /[\p{Cc}\s\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}

export function parseManifest(json: unknown): ModelManifest {
  if (!fields(json, ['version', 'models']) || json.version !== 1 || !Array.isArray(json.models) ||
      json.models.length > MAX_MODELS) throw new Error('Invalid translation model manifest');
  const directories = new Set<string>();
  const models: ModelManifest['models'] = [];
  for (const model of json.models) {
    if (!fields(model, ['engine', 'pair', 'files']) || typeof model.engine !== 'string' ||
        !model.engine.trim() || model.engine.length > 128 || !fields(model.pair, ['from', 'to']) ||
        typeof model.pair.from !== 'string' || typeof model.pair.to !== 'string' ||
        !Array.isArray(model.files) || !model.files.length || model.files.length > MAX_FILES) throw new Error('Invalid translation model');
    const pair = { from: model.pair.from, to: model.pair.to };
    const dir = directory(pair);
    // Downloads are addressed by pair, so two catalogue entries cannot share a directory.
    if (directories.has(dir)) throw new Error('Duplicate translation model directory');
    directories.add(dir);
    const files: ModelFile[] = [];
    let total = 0;
    for (const file of model.files) {
      if (!fields(file, ['name', 'url', 'sha256', 'bytes']) || !safeName(file.name) || !modelUrl(file.url) ||
          typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256) ||
          typeof file.bytes !== 'number' || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) throw new Error('Invalid translation model file');
      if (files.some(f => f.name === file.name)) throw new Error('Duplicate translation model filename');
      total += file.bytes;
      if (!Number.isSafeInteger(total)) throw new Error('Invalid translation model size');
      files.push({ name: file.name, url: file.url, sha256: file.sha256.toLowerCase(), bytes: file.bytes });
    }
    models.push({ pair, engine: model.engine, files });
  }
  return { version: 1, models };
}

type Bytes = Uint8Array<ArrayBuffer>;
interface StoredFile { path: string; bytes: number }
export interface ModelStorage {
  read(path: string): Promise<Bytes | null>;
  write(path: string, bytes: Bytes): Promise<void>;
  list(): Promise<StoredFile[]>;
  remove(path: string): Promise<void>;
}

export class MemoryModelStorage implements ModelStorage {
  private files = new Map<string, Bytes>();
  async read(path: string): Promise<Bytes | null> { return this.files.get(path)?.slice() ?? null; }
  async write(path: string, bytes: Bytes): Promise<void> { this.files.set(path, bytes.slice()); }
  async list(): Promise<StoredFile[]> { return [...this.files].map(([path, file]) => ({ path, bytes: file.byteLength })); }
  async remove(path: string): Promise<void> { this.files.delete(path); }
}

const ROOT = 'gipny-translation';
type Directory = FileSystemDirectoryHandle & { entries(): AsyncIterableIterator<[string, FileSystemHandle]> };

function missing(error: unknown): boolean { return error instanceof DOMException && error.name === 'NotFoundError'; }

export class OpfsModelStorage implements ModelStorage {
  private async root(create = false): Promise<Directory> {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(ROOT, { create }) as Directory;
  }

  private async location(path: string, create = false) {
    const [dir, name, ...rest] = path.split('/');
    if (!dir || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(dir) || !safeName(name) || rest.length) throw new Error('Invalid model path');
    return { dir: await (await this.root(create)).getDirectoryHandle(dir, { create }), name };
  }

  async read(path: string): Promise<Bytes | null> {
    try {
      const { dir, name } = await this.location(path);
      const handle = await dir.getFileHandle(name);
      return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    } catch (error) { if (missing(error)) return null; throw error; }
  }

  async write(path: string, bytes: Bytes): Promise<void> {
    const { dir, name } = await this.location(path, true);
    const writer = await (await dir.getFileHandle(name, { create: true })).createWritable();
    try { await writer.write(bytes); await writer.close(); }
    catch (error) { await writer.abort().catch(() => {}); throw error; }
  }

  async list(): Promise<StoredFile[]> {
    let root: Directory;
    try { root = await this.root(); } catch (error) { if (missing(error)) return []; throw error; }
    const files: StoredFile[] = [];
    for await (const [dir, entry] of root.entries()) {
      if (entry.kind !== 'directory') continue;
      for await (const [name, file] of (entry as Directory).entries()) {
        if (file.kind === 'file') files.push({ path: `${dir}/${name}`, bytes: (await (file as FileSystemFileHandle).getFile()).size });
      }
    }
    return files;
  }

  async remove(path: string): Promise<void> {
    try { const { dir, name } = await this.location(path); await dir.removeEntry(name); }
    catch (error) { if (!missing(error)) throw error; }
  }
}

/** onChunk reports the number of new bytes, excluding earlier chunks. */
export type FetchBytes = (url: string, signal: AbortSignal | undefined, onChunk: (bytes: number) => void) => Promise<Bytes>;
const fetchModelBytes: FetchBytes = async (url, signal, onChunk) => {
  const response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' });
  if (!response.ok || !response.body) throw new Error(`Model download failed (HTTP ${response.status})`);
  const reader = response.body.getReader();
  const chunks: Bytes[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk(value.byteLength);
      chunks.push(value);
      size += value.byteLength;
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
};

async function valid(bytes: Bytes | null, file: ModelFile): Promise<boolean> {
  if (!bytes || bytes.byteLength !== file.bytes) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return hex(digest) === file.sha256;
}

export class ModelStore {
  private manifest: ModelManifest;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(manifest: ModelManifest, private storage: ModelStorage = new OpfsModelStorage(), private fetchBytes: FetchBytes = fetchModelBytes) {
    this.manifest = parseManifest(manifest);
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    // An aborting download must finish rollback before another reader or writer enters.
    if (this.storage instanceof OpfsModelStorage && globalThis.navigator?.locks) return navigator.locks.request(ROOT, action);
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }

  has(pair: LanguagePair): Promise<boolean> {
    return this.serial(async () => {
      const model = this.manifest.models.find(m => samePair(m.pair, pair));
      if (!model) return false;
      const dir = directory(model.pair);
      for (const file of model.files) {
        if (!await valid(await this.storage.read(`${dir}/${file.name}`), file)) return false;
      }
      return true;
    });
  }

  private async fetchFile(file: ModelFile, signal: AbortSignal | undefined, progress: (received: number) => void): Promise<Bytes> {
    let received = 0;
    const bytes = await this.fetchBytes(file.url, signal, count => {
      checkAborted(signal);
      received += count;
      if (received > file.bytes) throw new TranslationError('failed', `Wrong model file size: ${file.name}`);
      progress(received);
      checkAborted(signal);
    });
    checkAborted(signal);
    if (bytes.byteLength !== file.bytes) throw new TranslationError('failed', `Wrong model file size: ${file.name}`);
    if (!await valid(bytes, file)) throw new TranslationError('failed', `Wrong model file SHA-256: ${file.name}`);
    return bytes;
  }

  async download(pair: LanguagePair, onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<void> {
    checkAborted(signal);
    return this.serial(async () => {
      checkAborted(signal);
      const model = this.manifest.models.find(m => samePair(m.pair, pair));
      if (!model) throw new TranslationError('unsupported-pair', 'No model for translation pair');
      const dir = directory(model.pair);
      const total = model.files.reduce((sum, file) => sum + file.bytes, 0);
      const written: string[] = [];
      let done = 0;
      try {
        onProgress?.(0, total);
        for (const file of model.files) {
          checkAborted(signal);
          const path = `${dir}/${file.name}`;
          const cached = await valid(await this.storage.read(path), file);
          checkAborted(signal);
          if (!cached) {
            const bytes = await this.fetchFile(file, signal, received => onProgress?.(done + received, total));
            checkAborted(signal);
            written.push(path);
            await this.storage.write(path, bytes);
            checkAborted(signal);
          }
          done += file.bytes;
          onProgress?.(done, total);
          checkAborted(signal);
        }
      } catch (error) {
        const cleanup = await Promise.allSettled(written.map(path => this.storage.remove(path)));
        if (cleanup.some(result => result.status === 'rejected')) throw new TranslationError('failed', 'Could not clean up model files');
        checkAborted(signal);
        if (error instanceof TranslationError) throw error;
        throw new TranslationError('failed', error instanceof Error ? error.message : 'Model download failed');
      }
    });
  }

  remove(pair: LanguagePair): Promise<void> {
    return this.serial(async () => {
      const prefix = directory(pair) + '/';
      for (const file of await this.storage.list()) if (file.path.startsWith(prefix)) await this.storage.remove(file.path);
    });
  }

  usedBytes(): Promise<number> {
    return this.serial(async () => (await this.storage.list()).reduce((sum, file) => sum + file.bytes, 0));
  }
}
