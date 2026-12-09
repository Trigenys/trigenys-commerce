/**
 * Domain error carrying the contract error code and HTTP status.
 * Shape on the wire: {"error":{"code","message","details?"}}.
 */
export class DomainError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: Record<string, unknown>) =>
  new DomainError("invalid_request", 400, message, details);

export const notFound = (code: string, message: string) => new DomainError(code, 404, message);

export const forbidden = (code: string, message: string) => new DomainError(code, 403, message);
