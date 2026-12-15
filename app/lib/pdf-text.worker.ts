// pdf.js starts its worker from a class static block. The web (vinext) build's bundler drops that block, so the
// worker never answered and every PDF text read timed out; the portable build keeps it. Start it here only when
// pdf.js did not, so it is never started twice.
import { pdfWorkerStartedItself } from './pdf-worker-ready.ts';
import { WorkerMessageHandler } from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';

if (!pdfWorkerStartedItself()) WorkerMessageHandler.initializeFromPort(globalThis);
