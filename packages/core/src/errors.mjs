/**
 * MemoryKit 的錯誤分類。
 *
 * 每個錯誤都帶有穩定的 `code`，讓 MCP adapter、CLI 與 host 可以依類型處理，
 * 不必解析人類可讀的訊息。
 */

/** 所有 MemoryKit 錯誤的基底類別。 */
export class MemoryKitError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, cause?: unknown }} [options]
   */
  constructor(message, { code = "MEMORYKIT_ERROR", cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = new.target.name;
    this.code = code;
  }
}

/** 呼叫端傳入的參數不合法。 */
export class ValidationError extends MemoryKitError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, { ...options, code: "VALIDATION_ERROR" });
  }
}

/** 指定的 scope、event 或 fact 不存在。 */
export class NotFoundError extends MemoryKitError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, { ...options, code: "NOT_FOUND" });
  }
}

/** 操作與既有資料的狀態衝突，例如跨 scope supersede 或重複 supersede。 */
export class ConflictError extends MemoryKitError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, { ...options, code: "CONFLICT" });
  }
}

/** 資料庫的 schema 版本比目前程式支援的版本新。 */
export class SchemaVersionError extends MemoryKitError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, { ...options, code: "SCHEMA_VERSION" });
  }
}

/** migration 執行失敗；原始錯誤放在 `cause`。 */
export class MigrationError extends MemoryKitError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, { ...options, code: "MIGRATION_FAILED" });
  }
}

/** 匯入資料的結構或參照不合法。 */
export class ImportError extends MemoryKitError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, { ...options, code: "IMPORT_FAILED" });
  }
}
