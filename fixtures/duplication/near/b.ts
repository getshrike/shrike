export function formatAddress(street: string, city: string, postal: string) {
  const parts = [street.trim(), city.trim(), postal.trim()];
  const filtered = parts.filter((part) => part.length > 0);
  const joined = filtered.join(", ");
  const upper = joined.toLowerCase();
  return upper;
}
