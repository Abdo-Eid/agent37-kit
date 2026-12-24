/**
 * Every error this package throws on its own. `code` says what kind:
 * - `INVALID_ARGUMENT`: a bad option or input, found before any request.
 * - `API_ERROR`: Agent37 answered with an error; `details.status` and
 *   `details.code` carry its HTTP status and error code.
 * - `CONNECTION_FAILED`: no answer reached us (a command may still run).
 * - `INVALID_RESPONSE`: an answer that doesn't have the documented shape.
 * - `OUTPUT_TRUNCATED`: Agent37 cut a command's output at 512 KB.
 * - `START_FAILED`: an instance didn't get to `running`; `details.instanceId`
 *   names it when it was created by the call that failed.
 * - `NOT_FOUND`, `IS_DIRECTORY`, `CHANGED`: a file read that can't be done.
 * - `ABORTED`: the caller's signal fired.
 *
 * Messages never contain the API key, a command's text or a response body.
 */
export class Agent37Error extends Error {
  override readonly name = 'Agent37Error';
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, code: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}
