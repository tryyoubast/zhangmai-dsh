# Agent Note: Minimal assert and v8 builtins for the WebWorker runtime

Status: implemented

English | [中文](2026-11-28-webworker-assert-proxy.zh.md)

## Problem

The WebWorker image loads `import-meta-resolve` through `dsh-app-boot`, and that package imports `node:assert` for `assert.ok` checks and `node:v8` to query startup-snapshot state. The worker already identifies `assert` as a builtin through `node:module`, but its static module table and bundle proxy table do not register `assert`; neither table registers `v8`, so preview boot stops during module resolution.

## Decision

The worker maps both `assert` and `node:assert` to one implementation that exposes only `ok` as both the named and default API. `ok` returns for truthy values and throws an `Error` with the supplied message for falsey values; omitted messages use `Assertion failed`. It maps both `v8` aliases to an implementation that exposes only `startupSnapshot.isBuildingSnapshot()`, which always returns `false` in a Worker. For each builtin, the Vite/tsdown proxy table and worker loader's static table point to the same implementation, and `node:module.isBuiltin()` recognizes `v8`.

## Alternatives considered

**Implement the complete Node `assert` API.** The current image consumer calls only `assert.ok`; the rest of Node's API would add unsupported behavior without a worker requirement.

**Implement the complete Node `v8` API.** The image consumer only checks whether Node is building a startup snapshot, which does not happen in a browser Worker.

**Patch or exclude `import-meta-resolve`.** That would fork a dependency or its host composition instead of providing the builtin at the worker runtime that owns Node compatibility.

## Consequences

Image-loaded `import-meta-resolve` can use its current `assert.ok` calls and snapshot-state query, while other `node:assert` members and `node:v8` APIs remain unsupported. Assertion failures preserve the supplied message but use ordinary `Error` rather than Node's `AssertionError`. The owning builtins-table test pins alias identity, default/named access, success and failure, snapshot behavior, and module-proxy targets.
