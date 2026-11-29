export function second(text: string) {
  const matcher = /[()]+\/y/g;
  const parts = text.length / 2;
  const shares = parts / 2;
  const output = text.replace(matcher, "-");
  return output + String(shares);
}
