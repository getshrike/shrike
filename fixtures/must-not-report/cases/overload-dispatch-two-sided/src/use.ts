import { format, parse, type Envelope } from "./api";

const envelope: Envelope = { payload: { id: "42" } };

export const value = format(parse(envelope), true);
