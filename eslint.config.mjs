import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const SDK_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'packages',
  'parking-sdk',
);

const bareNodeBuiltinSet = new Set([
  ...builtinModules.map((mod) => mod.replace(/^node:/, '')),
  'sqlite',
]);

const FORBIDDEN_BARE_PACKAGES = new Set(['react', 'react-dom', 'react-native', 'expo']);
const FORBIDDEN_PACKAGE_PREFIXES = [
  'react-native-',
  '@react-native/',
  '@react-native-',
  'expo-',
  '@expo/',
  '@aparcao/',
];

function isForbiddenSpecifier(specifier, sourceFilename) {
  if (typeof specifier !== 'string' || specifier.length === 0) {
    return null;
  }

  if (specifier.startsWith('.')) {
    const baseDir = path.isAbsolute(sourceFilename) ? path.dirname(sourceFilename) : SDK_ROOT;
    const resolvedTarget = path.resolve(baseDir, specifier);
    const relativeToSdk = path.relative(SDK_ROOT, resolvedTarget);
    if (
      relativeToSdk === '..' ||
      relativeToSdk.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeToSdk)
    ) {
      return 'Relative import escapes @aparcao/parking-sdk package boundary.';
    }
    return null;
  }

  if (specifier.startsWith('#')) {
    return 'Subpath package import alias is forbidden in @aparcao/parking-sdk.';
  }

  if (
    specifier.startsWith('/') ||
    specifier.startsWith('\\') ||
    specifier.startsWith('file:') ||
    /^[a-zA-Z]:[\\/]/.test(specifier)
  ) {
    return 'Absolute or file-scheme import is forbidden in @aparcao/parking-sdk.';
  }

  if (specifier.startsWith('node:')) {
    return 'Node built-in import is forbidden in @aparcao/parking-sdk.';
  }

  const rootSegment = specifier.split('/')[0] ?? '';
  if (bareNodeBuiltinSet.has(specifier) || bareNodeBuiltinSet.has(rootSegment)) {
    return 'Bare Node built-in import is forbidden in @aparcao/parking-sdk.';
  }

  const packageName = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : rootSegment;

  if (
    FORBIDDEN_BARE_PACKAGES.has(packageName) ||
    FORBIDDEN_PACKAGE_PREFIXES.some((prefix) => packageName.startsWith(prefix))
  ) {
    return 'Platform/UI/sibling import is forbidden in @aparcao/parking-sdk.';
  }

  return null;
}

const sdkBoundaryPlugin = {
  rules: {
    'sdk-import-boundary': {
      meta: {
        type: 'problem',
        docs: {
          description: 'Enforce resolved platform-neutral import boundaries for @aparcao/parking-sdk',
        },
        schema: [],
      },
      create(context) {
        const checkLiteralSpecifier = (node, specifier) => {
          const errorMessage = isForbiddenSpecifier(specifier, context.filename);
          if (errorMessage) {
            context.report({ node, message: errorMessage });
          }
        };

        return {
          ImportDeclaration(node) {
            if (typeof node.source?.value === 'string') {
              checkLiteralSpecifier(node.source, node.source.value);
            }
          },
          ExportNamedDeclaration(node) {
            if (node.source && typeof node.source.value === 'string') {
              checkLiteralSpecifier(node.source, node.source.value);
            }
          },
          ExportAllDeclaration(node) {
            if (typeof node.source?.value === 'string') {
              checkLiteralSpecifier(node.source, node.source.value);
            }
          },
          ImportExpression(node) {
            context.report({
              node,
              message:
                'Dynamic import() is forbidden in @aparcao/parking-sdk to preserve static import boundaries.',
            });
          },
          TSImportType(node) {
            const target = node.argument ?? node.parameter;
            const literalValue =
              target?.type === 'TSLiteralType' && typeof target.literal?.value === 'string'
                ? target.literal.value
                : target?.type === 'Literal' && typeof target.value === 'string'
                  ? target.value
                  : null;
            if (literalValue !== null) {
              checkLiteralSpecifier(node, literalValue);
            } else {
              context.report({
                node,
                message: 'Non-literal type import() is forbidden in @aparcao/parking-sdk.',
              });
            }
          },
          TSExternalModuleReference(node) {
            context.report({
              node,
              message: 'TypeScript import = require() is forbidden in @aparcao/parking-sdk.',
            });
          },
          CallExpression(node) {
            if (node.callee?.type === 'Identifier' && node.callee.name === 'require') {
              context.report({
                node,
                message: 'CommonJS require() is forbidden in @aparcao/parking-sdk.',
              });
            }
          },
        };
      },
    },
  },
};

export default [
  {
    ignores: [
      '**/node_modules/**',
      '.expo/**',
      'apps/*/.expo/**',
      'dist/**',
      'build/**',
      'coverage/**',
      'apps/*/dist/**',
      'apps/*/build/**',
      'apps/*/coverage/**',
      'packages/*/dist/**',
      'packages/*/build/**',
      'packages/*/coverage/**',
      'packages/map-providers/*/dist/**',
      'packages/map-providers/*/build/**',
      'packages/map-providers/*/coverage/**',
      'packages/parking-providers/*/dist/**',
      'packages/parking-providers/*/build/**',
      'packages/parking-providers/*/coverage/**',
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
  {
    ...js.configs.recommended,
    files: ['packages/parking-sdk/**/*.{js,jsx,mjs}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
    },
  },
  {
    ...js.configs.recommended,
    files: ['packages/parking-sdk/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: {
        module: 'readonly',
        exports: 'readonly',
        require: 'readonly',
      },
    },
  },
  {
    files: ['packages/parking-sdk/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    plugins: {
      aparcao: sdkBoundaryPlugin,
    },
    rules: {
      'aparcao/sdk-import-boundary': 'error',
    },
  },
  {
    ...js.configs.recommended,
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        Buffer: 'readonly',
        URL: 'readonly',
        console: 'readonly',
        process: 'readonly',
      },
    },
  },
];
