import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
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
 */
export function ensureSecureDataDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(dirPath, 0o700);
  }
}

/**
 * Enforces 0o600 permissions on sensitive data files (such as the SQLite database) on POSIX.
 */
export function enforceSecureFilePermissions(filePath: string): void {
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o600);
  }
}
