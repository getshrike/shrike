/** Protocol version locked by the host/engine contract. */
import { PROTOCOL_VERSION } from "@shrike/protocol";
import type {
  EngineError as ProtocolErrorPayload,
  EngineRequest as ProtocolRequest,
  EngineResponse as ProtocolResponse,
} from "@shrike/protocol";

export { PROTOCOL_VERSION };
export type { ProtocolErrorPayload, ProtocolRequest, ProtocolResponse };

export class EngineProtocolError extends Error {
  readonly details: string | undefined;

  constructor(message: string, details?: string) {
    super(message);
    this.name = "EngineProtocolError";
    this.details = details;
  }
}

export class EngineNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineNotFoundError";
  }
}
