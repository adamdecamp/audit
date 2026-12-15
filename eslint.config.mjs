import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // eslint-plugin-react's "detect" setting calls context.getFilename(), which ESLint 10 removed.
  // Naming the installed React major avoids that call; keep it in step with package.json.
  { settings: { react: { version: '19.3' } } },
  // Type-aware rules that catch real defects. The typescript-eslint plugin and parser come from the Next.js
  // TypeScript config above; projectService gives the rules the same type information as `tsc --noEmit`.
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          // node:test runs every test() and describe() itself and reports their failures.
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] }
          ]
        }
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      // `import type` is erased whole; `import { type X }` alone still loads the module for its side effects.
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { fixStyle: 'inline-type-imports', disallowTypeAnnotations: false }
      ],
      '@typescript-eslint/no-import-type-side-effects': 'error'
    }
  },
  // Values typed `any` must not flow into typed code unchecked. Application code only for now: the tests still
  // read some fixtures and module internals through `any`.
  {
    files: ['app/**/*.{ts,tsx}', 'portable/**/*.{ts,tsx}', 'scripts/**/*.ts', '*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error'
    }
  },
  globalIgnores([
    '.next/**',
    'dist/**',
    'out/**',
    'build/**',
    'portable-launcher/wwwroot/**',
    'AUDIT-Portable/**',
    'InformationSystemUserTracker-Portable/**',
    'next-env.d.ts'
  ])
]);

export default eslintConfig;
