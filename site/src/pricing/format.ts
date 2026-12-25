/** Small formatters for the pricing page. Every number they print comes
 *  from the plan catalog (`@plans`); nothing here knows a limit. */

/** `26214400` → `25 MB`, `524288000` → `500 MB`, `1073741824` → `1 GB`. */
export function formatBytes(bytes: number): string {
  const KB = 1024;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= KB && i < units.length - 1) {
    value /= KB;
    i += 1;
  }
  const text = Number.isInteger(value)
    ? String(value)
    : value.toFixed(1).replace(/\.0$/, '');
  return `${text} ${units[i]}`;
}

/** Minutes as hours: `180` → `3 h`, `90` → `1.5 h`. */
export function formatHours(minutes: number): string {
  const h = minutes / 60;
  const text = Number.isInteger(h) ? String(h) : h.toFixed(1);
  return `${text} h`;
}

/** `1` → `1 day`, `7` → `7 days`. */
export function formatDays(days: number): string {
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/** USD cents as dollars: `2000` → `$20`, `50` → `$0.50`, `0` → `$0`. */
export function formatUsd(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

/** `small` → `Small`. */
export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
