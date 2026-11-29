export function alwaysFalse(): number {
  if (false) {
    return 1;
  }
  return 2;
}

export function alwaysTrue(): number {
  if (true) {
    return 3;
  } else {
    return 4;
  }
}

export function guarded(flag: boolean): number {
  if (flag) {
    return 5;
  }
  return 6;
}
