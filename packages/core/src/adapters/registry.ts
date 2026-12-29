import { CodexAdapter } from './codex.js';
import { GenericAdapter } from './generic.js';
import type { ProviderAdapter } from './types.js';

export class AdapterRegistry {
  private readonly adapters: ProviderAdapter[] = [];
  private readonly fallback: GenericAdapter;

  constructor(fallback?: GenericAdapter) {
    this.fallback = fallback ?? new GenericAdapter();
  }

  register(adapter: ProviderAdapter): void {
    if (adapter.id === this.fallback.id) {
      throw new Error(`Cannot register adapter with reserved fallback id "${this.fallback.id}"`);
    }
    const existingIdx = this.adapters.findIndex((a) => a.id === adapter.id);
    if (existingIdx >= 0) {
      this.adapters[existingIdx] = adapter;
    } else {
      this.adapters.push(adapter);
    }
  }

  async detectProvider(rootPath: string): Promise<ProviderAdapter> {
    for (const adapter of this.adapters) {
      try {
        if (await adapter.detect(rootPath)) {
          return adapter;
        }
      } catch {
        // Isolate throwing adapter.detect() so subsequent adapters can still match.
      }
    }
    return this.fallback;
  }

  getById(id: string): ProviderAdapter | undefined {
    if (id === this.fallback.id) {
      return this.fallback;
    }
    return this.adapters.find((a) => a.id === id);
  }

  getFallback(): GenericAdapter {
    return this.fallback;
  }

  list(): ProviderAdapter[] {
    return [...this.adapters];
  }
}

/**
 * Creates an AdapterRegistry pre-populated with all built-in provider adapters (Codex in v1)
 * and the default GenericAdapter fallback.
 */
export function createDefaultRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new CodexAdapter());
  return registry;
}
