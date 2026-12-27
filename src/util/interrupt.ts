// Clean-up when markscheme is interrupted or exits. One list for processes and folders, so that they go in order.

const cleaners = new Set<() => void>();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function runCleaners(): void {
  // Newest first: processes are stopped before the folders they work in are removed.
  for (const clean of [...cleaners].reverse()) {
    try {
      clean();
    } catch {
      // Clean-up must not stop the next clean-up.
    }
  }
  cleaners.clear();
}

function detach(): void {
  for (const signal of SIGNALS) process.removeListener(signal, onSignal);
  process.removeListener("exit", runCleaners);
}

function onSignal(signal: NodeJS.Signals): void {
  runCleaners();
  detach();
  // With no other listener, send the signal again so that the process ends as it would have without this one.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

/** Runs `clean` if the process is interrupted or exits. Returns a function that forgets it. `clean` must be synchronous. */
export function onInterrupt(clean: () => void): () => void {
  if (cleaners.size === 0) {
    for (const signal of SIGNALS) process.on(signal, onSignal);
    process.on("exit", runCleaners);
  }
  const entry = (): void => clean();
  cleaners.add(entry);
  return () => {
    // After an interrupt the list is already empty and the listeners are gone.
    if (cleaners.delete(entry) && cleaners.size === 0) detach();
  };
}
