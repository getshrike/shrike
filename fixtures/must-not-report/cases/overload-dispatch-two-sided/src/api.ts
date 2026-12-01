export interface Payload {
  id: string;
}

export interface Envelope {
  payload: Payload;
}

export function parse(value: string): Payload;
export function parse(value: Envelope): Payload;
export function parse(value: string | Envelope): Payload {
  return typeof value === "string" ? { id: value } : value.payload;
}

export function format(value: Payload, upper: true): string;
export function format(value: Payload, upper?: false): string;
export function format(value: Payload, upper = false): string {
  return upper ? value.id.toUpperCase() : value.id;
}

export function unusedOverload(value: number): number;
export function unusedOverload(value: string): string;
export function unusedOverload(value: number | string): number | string {
  return value;
}
