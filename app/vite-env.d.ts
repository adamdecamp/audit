/// <reference types="vite/client" />

declare module 'pdfjs-dist/legacy/build/pdf.worker.min.mjs' {
  /** pdf.js's worker side; app/workers/pdf-text.worker.ts starts it when pdf.js did not start itself. */
  export const WorkerMessageHandler: { initializeFromPort(port: unknown): void };
}
