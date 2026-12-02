import { randomUUID } from "node:crypto";

import { QueueFullError } from "./errors.mjs";

const now = () => new Date().toISOString();

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/gi,
  /\bpassword\s*=\s*[^,\s]+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** @param {unknown} value */
function previewValue(value, limit = 120) {
  let text;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[REDACTED]");
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * @param {string} op
 * @param {Record<string, unknown>} payload
 */
function previewFor(op, payload) {
  if (op === "fact.write") {
    return previewValue(
      `${payload.scope ?? ""} ${payload.subject ?? ""}/${payload.predicate ?? ""} = ${JSON.stringify(payload.value)}`,
    );
  }
  if (op === "event.append") {
    return previewValue(`${payload.scope ?? ""} ${payload.kind ?? ""}`);
  }
  if (op === "episode.create") {
    return previewValue(`${payload.scope ?? ""} ${payload.title ?? ""}`);
  }
  return previewValue(`${payload.scope ?? ""} ${op}`);
}

/**
 * 單一 writer queue。一次只執行一個 dispatch，commit 後才 resolve。
 */
export class WriteQueue {
  /**
   * @param {{
   *   limit?: number,
   *   dispatch: (op: string, payload: Record<string, unknown>) => unknown,
   *   metrics?: { recordWrite: Function, recordRejected: Function } | null,
   * }} input
   */
  constructor({ limit = 1000, dispatch, metrics = null }) {
    this.limit = limit;
    this.dispatch = dispatch;
    this.metrics = metrics;
    this.tasks = new Map();
    this.queue = [];
    this.submitted = 0;
    this.committed = 0;
    this.failed = 0;
    this.rejected = 0;
    this.commitSeq = 0;
    this.lastCommitAt = null;
    this.history = [];
    this.historyLimit = 1000;
    this.recent = [];
    this.recentLimit = 100;
    this.running = false;
    this.paused = false;
    this.idleResolvers = [];
    this.listeners = new Set();
  }

  /** @param {(event: Record<string, unknown>) => void} listener */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** @param {Record<string, unknown>} event */
  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 監聽器不可影響 writer。
      }
    }
  }

  /**
   * @param {{
   *   op: string,
   *   payload: Record<string, unknown>,
   *   client?: Record<string, unknown> | null,
   *   opId?: string | null,
   * }} input
   */
  enqueue({ op, payload, client = null, opId = null }) {
    if (this.tasks.size >= this.limit) {
      this.rejected += 1;
      this.metrics?.recordRejected(new QueueFullError(this.limit));
      throw new QueueFullError(this.limit);
    }

    const task = {
      opId: opId ?? `op_${randomUUID()}`,
      submitSeq: ++this.submitted,
      state: "queued",
      op,
      payload,
      client,
      submittedAt: now(),
      startedAt: null,
      attempts: 0,
      preview: previewFor(op, payload),
      resolve: null,
      reject: null,
    };

    const promise = new Promise((resolve, reject) => {
      task.resolve = resolve;
      task.reject = reject;
    });
    this.tasks.set(task.opId, task);
    this.queue.push(task);
    this.emit({ type: "task", task: this.publicTask(task) });
    this.schedule();
    return { task, promise };
  }

  /** @param {unknown} task */
  publicTask(task) {
    return {
      opId: task.opId,
      submitSeq: task.submitSeq,
      state: task.state,
      scope: task.payload?.scope ?? null,
      operation: task.op,
      submittedAt: task.submittedAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt ?? null,
      queueWaitMs: task.queueWaitMs ?? null,
      executionMs: task.executionMs ?? null,
      durationMs: task.durationMs ?? null,
      errorCode: task.errorCode ?? null,
      attempts: task.attempts,
      preview: task.preview,
    };
  }

  /**
   * 最近完成的任務（commit 或 failed）。
   *
   * @param {string | null} [scope]
   * @param {number} [limit]
   */
  recentTasks(scope = null, limit = 50) {
    const count = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return this.recent
      .filter((task) => scope === null || task.scope === scope)
      .slice(-count)
      .reverse();
  }

  /** @param {string | null} scope */
  pending(scope = null) {
    return [...this.tasks.values()]
      .filter((task) => scope === null || task.payload?.scope === scope)
      .map((task) => this.publicTask(task));
  }

  admission() {
    const depth = this.tasks.size;
    const ratio = this.limit > 0 ? depth / this.limit : 0;
    const level =
      ratio >= 1
        ? "critical"
        : ratio >= 0.9
          ? "high"
          : ratio >= 0.7
            ? "elevated"
            : "normal";
    return {
      level,
      action:
        level === "critical"
          ? "stop_and_report"
          : level === "high"
            ? "pause_writes"
            : "continue",
      queueDepth: depth,
      queueLimit: this.limit,
      spoolBytes: 0,
      spoolLimit: null,
      retryAfterMs: level === "normal" ? 0 : 1000,
    };
  }

  stats() {
    const oldest = [...this.tasks.values()].sort((a, b) =>
      a.submittedAt.localeCompare(b.submittedAt),
    )[0];
    return {
      depth: this.tasks.size,
      limit: this.limit,
      submitted: this.submitted,
      committed: this.committed,
      failed: this.failed,
      rejected: this.rejected,
      retainedCommits: this.history.length,
      oldestMs: oldest
        ? Date.now() - Date.parse(oldest.submittedAt)
        : null,
    };
  }

  /**
   * 回傳指定 seq 之後的 commit；太舊時回 resync。
   *
   * @param {number} sinceSeq
   */
  commitsSince(sinceSeq) {
    const since = Number(sinceSeq);
    if (!Number.isInteger(since) || since < 0) {
      return { resync: true, commits: [] };
    }
    const oldest = this.history[0]?.seq ?? null;
    if (oldest !== null && since < oldest - 1) {
      return { resync: true, commits: [] };
    }
    if (oldest === null && since < this.commitSeq) {
      return { resync: true, commits: [] };
    }
    return {
      resync: false,
      commits: this.history.filter((entry) => entry.seq > since),
    };
  }

  /**
   * 等待 commitSeq 達到指定值；逾時回 stale，不假裝成功。
   *
   * @param {number} target
   * @param {number} [timeoutMs]
   */
  waitForCommitSeq(target, timeoutMs = 5000) {
    const seq = Number(target);
    if (!Number.isInteger(seq) || seq < 0) {
      return Promise.resolve({
        stale: true,
        observedSeq: this.commitSeq,
        error: "minCommitSeq must be a non-negative integer",
      });
    }
    if (this.commitSeq >= seq) {
      return Promise.resolve({ stale: false, observedSeq: this.commitSeq });
    }
    const waitMs = Math.min(Math.max(Number(timeoutMs) || 5000, 0), 30_000);
    return new Promise((resolve) => {
      let timer = null;
      const unsubscribe = this.subscribe((event) => {
        if (event?.kind === "commit" && this.commitSeq >= seq) finish(false);
      });
      const finish = (stale) => {
        if (timer) clearTimeout(timer);
        unsubscribe();
        resolve({ stale, observedSeq: this.commitSeq });
      };
      timer = setTimeout(() => finish(true), waitMs);
      timer.unref?.();
    });
  }

  /**
   * 回傳可直接投影成 fact 的 queued／writing 寫入。
   *
   * @param {string | null} scope
   */
  pendingFactWrites(scope = null) {
    return [...this.tasks.values()]
      .filter(
        (task) =>
          (task.op === "fact.write" || task.op === "fact.supersede") &&
          (scope === null || task.payload?.scope === scope),
      )
      .map((task) => ({
        opId: task.opId,
        submitSeq: task.submitSeq,
        state: task.state,
        operation: task.op,
        payload: task.payload,
        submittedAt: task.submittedAt,
      }));
  }

  /** @param {Record<string, unknown>} task @param {boolean} success @param {unknown} [error] */
  recordMetrics(task, success, error) {
    if (!this.metrics) return;
    const started = Date.parse(task.startedAt);
    const submitted = Date.parse(task.submittedAt);
    const finished = Date.now();
    this.metrics.recordWrite({
      operation: task.op,
      queueWaitMs: started - submitted,
      executionMs: finished - started,
      success,
      error,
    });
  }

  /** @param {Record<string, unknown>} task @param {unknown} result @param {number}
 seq */
  recordCommit(task, result, seq, at) {
    const entry = {
      type: "event",
      kind: "commit",
      seq,
      opId: task.opId,
      operation: task.op,
      scope: task.payload?.scope ?? null,
      at,
      resultId:
        result && typeof result === "object" && "id" in result
          ? result.id
          : null,
    };
    this.history.push(entry);
    if (this.history.length > this.historyLimit) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }
    this.emit(entry);
    return entry;
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.schedule();
  }

  /** @returns {Promise<void>} */
  waitForIdle() {
    if (!this.running && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleResolvers.push(resolve));
  }

  schedule() {
    if (this.paused || this.running || this.queue.length === 0) return;
    this.running = true;
    setImmediate(() => this.drain());
  }

  async drain() {
    while (!this.paused && this.queue.length > 0) {
      const task = this.queue.shift();
      task.state = "writing";
      task.startedAt = now();
      task.attempts += 1;
      this.emit({ type: "task", task: this.publicTask(task) });

      try {
        const result = await this.dispatch(task.op, task.payload, task.opId);
        this.commitSeq += 1;
        this.committed += 1;
        this.lastCommitAt = now();
        task.state = "committed";
        this.recordMetrics(task, true);
        this.recordCommit(task, result, this.commitSeq, this.lastCommitAt);
        task.resolve({ result, commitSeq: this.commitSeq });
      } catch (error) {
        this.failed += 1;
        task.state = "failed";
        task.errorCode =
          error && typeof error === "object" && "code" in error
            ? String(error.code)
            : "ERROR";
        this.recordMetrics(task, false, error);
        task.reject(error);
      } finally {
        const submittedMs = Date.parse(task.submittedAt);
        const startedMs = Date.parse(task.startedAt);
        const finishedMs = Date.now();
        task.finishedAt = new Date(finishedMs).toISOString();
        task.queueWaitMs = Math.max(0, startedMs - submittedMs);
        task.executionMs = Math.max(0, finishedMs - startedMs);
        task.durationMs = Math.max(0, finishedMs - submittedMs);
        this.tasks.delete(task.opId);
        const finishedTask = this.publicTask(task);
        this.recent.push(finishedTask);
        if (this.recent.length > this.recentLimit) {
          this.recent.splice(0, this.recent.length - this.recentLimit);
        }
        this.emit({ type: "task", task: finishedTask });
      }
    }

    this.running = false;
    if (this.paused || this.queue.length > 0) {
      if (!this.paused) this.schedule();
      return;
    }
    const resolvers = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of resolvers) resolve();
  }
}
