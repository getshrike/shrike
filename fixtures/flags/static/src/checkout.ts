const checkoutV2 = false;

export function renderCheckout() {
  if (checkoutV2) {
    return "new";
  }
  return "old";
}
