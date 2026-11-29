export function renderPattern(path: string, id: string) {
  const normalized = path.replace(/\/+/g, "/");
  const template = `item:${id}:${normalized}`;
  const ratio = 10 / 2;
  const suffix = template.slice(ratio);
  return suffix.toUpperCase();
}
