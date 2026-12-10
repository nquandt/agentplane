// Error codes of the Agent Run API (docs/specs/agent-run-api.md#error-codes), the same table as Agent Plane's run API
// (agentplane `src/runs/api.ts` ERROR_CODES, and the run error codes of `docs/runs.md`). Request errors are RFC 9457
// problem+json with a `code`; a run that ends badly carries one of the run codes in `run.error.code`.

export const ERROR_CODES = {
  // Request errors (problem+json on the call).
  invalid_request: { status: 400, retryable: false },
  invalid_input: { status: 400, retryable: false },
  unknown_agent: { status: 400, retryable: false },
  unsupported_feature: { status: 400, retryable: false },
  model_not_allowed: { status: 400, retryable: false },
  unauthorized: { status: 401, retryable: false },
  forbidden: { status: 403, retryable: false },
  not_found: { status: 404, retryable: false },
  method_not_allowed: { status: 405, retryable: false },
  idempotency_conflict: { status: 409, retryable: false },
  unavailable: { status: 503, retryable: true },
  internal: { status: 500, retryable: true },
  // Run errors (`run.error.code`). The status is only used when a client reports one as an exception.
  no_output: { status: 500, retryable: true },
  output_invalid: { status: 500, retryable: true },
  provider_error: { status: 502, retryable: true },
  timeout: { status: 504, retryable: true },
  cancelled: { status: 409, retryable: false },
} as const satisfies Record<string, { status: number; retryable: boolean }>;

export type ErrorCode = keyof typeof ERROR_CODES;

export const ERROR_CODE_LIST = Object.keys(ERROR_CODES) as ErrorCode[];

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && value in ERROR_CODES;
}

/** Codes a run can end with (`run.error.code`); the rest are request errors (problem+json on the call). */
export const RUN_ERROR_CODES = [
  "no_output",
  "output_invalid",
  "provider_error",
  "timeout",
  "cancelled",
  "internal",
] as const satisfies readonly ErrorCode[];
export type RunErrorCode = (typeof RUN_ERROR_CODES)[number];

/** The request error codes (problem+json `code`): Agent Plane's `ERROR_CODES`. */
export const REQUEST_ERROR_CODES = [
  "invalid_request",
  "invalid_input",
  "unknown_agent",
  "unsupported_feature",
  "model_not_allowed",
  "unauthorized",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "idempotency_conflict",
  "unavailable",
  "internal",
] as const satisfies readonly ErrorCode[];

/** RFC 9457 problem details with the contract's `code`. */
export interface Problem {
  type?: string;
  title: string;
  status: number;
  detail?: string;
  code: string;
  /** Field problems of `invalid_request` and `invalid_input`, as `path: message`. */
  errors?: string[];
}

/**
 * A refused call or a host fault, as the port reports it. `code` is a contract code, or `internal` when the
 * host's answer had none. `status` is the HTTP status (0 when no answer came back).
 */
export class AgentRunError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly status: number = ERROR_CODES[code].status,
    readonly errors: string[] = [],
  ) {
    super(`${code}: ${message}`);
    this.name = "AgentRunError";
    this.retryable = ERROR_CODES[code].retryable;
  }

  toProblem(): Problem {
    const p: Problem = { title: this.message, status: this.status, code: this.code };
    if (this.errors.length > 0) p.errors = this.errors;
    return p;
  }
}

export function isAgentRunError(err: unknown): err is AgentRunError {
  return err instanceof AgentRunError || (err instanceof Error && err.name === "AgentRunError" && "code" in err);
}
