import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { codeMatch } from './code-match.ts';

const panel = readFileSync('app/components/ProcessingPanel.tsx', 'utf8');
const hook = readFileSync('app/hooks/useProcessingStatus.ts', 'utf8');

test('every processing status uses the shared stage, progress, current-item, and elapsed-time display', () => {
  assert.match(panel, /Stage: \{status\.phase\}/);
  assert.match(panel, /of \$\{status\.total\} \$\{status\.unit\} processed/);
  assert.match(panel, /Workload total is still being discovered/);
  assert.match(panel, /Current Process <b>\{stageTime\}<\/b>/);
  assert.match(panel, /Total Processing Time <b>\{totalTime\}<\/b>/);
  codeMatch(panel, /status\.operationStartedAtMs\?\?startedAt/);
  codeMatch(hook, /operationStartedAtMs:operationStart\(current\)/);
  codeMatch(hook, /current\?\.state==='running'\?operationStart\(current\):undefined/);
  assert.match(panel, /<b>Current:<\/b>/);
  codeMatch(panel, /status\.startedAtMs\?\?now/);
  codeMatch(panel, /status\.completedAtMs\?\?now/);
  codeMatch(hook, /state:'running',startedAtMs:Date\.now\(\)/);
  codeMatch(hook, /current\?\.state==='running'&&current\.phase===phase/);
  codeMatch(hook, /startedAtMs:continuesCurrentAction\?current\.startedAtMs:Date\.now\(\)/);
  codeMatch(hook, /completedAtMs:Date\.now\(\)/);
});
