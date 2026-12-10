// Module hooks that let `node --experimental-strip-types` load React components (.tsx) in tests. Node strips types from
// .ts files on its own but cannot compile JSX, so .tsx files are compiled with the project's TypeScript, using the same
// JSX transform as the app build (react-jsx). tests/dom.ts registers them for the component tests.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const compilerOptions = {
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ES2022,
  jsx: ts.JsxEmit.ReactJSX,
  isolatedModules: true,
  allowImportingTsExtensions: true,
  sourceMap: false,
  inlineSourceMap: true
};

export async function load(url, context, nextLoad) {
  if (!url.startsWith('file:') || !new URL(url).pathname.endsWith('.tsx'))
    return nextLoad(url, context);
  const path = fileURLToPath(url),
    source = await readFile(path, 'utf8'),
    { outputText } = ts.transpileModule(source, { compilerOptions, fileName: path });
  return { format: 'module', source: outputText, shortCircuit: true };
}
