import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";

export const DEV_CSP_HEADER =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://localhost:5173 http://localhost:5173";

function isLocalhostDevOrigin(parsed: URL, protocols: readonly string[]): boolean {
  return (
    protocols.includes(parsed.protocol) &&
    parsed.host === 'localhost:5173' &&
    parsed.username === '' &&
    parsed.password === ''
  );
}

export function isAllowedRequestUrl(
  url: string,
  isDevMode: boolean,
  rendererDir?: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol === 'devtools:') {
    return true;
  }

  if (parsed.protocol === 'data:') {
    return /^data:image\//i.test(url);
  }

  if (parsed.protocol === 'file:') {
    if (rendererDir === undefined) {
      return true;
    }
    let targetPath: string;
    try {
      const normalized = new URL(url);
      normalized.hash = '';
      normalized.search = '';
      targetPath = path.resolve(fileURLToPath(normalized));
    } catch {
      return false;
    }
    const resolvedRendererDir = path.resolve(rendererDir);
    const rel = path.relative(resolvedRendererDir, targetPath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  if (isDevMode && isLocalhostDevOrigin(parsed, ['http:', 'ws:'])) {
    return true;
  }

  return false;
}

export function isAllowedNavigationUrl(
  url: string,
  isDevMode: boolean,
  entryHtmlPath?: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol === 'file:') {
    if (!entryHtmlPath) {
      return false;
    }
    let targetPath: string;
    try {
      const normalized = new URL(url);
      normalized.hash = '';
      normalized.search = '';
      targetPath = path.resolve(fileURLToPath(normalized));
    } catch {
      return false;
    }
    return targetPath === path.resolve(entryHtmlPath);
  }

  if (isDevMode && isLocalhostDevOrigin(parsed, ['http:'])) {
    return true;
  }

  return false;
}
