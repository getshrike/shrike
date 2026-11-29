const EMPTY_BRANCH = true;

export function choose() {
  if (EMPTY_BRANCH) {
  } else {
    return "legacy";
  }
  return "current";
}
