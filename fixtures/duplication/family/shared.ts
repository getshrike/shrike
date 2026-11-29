export function sharedTotal(items: number[]) {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item;
  }
  const tax = subtotal * 0.2;
  const total = subtotal + tax;
  return Math.round(total * 100) / 100;
}
export function onlyShared(value: number) {
  const scaled = value * 9;
  const shifted = scaled + 7;
  return shifted;
}
