/**
 * `node:assert` for worker-loaded packages. This module implements the `ok`
 * assertion used by `import-meta-resolve` and leaves unrelated Node APIs out.
 * @module @deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/assert
 */

/**
 * Require a truthy value, matching the `assert.ok` calls in import-meta-resolve.
 * @param value - Value to check.
 * @param message - Error message when the value is falsey.
 * @returns Nothing when `value` is truthy.
 * @throws When `value` is falsey.
 */
export function ok(value: unknown, message?: string): asserts value {
  if (!value) throw new Error(message ?? 'Assertion failed')
}

/** CommonJS interop marker: the worker loader hands `default` to default imports. */
export const __esModule = true

/** CommonJS default export used by `import assert from 'node:assert'`. */
const assert = { ok }

export default assert
