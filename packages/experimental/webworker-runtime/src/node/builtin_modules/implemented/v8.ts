/**
 * `node:v8` for Worker-loaded packages. Browser Workers do not build Node
 * startup snapshots, which is the only `v8` operation used by the image.
 * @module @deepseek-ai/dsh-experimental-webworker-runtime/src/node/builtin_modules/implemented/v8
 */

/** The Worker runtime never builds a Node startup snapshot. */
export const startupSnapshot = {
  isBuildingSnapshot: (): false => false,
}

/** CommonJS interop marker: the worker loader hands `default` to default imports. */
export const __esModule = true

/** CommonJS default export used by `import v8 from 'node:v8'`. */
const v8 = { startupSnapshot }

export default v8
