export function calculateInvoiceTotal(items: number[], taxRate: number): number {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item;
  }
  const tax = subtotal * taxRate;
  const total = subtotal + tax;
  return Math.round(total * 100) / 100;
}
