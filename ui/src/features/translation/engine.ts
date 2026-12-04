export interface LanguagePair { from: string; to: string }

export interface TranslationEngine {
  readonly id: string;
  languages(): readonly string[];
  pairs(): readonly LanguagePair[];
  isReady(pair: LanguagePair): boolean | Promise<boolean>;
  prepare(pair: LanguagePair, onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<void>;
  /** Engines translate plain text on the device. Only prepare may fetch model files. */
  translate(text: string, pair: LanguagePair, signal?: AbortSignal): Promise<string>;
  dispose(): void;
}

export class TranslationError extends Error {
  constructor(readonly code: 'not-ready' | 'unsupported-pair' | 'aborted' | 'failed', message: string) {
    super(message);
    this.name = 'TranslationError';
  }
}

export function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TranslationError('aborted', 'Translation operation aborted');
}

export function samePair(a: LanguagePair, b: LanguagePair): boolean {
  return a.from === b.from && a.to === b.to;
}
