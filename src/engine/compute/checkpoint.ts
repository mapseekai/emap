import type { VectorDataset } from '../../domain/data/dataset';
import { datasetFrames, decodeDataset } from './exchange';
import { encodePage, decodeDatasetFrame } from './page-codec';
import { validateVectorDataset } from '../../domain/data/validate';

/** One writer per private workspace directory, one atomic close per file. */
export interface CheckpointFiles {
  write(name: string, bytes: Uint8Array): Promise<void>;
  read(name: string): Promise<Uint8Array>;
  remove(name: string): Promise<void>;
}

/** Hosts opt into origin-private file storage by supplying a workspace-specific directory. */
export function privateFiles(directory: FileSystemDirectoryHandle): CheckpointFiles {
  return {
    async write(name, bytes) {
      const file = await directory.getFileHandle(name, { create: true });
      const stream = await file.createWritable();
      try {
        await stream.write(Uint8Array.from(bytes));
        await stream.close();
      } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
      }
    },
    async read(name) {
      const handle = await directory.getFileHandle(name);
      return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    },
    remove: (name) => directory.removeEntry(name),
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface Manifest {
  token: string;
  revision: number;
  snapshot: string;
  pages: string[];
}
/** A validated dataset and its recovered checkpoint identity. */
export interface RecoveredDataset {
  revision: number;
  dataset: VectorDataset;
  generation: string;
  checkpointRevision: number;
}

/** A manifest rename by atomic writable.close() is the only commit point. */
export class DatasetCheckpoint {
  private generation = crypto.randomUUID();
  private writing = false;
  constructor(private readonly files: CheckpointFiles) {}
  get session() {
    return this.generation;
  }
  private async current(): Promise<Manifest> {
    const input: unknown = JSON.parse(decoder.decode(await this.files.read('current')));
    if (
      !input ||
      typeof input !== 'object' ||
      !('token' in input && 'pages' in input && 'snapshot' in input && 'revision' in input)
    )
      throw new Error('Missing checkpoint manifest');
    const parsed = input as Manifest;
    if (
      typeof parsed.token !== 'string' ||
      !/^[a-f\d-]{36}$/.test(parsed.token) ||
      !Number.isSafeInteger(parsed.revision) ||
      parsed.revision < 0 ||
      typeof parsed.snapshot !== 'string' ||
      !parsed.snapshot ||
      !Array.isArray(parsed.pages) ||
      !parsed.pages.length ||
      !parsed.pages.every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
    )
      throw new Error('Invalid checkpoint manifest');
    return parsed;
  }
  // The close may have committed before its acknowledgement was lost. If the read fails,
  // keep both generations until recovery can determine which one owns the pages.
  private async published(manifest: Manifest, failure: unknown) {
    let current: Manifest;
    try {
      current = await this.current();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return false;
      throw new AggregateError([failure, error], 'Cannot verify checkpoint publication');
    }
    if (current.token !== manifest.token) return false;
    if (JSON.stringify(current) !== JSON.stringify(manifest))
      throw new Error('Checkpoint commit does not match its manifest', { cause: failure });
    return true;
  }
  async save(dataset: VectorDataset, revision: number, snapshot: string, signal?: AbortSignal) {
    if (this.writing) throw new Error('Checkpoint writer busy');
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw new Error('Expected a committed revision');
    const token = crypto.randomUUID();
    this.writing = true;
    const manifest: Manifest = { token, revision, snapshot, pages: [] };
    let previous: Manifest | undefined;
    let publishing = false;
    try {
      try {
        previous = await this.current();
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      }
      if (previous && revision <= previous.revision)
        throw new Error('Checkpoint would move backwards');
      if (!snapshot) throw new Error('Expected a storage snapshot');
      for (const frame of datasetFrames(dataset, { snapshot, limit: 4096, signal })) {
        const bytes = encodePage(frame);
        const name = token + '-' + manifest.pages.length;
        const hash = await digest(bytes);
        manifest.pages.push(hash);
        await this.files.write(name, bytes);
        if (hash !== (await digest(await this.files.read(name))))
          throw new Error('Checkpoint write was interrupted');
      }
      signal?.throwIfAborted();
      const bytes = encoder.encode(JSON.stringify(manifest));
      publishing = true;
      await this.files.write('current', bytes);
    } catch (error) {
      if (!publishing || !(await this.published(manifest, error))) {
        await Promise.allSettled(manifest.pages.map((_, i) => this.files.remove(token + '-' + i)));
        throw error;
      }
    } finally {
      this.writing = false;
    }
    if (previous)
      await Promise.allSettled(
        previous.pages.map((_, i) => this.files.remove(previous.token + '-' + i)),
      );
  }

  async recover(
    target: number,
    replay: (dataset: VectorDataset, revision: number) => Promise<VectorDataset | undefined>,
  ): Promise<RecoveredDataset> {
    this.generation = crypto.randomUUID();
    const generation = this.generation;
    const manifest = await this.current();
    if (!Number.isSafeInteger(target) || target < manifest.revision)
      throw new Error('Requested revision unavailable');
    const frames = [];
    for (const [i, hash] of manifest.pages.entries()) {
      const bytes = await this.files.read(manifest.token + '-' + i);
      if ((await digest(bytes)) !== hash) throw new Error('Checkpoint block mismatch');
      frames.push(decodeDatasetFrame(bytes));
    }
    let dataset = decodeDataset(frames, manifest.snapshot);
    for (let rev = manifest.revision + 1; rev <= target; rev++) {
      if (generation !== this.generation) throw new Error('Stale recovery');
      const next = await replay(dataset, rev);
      if (!next || next.id !== dataset.id) throw new Error('Missing confirmed revision ' + rev);
      validateVectorDataset(next);
      dataset = next;
    }
    if (generation !== this.generation) throw new Error('Stale recovery');
    return { generation, revision: target, dataset, checkpointRevision: manifest.revision };
  }
}
