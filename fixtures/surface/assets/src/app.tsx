import "./styles.css";

// /comment.png is only prose and must not protect the asset.
export function main() {
  const nested = `/nested/nested.png?w=1`;
  return <img src="/live.png#top" alt={nested} />;
}
