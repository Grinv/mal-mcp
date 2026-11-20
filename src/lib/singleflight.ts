// One in-flight run per key, shared by every concurrent caller of that key, alive exactly as
// long as someone still waits for it (a reference count, like RxJS's share() with refCount).
// Each caller passes its own cancellation signal: cancelling stops only that caller's wait; the
// last waiter cancelling aborts the run itself, through the signal `fn` receives. A caller
// without a signal can't cancel, so it keeps the run alive to the end.
import { cancelledError } from "./cancel.ts";

interface Flight<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

export class SingleFlight<T> {
  readonly #flights = new Map<string, Flight<T>>();

  run(key: string, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelledError());
    let flight = this.#flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const promise = fn(controller.signal).finally(() => {
        if (this.#flights.get(key) === flight) this.#flights.delete(key);
      });
      flight = { promise, controller, waiters: 0 };
      this.#flights.set(key, flight);
    }
    const joined = flight;
    joined.waiters += 1;
    if (!signal) return joined.promise;

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        joined.waiters -= 1;
        if (joined.waiters === 0) {
          // Nobody is left: stop the run, and let the next caller start a fresh one rather
          // than join a run that is being torn down.
          if (this.#flights.get(key) === joined) this.#flights.delete(key);
          joined.controller.abort();
        }
        reject(cancelledError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      joined.promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }
}
