// Failure deadlines must still fire when a case freezes its clock.
const setDeadline = setTimeout;
const clearDeadline = clearTimeout;

export async function awaitSignal<T>(signal: Promise<T>, label: string, timeoutMs = 10_000): Promise<T> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      signal,
      new Promise<never>((_, reject) => {
        deadline = setDeadline(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearDeadline(deadline);
  }
}
