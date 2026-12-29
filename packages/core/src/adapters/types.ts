import type { ExtractedFileBundle, FileCategory } from '../types.js';

export interface AdapterFileInput {
  fileId: number;
  rootId: number;
  providerId: string;
  absPath: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  signal?: AbortSignal;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly name: string;
  readonly folderSignature: string;
  readonly schemaVersion: string;
  detect(rootPath: string): Promise<boolean>;
  classify(relPath: string): FileCategory;
  canParse(relPath: string): boolean;
  parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle>;
}
