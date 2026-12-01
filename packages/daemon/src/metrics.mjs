const DEFAULT_LIMIT = 1000;

/**
 * 保留最近 N 筆樣本，計算 daemon 的 write／read 延遲。
 *
 * 只存時間與 operation 名稱，不存 payload、fact value 或任何使用者內容。
 */
function summarize(samples) {
  if (samples.length === 0) {
    return { count: 0, p50Ms: null, p95Ms: null, avgMs: null, maxMs: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (ratio) => sorted[Math.min(sorted.length - 1, Math.floor(ratio * sorted.length))];
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    p50Ms: Math.round(at(0.5) * 10) / 10,
    p95Ms: Math.round(at(0.95) * 10) / 10,
    avgMs: Math.round((total / sorted.length) * 10) / 10,
    maxMs: Math.round(sorted[sorted.length - 1] * 10) / 10,
  };
}

function errorCode(error) {
  return error?.code ?? "UNKNOWN";
}

/**
 * @param {{ limit?: number }} [options]
 */
export function createMetrics({ limit = DEFAULT_LIMIT } = {}) {
  const windowLimit = Math.max(1, Number(limit) || DEFAULT_LIMIT);
  const queueWaitSamples = [];
  const executionSamples = [];
  const readSamples = [];
  const writesByOperation = new Map();
  const readsByOperation = new Map();
  const writeErrors = new Map();
  const readErrors = new Map();
  let writesCompleted = 0;
  let writesFailed = 0;
  let writesRejected = 0;
  let readsCompleted = 0;
  let readsFailed = 0;
  let spilled = 0;
  let spoolRejected = 0;
  let deadLetters = 0;
  const deadLetterCodes = new Map();

  /** @param {number[]} samples @param {number} value */
  function push(samples, value) {
    samples.push(Math.max(0, Number(value) || 0));
    if (samples.length > windowLimit) {
      samples.splice(0, samples.length - windowLimit);
    }
  }

  /** @param {Map<string, number>} map @param {string} key */
  function bump(map, key) {
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  return {
    recordWrite({ operation, queueWaitMs, executionMs, success, error }) {
      push(queueWaitSamples, queueWaitMs);
      push(executionSamples, executionMs);
      bump(writesByOperation, String(operation ?? "unknown"));
      if (success) {
        writesCompleted += 1;
      } else {
        writesFailed += 1;
        bump(writeErrors, errorCode(error));
      }
    },

    recordRejected(error) {
      writesRejected += 1;
      if (error) bump(writeErrors, errorCode(error));
    },

    recordRead({ operation, durationMs, success, error }) {
      push(readSamples, durationMs);
      bump(readsByOperation, String(operation ?? "unknown"));
      if (success) {
        readsCompleted += 1;
      } else {
        readsFailed += 1;
        bump(readErrors, errorCode(error));
      }
    },

    recordSpooled() {
      spilled += 1;
    },

    recordSpoolRejected(error) {
      spoolRejected += 1;
      if (error) bump(writeErrors, errorCode(error));
    },

    recordDeadLetter(error) {
      deadLetters += 1;
      bump(deadLetterCodes, errorCode(error));
    },

    snapshot() {
      return {
        window: {
          limit: windowLimit,
          writeSamples: queueWaitSamples.length,
          readSamples: readSamples.length,
        },
        writes: {
          completed: writesCompleted,
          failed: writesFailed,
          rejected: writesRejected,
          queueWait: summarize(queueWaitSamples),
          execution: summarize(executionSamples),
          byOperation: Object.fromEntries(
            [...writesByOperation.entries()].sort((a, b) => b[1] - a[1]),
          ),
          errors: Object.fromEntries(
            [...writeErrors.entries()].sort((a, b) => b[1] - a[1]),
          ),
        },
        reads: {
          completed: readsCompleted,
          failed: readsFailed,
          latency: summarize(readSamples),
          byOperation: Object.fromEntries(
            [...readsByOperation.entries()].sort((a, b) => b[1] - a[1]),
          ),
          errors: Object.fromEntries(
            [...readErrors.entries()].sort((a, b) => b[1] - a[1]),
          ),
        },
        spool: {
          spilled,
          rejected: spoolRejected,
          deadLetters,
          deadLetterCodes: Object.fromEntries(
            [...deadLetterCodes.entries()].sort((a, b) => b[1] - a[1]),
          ),
        },
      };
    },
  };
}
