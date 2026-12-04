import { samePair, type LanguagePair, type TranslationEngine } from './engine';

export class TranslationRegistry {
  private engines = new Map<string, TranslationEngine>();

  register(engine: TranslationEngine): void {
    if (this.engines.has(engine.id)) throw new Error(`Translation engine already registered: ${engine.id}`);
    this.engines.set(engine.id, engine);
  }

  unregister(id: string): void { this.engines.delete(id); }

  engineFor(pair: LanguagePair): TranslationEngine | null {
    for (const engine of this.engines.values()) {
      if (engine.pairs().some(supported => samePair(pair, supported))) return engine;
    }
    return null;
  }

  allPairs(): readonly LanguagePair[] {
    const pairs: LanguagePair[] = [];
    for (const engine of this.engines.values()) {
      for (const pair of engine.pairs()) if (!pairs.some(p => samePair(pair, p))) pairs.push(pair);
    }
    return pairs;
  }

  languages(): readonly string[] {
    return [...new Set([...this.engines.values()].flatMap(engine => engine.languages()))];
  }
}

export const defaultRegistry = new TranslationRegistry();
export default defaultRegistry;
