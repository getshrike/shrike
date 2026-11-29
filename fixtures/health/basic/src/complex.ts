export function classify(value: number, limit: number) {
  if (value > limit) {
    if (value > limit * 2) {
      if (value > limit * 4) {
        return "huge";
      }
      return "large";
    }
    return "medium";
  }
  return value === 0 ? "zero" : "small";
}
