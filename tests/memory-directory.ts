/**
 * An in-memory stand-in for the browser File System Access directory handle, so tests can run storage code that
 * reads and writes a mapped folder without a browser. It supports the calls the app makes: named file and folder
 * handles, entry iteration, removal, and writable streams with keepExistingData and positioned writes.
 */
type Node = MemoryDirectory | MemoryFile;

const notFound = (name: string) => new DOMException(`${name} was not found.`, 'NotFoundError');

type WriteChunk = string | ArrayBuffer | ArrayBufferView | Blob;
type WriteParams =
  { type: 'write'; position?: number; data: WriteChunk } | { type: 'truncate'; size: number };

async function bytesOf(data: WriteChunk) {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  return new Uint8Array(data.slice(0));
}

export class MemoryFile {
  readonly kind = 'file';
  bytes = new Uint8Array();
  lastModified = Date.now();
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  async getFile() {
    return new File([this.bytes.slice()], this.name, { lastModified: this.lastModified });
  }
  async createWritable(options: { keepExistingData?: boolean } = {}) {
    let draft = options.keepExistingData ? this.bytes.slice() : new Uint8Array(),
      cursor = 0;
    const place = (chunk: Uint8Array, position: number) => {
      const next = new Uint8Array(Math.max(draft.length, position + chunk.length));
      next.set(draft);
      next.set(chunk, position);
      draft = next;
      cursor = position + chunk.length;
    };
    return {
      write: async (value: WriteChunk | WriteParams) => {
        if (
          typeof value === 'object' &&
          value !== null &&
          'type' in value &&
          !(value instanceof Blob)
        ) {
          if (value.type === 'truncate') {
            draft = draft.slice(0, value.size);
            return;
          }
          place(await bytesOf(value.data), value.position ?? cursor);
          return;
        }
        place(await bytesOf(value), cursor);
      },
      close: async () => {
        this.bytes = draft;
        this.lastModified = Date.now();
      },
      abort: async () => {}
    };
  }
  text() {
    return new TextDecoder().decode(this.bytes);
  }
}

export class MemoryDirectory {
  readonly kind = 'directory';
  readonly children = new Map<string, Node>();
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  async getDirectoryHandle(name: string, options: { create?: boolean } = {}) {
    const existing = this.children.get(name);
    if (existing instanceof MemoryDirectory) return existing;
    if (existing || !options.create) throw notFound(name);
    const created = new MemoryDirectory(name);
    this.children.set(name, created);
    return created;
  }
  async getFileHandle(name: string, options: { create?: boolean } = {}) {
    const existing = this.children.get(name);
    if (existing instanceof MemoryFile) return existing;
    if (existing || !options.create) throw notFound(name);
    const created = new MemoryFile(name);
    this.children.set(name, created);
    return created;
  }
  async removeEntry(name: string) {
    if (!this.children.delete(name)) throw notFound(name);
  }
  async *entries(): AsyncGenerator<[string, Node]> {
    for (const entry of [...this.children.entries()]) yield entry;
  }
  async *keys() {
    for (const name of [...this.children.keys()]) yield name;
  }
  async *values() {
    for (const node of [...this.children.values()]) yield node;
  }
  [Symbol.asyncIterator]() {
    return this.entries();
  }
  async queryPermission() {
    return 'granted' as const;
  }
  async requestPermission() {
    return 'granted' as const;
  }
  /** The folder or file at a slash-separated path, or undefined. */
  at(path: string): Node | undefined {
    return path
      .split('/')
      .filter(Boolean)
      .reduce<Node | undefined>(
        (node, part) => (node instanceof MemoryDirectory ? node.children.get(part) : undefined),
        this
      );
  }
  /** Names of the folder's files and folders, in creation order. */
  list(path = '') {
    const node = this.at(path);
    return node instanceof MemoryDirectory ? [...node.children.keys()] : [];
  }
}

/** The directory as the app's storage-root type expects it. */
export const asDirectoryHandle = (directory: MemoryDirectory) =>
  directory as unknown as FileSystemDirectoryHandle;

/** A system folder holding the given files, keyed by slash-separated path, each with the given text. */
export async function memoryFolderWith(files: Record<string, string>, name = 'SYSTEM') {
  const root = new MemoryDirectory(name);
  for (const [path, text] of Object.entries(files)) {
    const parts = path.split('/');
    let directory = root;
    for (const part of parts.slice(0, -1))
      directory = await directory.getDirectoryHandle(part, { create: true });
    const file = await directory.getFileHandle(parts.at(-1)!, { create: true }),
      writer = await file.createWritable();
    await writer.write(text);
    await writer.close();
  }
  return root;
}

/** Paths of every file in the folder, sorted. */
export function filePaths(directory: MemoryDirectory, prefix = ''): string[] {
  return [...directory.children.entries()]
    .flatMap(([name, node]) =>
      node instanceof MemoryDirectory ? filePaths(node, `${prefix}${name}/`) : [`${prefix}${name}`]
    )
    .sort();
}
