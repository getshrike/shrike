export function calculateOrderSum(values: number[], rate: number) {
  let base = 0;
  for (const value of values) {
    base += value;
  }
  const fee = base * rate;
  const sum = base + fee;
  return Math.round(sum * 100) / 100;
}
