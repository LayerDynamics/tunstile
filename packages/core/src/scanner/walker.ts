import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WalkEntry {
  absPath: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  error?: string;
}

const ISOLATED_ERROR_CODES = new Set(['EACCES', 'ENOENT', 'EPERM', 'ELOOP']);

const DEFAULT_FOLDER_NAMES = ['.codex'];
const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.next',
  '.venv',
  '__pycache__',
]);

function isIsolatedFsError(err: unknown): err is NodeJS.ErrnoException {
  return (
    err instanceof Error &&
    'code' in err &&
    typeof err.code === 'string' &&
    ISOLATED_ERROR_CODES.has(err.code)
  );
}

function formatFsError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function makeErrorEntry(absPath: string, relPath: string, err: unknown): WalkEntry {
  return {
    absPath,
    relPath,
    size: 0,
    mtimeMs: 0,
    error: formatFsError(err),
  };
}

async function safeStat(
  targetPath: string,
  followSymlinks: boolean,
): Promise<{ stat: fs.Stats } | { error: unknown }> {
  try {
    const stat = followSymlinks
      ? await fs.promises.stat(targetPath)
      : await fs.promises.lstat(targetPath);
    return { stat };
  } catch (err) {
    if (isIsolatedFsError(err)) {
      return { error: err };
    }
    throw err;
  }
}

/**
 * Streams regular files beneath `rootPath` using bounded-memory `opendir` traversal.
 * Tracks `(dev, ino)` to break symlink cycles and isolates `EACCES`/`ENOENT`/`EPERM` errors.
 */
export async function* walkRoot(
  rootPath: string,
  options?: { signal?: AbortSignal },
): AsyncGenerator<WalkEntry> {
  const signal = options?.signal;
  signal?.throwIfAborted();

  const resolvedRoot = path.resolve(rootPath);
  const rootResult = await safeStat(resolvedRoot, true);
  if ('error' in rootResult) {
    yield makeErrorEntry(resolvedRoot, '', rootResult.error);
    return;
  }

  const rootStat = rootResult.stat;
  if (rootStat.isFile()) {
    yield {
      absPath: resolvedRoot,
      relPath: path.basename(resolvedRoot),
      size: rootStat.size,
      mtimeMs: rootStat.mtimeMs,
    };
    return;
  }
  if (!rootStat.isDirectory()) {
    return;
  }

  const visitedDirs = new Set<string>([`${rootStat.dev}:${rootStat.ino}`]);
  const stack: Array<{ absDir: string; relPrefix: string }> = [
    { absDir: resolvedRoot, relPrefix: '' },
  ];

  while (stack.length > 0) {
    signal?.throwIfAborted();
    const frame = stack.pop();
    if (!frame) {
      break;
    }

    let dir: fs.Dir;
    try {
      dir = await fs.promises.opendir(frame.absDir);
    } catch (err) {
      if (isIsolatedFsError(err)) {
        yield makeErrorEntry(frame.absDir, frame.relPrefix, err);
        continue;
      }
      throw err;
    }

    try {
      while (true) {
        signal?.throwIfAborted();
        let dirent: fs.Dirent | null;
        try {
          dirent = await dir.read();
        } catch (err) {
          if (isIsolatedFsError(err)) {
            yield makeErrorEntry(frame.absDir, frame.relPrefix, err);
            break;
          }
          throw err;
        }
        if (!dirent) {
          break;
        }

        const absPath = path.join(frame.absDir, dirent.name);
        const relPath =
          frame.relPrefix.length > 0 ? `${frame.relPrefix}/${dirent.name}` : dirent.name;

        const isSymlink = dirent.isSymbolicLink();
        const followSymlinks = isSymlink || (!dirent.isFile() && !dirent.isDirectory());

        const entryResult = await safeStat(absPath, followSymlinks);
        if ('error' in entryResult) {
          yield makeErrorEntry(absPath, relPath, entryResult.error);
          continue;
        }

        const st = entryResult.stat;
        if (st.isDirectory()) {
          const dirKey = `${st.dev}:${st.ino}`;
          if (!visitedDirs.has(dirKey)) {
            visitedDirs.add(dirKey);
            stack.push({ absDir: absPath, relPrefix: relPath });
          }
        } else if (st.isFile()) {
          yield {
            absPath,
            relPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
          };
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  }
}

/**
 * Computes a SHA-256 hex digest of `filePath` by streaming in fixed-size chunks.
 */
export async function hashFileStream(filePath: string, chunkSize = 65536): Promise<string> {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath, { highWaterMark: chunkSize });
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/**
 * Discovers agent state folders (e.g., `.codex`) under `parentDir` up to `maxDepth`,
 * skipping common build/dependency directories and never recursing into matched folders.
 */
export async function discoverAgentRoots(
  parentDir: string,
  options?: { folderNames?: string[]; maxDepth?: number; ignoreDirs?: Set<string> },
): Promise<string[]> {
  const folderSet = new Set(options?.folderNames ?? DEFAULT_FOLDER_NAMES);
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const ignoreDirs = options?.ignoreDirs ?? DEFAULT_IGNORE_DIRS;

  if (maxDepth <= 0 || folderSet.size === 0) {
    return [];
  }

  const resolvedParent = path.resolve(parentDir);
  const rootResult = await safeStat(resolvedParent, true);
  if ('error' in rootResult || !rootResult.stat.isDirectory()) {
    return [];
  }

  const visitedDirs = new Set<string>([`${rootResult.stat.dev}:${rootResult.stat.ino}`]);
  const discovered = new Set<string>();
  const stack: Array<{ absDir: string; depth: number }> = [
    { absDir: resolvedParent, depth: 0 },
  ];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame || frame.depth >= maxDepth) {
      continue;
    }

    let dir: fs.Dir;
    try {
      dir = await fs.promises.opendir(frame.absDir);
    } catch (err) {
      if (isIsolatedFsError(err)) {
        continue;
      }
      throw err;
    }

    try {
      while (true) {
        let dirent: fs.Dirent | null;
        try {
          dirent = await dir.read();
        } catch (err) {
          if (isIsolatedFsError(err)) {
            break;
          }
          throw err;
        }
        if (!dirent) {
          break;
        }

        const absPath = path.join(frame.absDir, dirent.name);
        const isMatchedName = folderSet.has(dirent.name);
        const isIgnored = !isMatchedName && ignoreDirs.has(dirent.name);
        if (isIgnored) {
          continue;
        }

        const needsStat =
          dirent.isSymbolicLink() || (!dirent.isDirectory() && !dirent.isFile());
        let isDir = dirent.isDirectory();
        let dirStat: fs.Stats | null = null;

        if (needsStat) {
          const stResult = await safeStat(absPath, true);
          if ('error' in stResult) {
            continue;
          }
          dirStat = stResult.stat;
          isDir = dirStat.isDirectory();
        }

        if (!isDir) {
          continue;
        }

        if (isMatchedName) {
          try {
            const real = await fs.promises.realpath(absPath);
            discovered.add(real);
          } catch (err) {
            if (isIsolatedFsError(err)) {
              continue;
            }
            throw err;
          }
          continue;
        }

        if (frame.depth + 1 < maxDepth) {
          if (!dirStat) {
            const stResult = await safeStat(absPath, true);
            if ('error' in stResult) {
              continue;
            }
            dirStat = stResult.stat;
          }
          const dirKey = `${dirStat.dev}:${dirStat.ino}`;
          if (!visitedDirs.has(dirKey)) {
            visitedDirs.add(dirKey);
            stack.push({ absDir: absPath, depth: frame.depth + 1 });
          }
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  }

  return Array.from(discovered).sort();
}
