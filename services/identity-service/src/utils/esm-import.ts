// Loads ESM-only libraries (e.g. @digitalbazaar/*) once each, one at a time. Concurrent dynamic import() calls whose
// module graphs overlap can fail under Jest's VM modules with "Cannot access 'X' before initialization".
const loaded = new Map<string, Promise<any>>();
let queue: Promise<unknown> = Promise.resolve();

export function importOnce<T = any>(specifier: string): Promise<T> {
  if (!loaded.has(specifier)) {
    const next = queue.then(() => import(specifier));
    queue = next.catch(() => undefined);
    next.catch(() => loaded.delete(specifier)); // a failed load is retried on the next call
    loaded.set(specifier, next);
  }
  return loaded.get(specifier);
}
