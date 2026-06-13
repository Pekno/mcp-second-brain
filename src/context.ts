import type { Config } from './config.js';
import type { AdapterRegistry } from './adapters/registry.js';
import type { TopicStore } from './taxonomy/store.js';

/**
 * Everything a tool handler needs, assembled once at startup. Tools depend on
 * this bundle (and the capability registry inside it) rather than on concrete
 * adapters or globals — which keeps them testable and source-agnostic.
 */
export interface ServerContext {
  config: Config;
  registry: AdapterRegistry;
  store: TopicStore;
  /** Injected clock so handlers and the store stay deterministic under test. */
  now: () => string;
}

export const isoNow = (): string => new Date().toISOString();
