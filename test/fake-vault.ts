import { z } from 'zod';
import { parseNote } from '../src/brain/conventions.js';
import type { NoteContent, NoteRef } from '../src/brain/adapters/types.js';

/** In-memory vault (Readable + Writable) keyed by path → raw markdown. */
export class FakeVault {
  readonly id = 'obsidian';
  readonly external = false;
  readonly routeSchema = z.object({ folder: z.string().optional(), tag: z.string().optional() }).strict();
  reads = 0;
  constructor(public notes = new Map<string, string>()) {}
  async healthcheck() {
    return { ok: true };
  }
  async readNote(p: string): Promise<NoteContent> {
    this.reads++;
    if (!this.notes.has(p)) throw new Error(`Note not found: ${p}`);
    return { path: p, ...parseNote(this.notes.get(p)!) };
  }
  async listFolder(): Promise<NoteRef[]> {
    return [];
  }
  async walk(): Promise<NoteRef[]> {
    return [...this.notes.keys()].map((p) => ({ path: p, title: p.split('/').pop()!.replace(/\.md$/, '') }));
  }
  async createNote(p: string, body: string) {
    this.notes.set(p, body);
    return this.readNote(p);
  }
  async updateNote(p: string, body: string) {
    return this.createNote(p, body);
  }
  async appendNote() {}
  async moveNote(_from?: string, _to?: string) {}
  async deleteNote() {}
  async exists(p: string) {
    return this.notes.has(p);
  }
}
