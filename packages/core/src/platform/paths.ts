import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function getDirectProtectedDirs(): Set<string> {
  const protectedPaths = new Set<string>([
    path.resolve('.'),
    path.resolve('/tmp'),
    path.resolve(os.tmpdir()),
    path.resolve(os.homedir()),
  ]);

  for (const candidate of ['/tmp', os.tmpdir(), os.homedir()]) {
    try {
      protectedPaths.add(fs.realpathSync(candidate));
    } catch {
      // ignore unavailable candidate paths
    }
  }

  return protectedPaths;
}

function isProtectedDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  if (path.parse(resolved).root === resolved) {
    return true;
  }

  return getDirectProtectedDirs().has(resolved);
}

/**
 * Resolves the platform-specific Turnstile data directory, honoring TURNSTILE_DATA_DIR when non-empty.
 */
export function getDataDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = nonEmpty(env.TURNSTILE_DATA_DIR);
  if (override !== undefined) {
    return override;
  }

  if (platform === 'win32') {
    const localAppData =
      nonEmpty(env.LOCALAPPDATA) ?? path.win32.join(os.homedir(), 'AppData', 'Local');
    return path.win32.join(localAppData, 'turnstile');
  }

  const home = nonEmpty(env.HOME) ?? os.homedir();
  return path.posix.join(home, '.turnstile');
}

/**
 * Resolves the default SQLite database path inside the platform Turnstile data directory.
 */
export function getDefaultDbPath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const dataDir = getDataDir(env, platform);
  return platform === 'win32'
    ? path.win32.join(dataDir, 'turnstile.db')
    : path.posix.join(dataDir, 'turnstile.db');
}

/**
 * Creates the Turnstile data directory (if missing) and enforces 0o700 permissions on POSIX.
 * Throws if the target path is a symlink, and never chmods shared/system directories.
 */
export function ensureSecureDataDir(
  dirPath: string,
  options?: { enforceExisting?: boolean },
): void {
  if (isProtectedDir(dirPath)) {
    return;
  }

  let existed = false;
  try {
    const stat = fs.lstatSync(dirPath);
    existed = true;
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to use symlink as data directory: ${dirPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });

  const enforceExisting = options?.enforceExisting ?? true;
  if (process.platform !== 'win32' && (!existed || enforceExisting)) {
    const real = fs.realpathSync(dirPath);
    if (path.parse(real).root !== real && !getDirectProtectedDirs().has(real)) {
      fs.chmodSync(dirPath, 0o700);
    }
  }
}

/**
 * Enforces 0o600 permissions on sensitive data files (such as the SQLite database) on POSIX.
 * Throws if the target path is a symlink.
 */
export function enforceSecureFilePermissions(filePath: string): void {
  if (process.platform !== 'win32') {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to chmod symlink: ${filePath}`);
    }
    fs.chmodSync(filePath, 0o600);
  }
}
