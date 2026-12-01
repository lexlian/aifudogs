// SPDX-License-Identifier: Apache-2.0
/**
 * The one poll helper the integration suites share.
 *
 * A distributed write is not visible to the data plane the moment it returns:
 * a bundle is validated, activated, and then installed by the next poll of
 * the control-plane stream. Every suite that waited for that kept its own
 * copy of the same loop, and the copies had already drifted — one took the
 * label in the second slot and the timeout in the third, another took the
 * timeout in the second and no label at all.
 *
 * One implementation, one meaning: a condition that has not become true by
 * the deadline fails the test with a message that names what was waited for.
 * The options are an object, never positional arguments, so a call site says
 * what it means and two call sites cannot disagree about what the second
 * argument is.
 */

/** How the poll waits. */
export interface EventuallyOptions {
  /** The deadline in milliseconds; defaults to 5 s. */
  readonly timeoutMs?: number
  /** The pause between two polls in milliseconds; defaults to 10 ms. */
  readonly intervalMs?: number
  /** What the wait is for; it names the condition in the timeout message. */
  readonly label?: string
}

/** The message a timed-out poll fails with. */
function timeoutMessage(label: string | undefined): string {
  return label === undefined
    ? 'the condition was not met in time'
    : `timed out waiting for ${label}`
}

/**
 * The poll loop every helper here is built on.
 * @param produce - yields the value to test; awaited on every poll.
 * @param accept - decides whether the value satisfies the condition.
 * @param options - the deadline, the poll interval and the label.
 * @returns the accepted value.
 */
async function poll<T>(
  produce: () => T | Promise<T>,
  accept: (value: T) => boolean | Promise<boolean>,
  options: EventuallyOptions,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000
  const intervalMs = options.intervalMs ?? 10
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await produce()
    if (await accept(value)) return value
    if (Date.now() > deadline) throw new Error(timeoutMessage(options.label))
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

/**
 * Poll until a predicate holds, or fail the test.
 * @param check - the predicate; awaited on every poll.
 * @param options - the deadline, the poll interval and the label.
 */
export async function eventually(
  check: () => boolean | Promise<boolean>,
  options: EventuallyOptions = {},
): Promise<void> {
  await poll(() => true, async () => await check(), options)
}

/**
 * Poll until a produced value is accepted, and return it.
 *
 * This is the shape a suite needs when the thing it waits for is a value —
 * the admitted response, not a yes/no fact about one.
 * @param produce - yields the value to test; awaited on every poll.
 * @param accept - decides whether the value satisfies the condition.
 * @param options - the deadline, the poll interval and the label.
 * @returns the accepted value.
 */
export async function eventuallyValue<T>(
  produce: () => T | Promise<T>,
  accept: (value: T) => boolean | Promise<boolean>,
  options: EventuallyOptions = {},
): Promise<T> {
  return await poll(produce, accept, options)
}
