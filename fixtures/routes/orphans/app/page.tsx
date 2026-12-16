export default async function Page() {
  await fetch("/api/live");
  const id = "status";
  await fetch(`/api/dynamic/${id}`);
  return <main>Home</main>;
}
