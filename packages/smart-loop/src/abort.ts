// Race asynchronous work against cancellation and remove the listener on settlement.
export async function abortable<T>(work: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const cancellation = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([cancellation, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

