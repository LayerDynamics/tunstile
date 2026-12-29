import * as path from 'node:path';
import type { ExtractedFileBundle, FileCategory } from '../types.js';
import type { AdapterFileInput, ProviderAdapter } from './types.js';

const LOG_SEGMENTS = new Set(['log', 'logs']);
const SESSION_SEGMENTS = new Set(['sessions', 'transcripts', 'history']);
const CONFIG_BASENAMES = new Set([
  'config.json',
  'settings.json',
  'auth.json',
  '.env',
  'credentials.json',
]);
const WORKSPACE_SEGMENTS = new Set(['workspaces', 'projects']);
const ARTIFACT_SEGMENTS = new Set(['artifacts', 'skills', 'prompts']);

const LOG_EXT_RE = /\.log$/i;
const SESSION_EXT_RE = /\.(jsonl|ndjson)$/i;
const CONFIG_EXT_RE = /\.(toml|yaml|yml|ini|conf)$/i;
const ARTIFACT_EXT_RE =
  /\.(md|txt|patch|diff|png|jpg|jpeg|webp|svg|pdf|csv|html|zip)$/i;

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

export class GenericAdapter implements ProviderAdapter {
  readonly id = 'generic';
  readonly name = 'Generic';
  readonly folderSignature = '';
  readonly schemaVersion = '1.0.0';

  async detect(_rootPath: string): Promise<boolean> {
    return false;
  }

  classify(relPath: string): FileCategory {
    const normalized = normalizeRelPath(relPath);
    const basename = path.posix.basename(normalized).toLowerCase();
    const segments = normalized
      .split('/')
      .filter((s) => s.length > 0)
      .map((s) => s.toLowerCase());

    if (LOG_EXT_RE.test(basename) || segments.some((s) => LOG_SEGMENTS.has(s))) {
      return 'logs';
    }
    if (SESSION_EXT_RE.test(basename) || segments.some((s) => SESSION_SEGMENTS.has(s))) {
      return 'sessions';
    }
    if (CONFIG_EXT_RE.test(basename) || CONFIG_BASENAMES.has(basename)) {
      return 'config';
    }
    if (segments.some((s) => WORKSPACE_SEGMENTS.has(s))) {
      return 'workspaces';
    }
    if (ARTIFACT_EXT_RE.test(basename) || segments.some((s) => ARTIFACT_SEGMENTS.has(s))) {
      return 'artifacts';
    }
    return 'other';
  }

  canParse(_relPath: string): boolean {
    return false;
  }

  async *parse(file: AdapterFileInput): AsyncGenerator<ExtractedFileBundle> {
    if (this.classify(file.relPath) !== 'artifacts') {
      return;
    }

    const normalized = normalizeRelPath(file.relPath);
    const basename = path.posix.basename(normalized);
    const ext = path.posix.extname(normalized).replace(/^\./, '').toLowerCase();
    const artifactType =
      ext || (basename.startsWith('.') ? basename.slice(1).toLowerCase() || 'file' : 'binary');
    yield {
      workspaces: [],
      sessions: [],
      events: [],
      toolCalls: [],
      artifacts: [
        {
          fileId: file.fileId,
          sessionId: null,
          linkConfidence: 'unlinked',
          artifactType,
          size: file.size,
        },
      ],
      usage: [],
    };
  }
}
