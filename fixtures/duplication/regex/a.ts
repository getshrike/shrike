export function first(input: string) {
  const pattern = /[{}]+\/x/g;
  const halves = input.length / 2;
  const quarters = halves / 2;
  const cleaned = input.replace(pattern, "-");
  return cleaned + String(quarters);
}
