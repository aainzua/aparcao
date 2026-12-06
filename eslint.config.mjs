import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/.expo/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      'apps/mobile/android/**',
      'apps/mobile/ios/**',
      'apps/mobile/metro.config.js',
      'backend/**',
      'zaragoza_doc/**',
      'Viabilidad de Aparcao_files/**',
    ],
  },
  {
    ...js.configs.recommended,
    files: ['**/*.{ts,tsx,mts,cts}'],
  },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ['**/*.{ts,tsx,mts,cts}'],
  })),
];
