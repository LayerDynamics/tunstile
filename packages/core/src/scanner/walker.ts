import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WalkEntry {
  absPath: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  error?: string;
  isDirectory?: boolean;
}

const ISOLATED_ERROR_CODES = new Set([
  'EACCES',
  'ENOENT',
  'EPERM',
  'ELOOP',
  'ENOTDIR',
  'ENAMETOOLONG',
  'EIO',
  'ESTALE',
]);

const MAX_WALK_DEPTH = 64;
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

function makeErrorEntry(
  absPath: string,
  relPath: string,
  err: unknown,
  isDirectory = false,
): WalkEntry {
  return {
    absPath,
    relPath,
    size: 0,
    mtimeMs: 0,
    error: formatFsError(err),
    ...(isDirectory ? { isDirectory: true } : {}),
  };
}

/**
 * Resolves a root path to its canonical real path, falling back to `path.resolve` if unreachable.
 */
export function normalizeRootPath(rootPath: string): string {
  const resolved = path.resolve(rootPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...tail);
      } catch {
        // Keep walking up until an existing ancestor resolves.
      }
    }
  }
}

/**
 * Opens a regular file non-blockingly and verifies via `fstat` that it is a regular file
 * (rejecting FIFOs, sockets, device nodes, and directories) before creating a read stream.
 */
export async function openRegularFileReadStream(
  filePath: string,
  options?: {
    highWaterMark?: number;
    start?: number;
    end?: number;
    signal?: AbortSignal;
  },
): Promise<fs.ReadStream> {
  options?.signal?.throwIfAborted();
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  const fh = await fs.promises.open(filePath, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      await fh.close().catch(() => {});
      throw new Error(`Not a regular file: ${filePath}`);
    }
    options?.signal?.throwIfAborted();
    const streamOptions: Parameters<fs.promises.FileHandle['createReadStream']>[0] = {
      autoClose: true,
    };
    if (options?.highWaterMark !== undefined) {
      streamOptions.highWaterMark = options.highWaterMark;
    }
    if (options?.start !== undefined) {
      streamOptions.start = options.start;
    }
    if (options?.end !== undefined) {
      streamOptions.end = options.end;
    }
    if (options?.signal !== undefined) {
      streamOptions.signal = options.signal;
    }
    return fh.createReadStream(streamOptions);
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

async function safeStat(
  targetPath: string,
  followSymlinks: boolean,
): Promise<{ stat: fs.BigIntStats } | { error: unknown }> {
  try {
    const stat = followSymlinks
      ? await fs.promises.stat(targetPath, { bigint: true })
      : await fs.promises.lstat(targetPath, { bigint: true });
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
 * Tracks `(dev, ino)` to break symlink cycles, enforces symlink containment within `rootPath`,
 * and isolates common filesystem errors.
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
    yield makeErrorEntry(resolvedRoot, '', rootResult.error, true);
    return;
  }

  const rootStat = rootResult.stat;
  if (rootStat.isFile()) {
    yield {
      absPath: resolvedRoot,
      relPath: path.basename(resolvedRoot),
      size: Number(rootStat.size),
      mtimeMs: Number(rootStat.mtimeMs),
    };
    return;
  }
  if (!rootStat.isDirectory()) {
    return;
  }

  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(resolvedRoot);
  } catch {
    rootReal = resolvedRoot;
  }
  const rootRealPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;

  const visitedDirs = new Set<string>();
  if (rootStat.ino !== 0n) {
    visitedDirs.add(`${rootStat.dev}:${rootStat.ino}`);
  }
  const stack: Array<{ absDir: string; relPrefix: string; depth: number }> = [
    { absDir: resolvedRoot, relPrefix: '', depth: 0 },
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
        yield makeErrorEntry(frame.absDir, frame.relPrefix, err, true);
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
            yield makeErrorEntry(frame.absDir, frame.relPrefix, err, true);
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
        if (isSymlink) {
          let targetReal: string;
          try {
            targetReal = await fs.promises.realpath(absPath);
          } catch (err) {
            if (isIsolatedFsError(err)) {
              yield makeErrorEntry(absPath, relPath, err);
              continue;
            }
            throw err;
          }
          if (targetReal !== rootReal && !targetReal.startsWith(rootRealPrefix)) {
            continue;
          }
        }

        const followSymlinks = isSymlink || (!dirent.isFile() && !dirent.isDirectory());

        const entryResult = await safeStat(absPath, followSymlinks);
        if ('error' in entryResult) {
          yield makeErrorEntry(absPath, relPath, entryResult.error);
          continue;
        }

        const st = entryResult.stat;
        if (st.isDirectory()) {
          if (frame.depth + 1 > MAX_WALK_DEPTH) {
            continue;
          }
          if (st.ino === 0n) {
            stack.push({ absDir: absPath, relPrefix: relPath, depth: frame.depth + 1 });
          } else {
            const dirKey = `${st.dev}:${st.ino}`;
            if (!visitedDirs.has(dirKey)) {
              visitedDirs.add(dirKey);
              stack.push({ absDir: absPath, relPrefix: relPath, depth: frame.depth + 1 });
            }
          }
        } else if (st.isFile()) {
          yield {
            absPath,
            relPath,
            size: Number(st.size),
            mtimeMs: Number(st.mtimeMs),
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
export async function hashFileStream(
  filePath: string,
  chunkSize = 65536,
  options?: { signal?: AbortSignal },
): Promise<string> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const hash = crypto.createHash('sha256');
  const streamOptions: { highWaterMark: number; signal?: AbortSignal } = {
    highWaterMark: chunkSize,
  };
  if (signal !== undefined) {
    streamOptions.signal = signal;
  }
  const stream = await openRegularFileReadStream(filePath, streamOptions);
  for await (const chunk of stream) {
    signal?.throwIfAborted();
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
  options?: {
    folderNames?: string[];
    maxDepth?: number;
    ignoreDirs?: Set<string>;
    signal?: AbortSignal;
  },
): Promise<string[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();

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

  const visitedDirs = new Set<string>();
  if (rootResult.stat.ino !== 0n) {
    visitedDirs.add(`${rootResult.stat.dev}:${rootResult.stat.ino}`);
  }
  const discovered = new Set<string>();
  const stack: Array<{ absDir: string; depth: number }> = [
    { absDir: resolvedParent, depth: 0 },
  ];

  while (stack.length > 0) {
    signal?.throwIfAborted();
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
        signal?.throwIfAborted();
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
        let dirStat: fs.BigIntStats | null = null;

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
          if (dirStat.ino === 0n) {
            stack.push({ absDir: absPath, depth: frame.depth + 1 });
          } else {
            const dirKey = `${dirStat.dev}:${dirStat.ino}`;
            if (!visitedDirs.has(dirKey)) {
              visitedDirs.add(dirKey);
              stack.push({ absDir: absPath, depth: frame.depth + 1 });
            }
          }
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  }

  return Array.from(discovered).sort();
}
