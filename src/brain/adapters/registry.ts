import type { ZodTypeAny } from 'zod';
import {
  type Adapter,
  type Searchable,
  type Readable,
  type Writable,
  type Taggable,
  type Relatable,
  type Agendable,
  type MediaReadable,
  type Schedulable,
  isSchedulable,
  isSearchable,
  isReadable,
  isWritable,
  isTaggable,
  isRelatable,
  isAgendable,
  isMediaReadable,
  isRoutable,
} from './types.js';

/**
 * The single place that knows which adapters exist. Routing, taxonomy and tools
 * consult the registry by capability — adding a new source is `register(new X())`
 * and nothing else changes.
 */
export class AdapterRegistry {
  private readonly map = new Map<string, Adapter>();

  register(adapter: Adapter): void {
    if (this.map.has(adapter.id)) {
      throw new Error(`Adapter id '${adapter.id}' is already registered`);
    }
    this.map.set(adapter.id, adapter);
  }

  get(id: string): Adapter | undefined {
    return this.map.get(id);
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  all(): Adapter[] {
    return [...this.map.values()];
  }

  /** Every adapter that can answer `search_knowledge`. The routing engine iterates this. */
  searchable(): Searchable[] {
    return this.all().filter(isSearchable);
  }

  /** Every adapter with a time dimension. The agenda collector fans out over this. */
  agendable(): Agendable[] {
    return this.all().filter(isAgendable);
  }

  /** Every adapter that can create a calendar event. */
  schedulable(): Schedulable[] {
    return this.all().filter(isSchedulable);
  }

  readable(id: string): Readable | undefined {
    const a = this.map.get(id);
    return a && isReadable(a) ? a : undefined;
  }

  writable(id: string): Writable | undefined {
    const a = this.map.get(id);
    return a && isWritable(a) ? a : undefined;
  }

  taggable(id: string): Taggable | undefined {
    const a = this.map.get(id);
    return a && isTaggable(a) ? a : undefined;
  }

  relatable(id: string): Relatable | undefined {
    const a = this.map.get(id);
    return a && isRelatable(a) ? a : undefined;
  }

  mediaReadable(id: string): MediaReadable | undefined {
    const a = this.map.get(id);
    return a && isMediaReadable(a) ? a : undefined;
  }

  /** The zod schema validating a topic's `sources[id]` slice, if the adapter is routable. */
  routeSchemaFor(id: string): ZodTypeAny | undefined {
    const a = this.map.get(id);
    return a && isRoutable(a) ? a.routeSchema : undefined;
  }
}
