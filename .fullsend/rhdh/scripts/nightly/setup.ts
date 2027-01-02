// Install only the parsers used by this workflow, outside the Yarn workspaces.
import { execFileSync } from 'node:child_process';

execFileSync(
  'npm',
  [
    'install',
    '--prefix',
    import.meta.dirname,
    '--no-save',
    '--no-package-lock',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    'yaml@2.9.0',
    'ajv@8.20.0',
    'csv-parse@6.2.1',
    'saxes@6.0.0',
  ],
  { stdio: 'inherit' },
);
