import { CHANGE, readCard } from '../messaging/rich-message';
import { checkAborted, samePair, TranslationError, type LanguagePair, type TranslationEngine } from './engine';

interface FakeEngineOptions {
  id?: string;
  pairs?: readonly LanguagePair[];
  ready?: boolean;
  latency?: number;
}

export class FakeTranslationEngine implements TranslationEngine {
  readonly id: string;
  private supported: readonly LanguagePair[];
  private ready: Set<LanguagePair>;
  private latency: number;
  private disposed = false;

  constructor(options: FakeEngineOptions = {}) {
    this.id = options.id ?? 'fake';
    this.supported = (options.pairs ?? [{ from: 'en', to: 'ru' }, { from: 'ru', to: 'en' }]).map(pair => ({ ...pair }));
    this.ready = new Set(options.ready === false ? [] : this.supported);
    this.latency = options.latency ?? 0;
  }

  pairs(): readonly LanguagePair[] { return this.supported; }
  languages(): readonly string[] { return [...new Set(this.supported.flatMap(p => [p.from, p.to]))]; }
  isReady(pair: LanguagePair): boolean { return [...this.ready].some(p => samePair(p, pair)); }

  private pair(pair: LanguagePair): LanguagePair {
    if (this.disposed) throw new TranslationError('not-ready', 'Translation engine disposed');
    const supported = this.supported.find(p => samePair(p, pair));
    if (!supported) throw new TranslationError('unsupported-pair', 'Unsupported translation pair');
    return supported;
  }

  private async wait(signal?: AbortSignal): Promise<void> {
    checkAborted(signal);
    if (this.latency > 0) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, this.latency);
      function abort() { clearTimeout(timer); reject(new TranslationError('aborted', 'Translation operation aborted')); }
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  async prepare(pair: LanguagePair, onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<void> {
    checkAborted(signal);
    this.pair(pair);
    onProgress?.(0, 1);
    await this.wait(signal);
    checkAborted(signal);
    onProgress?.(1, 1);
    checkAborted(signal);
    this.ready.add(this.pair(pair));
  }

  async translate(text: string, pair: LanguagePair, signal?: AbortSignal): Promise<string> {
    checkAborted(signal);
    this.pair(pair);
    if (text.startsWith(CHANGE) || readCard(text)) return text;
    if (!this.isReady(pair)) throw new TranslationError('not-ready', 'Translation pair has not been prepared');
    await this.wait(signal);
    checkAborted(signal);
    this.pair(pair);
    return `[${pair.from}>${pair.to}] ${text}`;
  }

  dispose(): void { this.disposed = true; this.ready.clear(); }
}
