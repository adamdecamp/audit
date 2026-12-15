/**
 * Watches for the "ready" message pdf.js sends when its worker starts itself. It must be imported before pdf.js, so
 * it is watching when pdf.js runs (see pdf-text.worker.ts).
 */
const scope = globalThis as unknown as {
  postMessage: (message: unknown, ...rest: unknown[]) => void;
};
const post = scope.postMessage.bind(scope);
let ready = false;
scope.postMessage = (message, ...rest) => {
  if ((message as { action?: unknown } | null)?.action === 'ready') ready = true;
  post(message, ...rest);
};
/** True once pdf.js has started this worker; stops watching. */
export function pdfWorkerStartedItself() {
  scope.postMessage = post;
  return ready;
}
