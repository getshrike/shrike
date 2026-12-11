export async function load(name: string) {
  const { used } = await import(`./mod-${name}`);
  return used;
}
