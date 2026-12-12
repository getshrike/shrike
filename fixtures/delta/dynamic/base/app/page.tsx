export default async function Page() {
  const m = await import("../lib/feature");
  return m.feature();
}
