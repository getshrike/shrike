export function sharedTotal(items: number[]) {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item;
  }
  const tax = subtotal * 0.2;
  const total = subtotal + tax;
  return Math.round(total * 100) / 100;
}
export function onlyA(value: number) {
  const scaled = value * 3;
  const shifted = scaled - 1;
  return shifted;
}
export function average(items: number[]) {
  let sum = 0;
  for (const item of items) {
    sum += item;
  }
  const count = items.length;
  return count === 0 ? 0 : sum / count;
}
