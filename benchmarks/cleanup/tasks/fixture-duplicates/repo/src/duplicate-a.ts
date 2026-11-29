export function formatRecord(record: { name: string; value: number }): string {
  const label = record.name.trim().toLowerCase();
  const value = Math.round(record.value * 100) / 100;
  const prefix = label.length > 0 ? label : "unknown";
  const suffix = value.toFixed(2);
  return `${prefix}:${suffix}`;
}
