// SPDX-License-Identifier: Apache-2.0
/** Shared type helpers for the plugin runtime. */

/** A value that may be awaited. */
export type Awaitable<T> = T | Promise<T>
