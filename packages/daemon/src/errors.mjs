export class DaemonError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, cause?: unknown, retryAfterMs?: number }} [options]
   */
  constructor(message, options = {}) {
    super(message, { cause: options.cause });
    this.name = "DaemonError";
    this.code = options.code ?? "DAEMON_ERROR";
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export class QueueFullError extends DaemonError {
  constructor(limit) {
    super("write queue is full", {
      code: "QUEUE_FULL",
      retryAfterMs: 1000,
    });
    this.limit = limit;
  }
}

export class DaemonAlreadyRunningError extends DaemonError {
  constructor(endpoint) {
    super("MemoryKit daemon is already running", {
      code: "DAEMON_ALREADY_RUNNING",
    });
    this.endpoint = endpoint;
  }
}

export class DaemonUnavailableError extends DaemonError {
  constructor(endpoint, cause) {
    super("MemoryKit daemon is unavailable", {
      code: "DAEMON_UNAVAILABLE",
      cause,
    });
    this.endpoint = endpoint;
  }
}

export class UnknownOperationError extends DaemonError {
  constructor(op) {
    super(`unknown operation: ${op}`, { code: "UNKNOWN_OPERATION" });
    this.op = op;
  }
}

export class SpoolFullError extends DaemonError {
  constructor(limitBytes) {
    super("spool is full", {
      code: "SPOOL_FULL",
      retryAfterMs: 1000,
    });
    this.limitBytes = limitBytes;
  }
}
