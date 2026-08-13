/** Timestamps are ISO-8601 UTC strings everywhere, including in SQLite. */
export function nowIso(): string {
  return new Date().toISOString();
}

/** Returns an ISO string when `value` is a parseable date, otherwise undefined. */
export function toIso(value: unknown): string | undefined {
  if (typeof value === 'number') {
    const fromNumber = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(fromNumber.getTime()) ? undefined : fromNumber.toISOString();
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

/** Whole days between two ISO timestamps; 0 when either is missing or unparseable. */
export function daysBetween(a: string | undefined, b: string | undefined): number {
  if (!a || !b) return 0;
  const ms = Math.abs(new Date(a).getTime() - new Date(b).getTime());
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 86_400_000);
}

/** "3d ago" / "2h ago" — compact enough for tables and MCP responses. */
export function relativeAge(iso: string | undefined, from: string = nowIso()): string {
  if (!iso) return 'unknown';
  const ms = new Date(from).getTime() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return 'unknown';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return months < 12 ? `${months}mo ago` : `${Math.floor(months / 12)}y ago`;
}
