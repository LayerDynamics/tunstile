const BARE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/i;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Strictly validates and normalizes an ISO-8601 filter date or datetime string to UTC `.sssZ`.
 * Bare `YYYY-MM-DD` dates expand to start-of-day UTC for `'since'` and end-of-day UTC for `'until'`.
 */
export function normalizeFilterDate(raw: string, bound: 'since' | 'until'): string {
  const trimmed = raw.trim();

  const bareMatch = BARE_DATE_RE.exec(trimmed);
  if (bareMatch) {
    const year = Number(bareMatch[1]);
    const month = Number(bareMatch[2]);
    const day = Number(bareMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      throw new Error(`Invalid ${bound} ISO-8601 date/time: "${raw}"`);
    }
    return bound === 'since'
      ? `${bareMatch[1]}-${bareMatch[2]}-${bareMatch[3]}T00:00:00.000Z`
      : `${bareMatch[1]}-${bareMatch[2]}-${bareMatch[3]}T23:59:59.999Z`;
  }

  const dtMatch = ISO_DATETIME_RE.exec(trimmed);
  if (!dtMatch) {
    throw new Error(`Invalid ${bound} ISO-8601 date/time: "${raw}"`);
  }

  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
  const fracRaw = dtMatch[7];
  const tz = dtMatch[8]!;

  if (
    !isValidCalendarDate(year, month, day) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new Error(`Invalid ${bound} ISO-8601 date/time: "${raw}"`);
  }

  if (tz.length > 1) {
    const offHour = Number(tz.slice(1, 3));
    const offMin = Number(tz.slice(4, 6));
    if (offHour < 0 || offHour > 23 || offMin < 0 || offMin > 59) {
      throw new Error(`Invalid ${bound} ISO-8601 date/time: "${raw}"`);
    }
  }

  const secPart = String(second).padStart(2, '0');
  const fracPart = fracRaw !== undefined ? `.${fracRaw.slice(0, 3).padEnd(3, '0')}` : '';
  const canonicalInput = `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}T${dtMatch[4]}:${dtMatch[5]}:${secPart}${fracPart}${tz.toUpperCase()}`;
  const ms = Date.parse(canonicalInput);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ${bound} ISO-8601 date/time: "${raw}"`);
  }

  return new Date(ms).toISOString();
}
