export function oldPath() {
  if (useFeature("new-path")) {
    return 1;
  }
}
