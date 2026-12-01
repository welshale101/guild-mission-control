const whenFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
const fullFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const shortFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

export function when(iso: string | null): string {
  return iso ? whenFormat.format(new Date(iso)) : 'Unscheduled';
}

export function fullWhen(iso: string | null): string {
  return iso ? fullFormat.format(new Date(iso)) : 'Unscheduled';
}

export function stamp(iso: string): string {
  return shortFormat.format(new Date(iso));
}

export function zoneName(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone?.replaceAll('_', ' ') ?? 'local time';
}

/** Return null for an unscheduled mission, or undefined for an incomplete or nonexistent local time. */
export function localStart(date: string, time: string): string | null | undefined {
  if (!date && !time) return null;
  if (!date || !time) return undefined;
  const start = new Date(`${date}T${time}`);
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  if (!Number.isFinite(start.getTime()) || start.getFullYear() !== year || start.getMonth() + 1 !== month
    || start.getDate() !== day || start.getHours() !== hour || start.getMinutes() !== minute) return undefined;
  return start.toISOString();
}

export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [['day', 86_400], ['hour', 3_600], ['minute', 60]];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return relative.format(seconds, 'second');
}

export function bytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
