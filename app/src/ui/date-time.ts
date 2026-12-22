/** The one displayed form of a timestamp, shared by every screen. */
export function formatDateTime(value: string | number | Date | null | undefined): string {
  const date = new Date(value ?? Number.NaN);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('ja-JP') : '日時不明';
}
