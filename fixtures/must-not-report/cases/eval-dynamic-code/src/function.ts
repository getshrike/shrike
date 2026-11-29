export function usedFunction() {
  return 1;
}

export function unusedFunction() {
  return 2;
}

export function runFunction() {
  return new Function("return 1")();
}
