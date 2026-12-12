import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ESLint } from 'eslint';
import semver from 'semver';

const require = createRequire(import.meta.url);
const { EasJsonSchema } = require('@expo/eas-json/build/schema');
const { resolveBuildProfile } = require('@expo/eas-json/build/build/resolver');
const { resolveSubmitProfile } = require('@expo/eas-json/build/submit/resolver');

const MAX_EAS_EXTENDS_DEPTH = 5;

export class SafeHygieneError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SafeHygieneError';
  }
}

const FORBIDDEN_BINARY_EXTENSIONS = new Set([
  '.apk',
  '.aab',
  '.ipa',
  '.keystore',
  '.jks',
  '.p12',
  '.pfx',
  '.mobileprovision',
  '.pem',
  '.key',
]);

const ENV_EXAMPLE_PATTERN = /^\.env(?:\.[A-Za-z0-9_.-]+)?\.example$/;
const FORBIDDEN_SEGMENTS = new Set(['node_modules', '.pnpm-store', '.expo']);
const FORBIDDEN_BUILD_OUTPUT_PATTERN =
  /^(?:(?:apps|packages)\/[^/]+\/|packages\/(?:map-providers|parking-providers)\/[^/]+\/)?(?:dist|build|coverage)\//i;
const FORBIDDEN_JUNK_BASENAMES = new Set(['.DS_Store', 'Thumbs.db']);
const DEBUG_LOG_PATTERN = /^(?:npm|pnpm)-debug\.log/i;
const TSBUILDINFO_PATTERN = /\.tsbuildinfo$/i;
const FORBIDDEN_SDK_JS_PATTERN = /^packages\/parking-sdk\/src\/.*\.(?:js|jsx|mjs|cjs)$/i;

const FORBIDDEN_SDK_PACKAGES = new Set(['react', 'react-dom', 'react-native', 'expo']);
const FORBIDDEN_SDK_PREFIXES = [
  'react-native-',
  'expo-',
  '@expo/',
  '@react-native/',
  '@react-native-',
  '@aparcao/',
];
const SDK_DEPENDENCY_SECTIONS = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
  'devDependencies',
];

export const FORBIDDEN_PROD_ENV_KEY_PATTERN = /DEV_PROVIDER|ZARAGOZA_OPS|CLEARTEXT|ALLOW_HTTP/i;
export const TRUTHY_ENV_VALUES = new Set(['true', '1', 'yes', 'on']);
export const LEGACY_OPS_HOST = '81.47.179.119';
const ALLOWED_XMLNS_URI_PATTERN = /^http:\/\/(?:schemas\.android\.com|www\.w3\.org)\//i;
const ANDROID_XML_NS = 'http://schemas.android.com/apk/res/android';

export const ANDROID_EXPLICIT_RELEASE_TASK_PATTERN =
  /^(?:assemble|bundle|package)((?:[A-Z][a-z0-9_]*)*Release)(?:UniversalApk|Apk)?$/;

const SAFE_EAS_PROFILE_NAMES = new Set(['production', 'development', 'preview']);

const SAFE_EAS_SCHEMA_KEYS = new Set([
  'cli',
  'build',
  'submit',
  'android',
  'ios',
  'production',
  'development',
  'preview',
  'extends',
  'distribution',
  'developmentClient',
  'environment',
  'gradleCommand',
  'buildConfiguration',
  'simulator',
  'config',
  'env',
  'cache',
  'channel',
  'autoIncrement',
  'credentialsSource',
  'node',
  'yarn',
  'pnpm',
  'image',
  'resourceClass',
  'withoutCredentials',
  'releaseChannel',
  'applicationArchivePath',
  'buildType',
  'serviceAccountKeyPath',
  'track',
  'releaseStatus',
  'changesNotSentForReview',
  'appleId',
  'ascAppId',
  'appleTeamId',
  'ascApiKeyPath',
  'ascApiKeyIssuerId',
  'ascApiKeyId',
  'sku',
  'language',
  'companyName',
  'appName',
  'bundleIdentifier',
  'groups',
  'metadataPath',
]);

export function formatSafeEasProfileLabel(profileName) {
  return SAFE_EAS_PROFILE_NAMES.has(profileName) ? profileName : '<redacted-profile>';
}

function formatSafeEasPath(pathSegments) {
  if (!Array.isArray(pathSegments) || pathSegments.length === 0) {
    return '';
  }
  let out = '';
  for (let i = 0; i < pathSegments.length; i += 1) {
    const seg = pathSegments[i];
    if (typeof seg === 'number') {
      out += `[${seg}]`;
    } else if (i === 1 && (pathSegments[0] === 'build' || pathSegments[0] === 'submit')) {
      out += `.${formatSafeEasProfileLabel(String(seg))}`;
    } else if (i > 0 && pathSegments[i - 1] === 'env') {
      out += '.<redacted-key>';
    } else {
      const keyStr = String(seg);
      out += `.${SAFE_EAS_SCHEMA_KEYS.has(keyStr) ? keyStr : '<redacted-key>'}`;
    }
  }
  return out;
}

const SAFE_STORE_GRADLE_BOOL_FLAGS = new Set([
  '--no-daemon',
  '--daemon',
  '--stacktrace',
  '-s',
  '--full-stacktrace',
  '-S',
  '--info',
  '-i',
  '--warn',
  '-w',
  '--quiet',
  '-q',
  '--parallel',
  '--no-parallel',
  '--build-cache',
  '--no-build-cache',
  '--configuration-cache',
  '--no-configuration-cache',
  '--offline',
  '--rerun-tasks',
  '--continue',
  '--refresh-dependencies',
  '--no-scan',
]);

const SAFE_STORE_GRADLE_VALUE_FLAGS = new Map([
  ['--console', (v) => ['auto', 'plain', 'rich', 'verbose'].includes(v)],
  ['--warning-mode', (v) => ['all', 'fail', 'none', 'summary'].includes(v)],
  ['--max-workers', (v) => /^[1-9]\d*$/.test(v)],
  ['--priority', (v) => v === 'normal' || v === 'low'],
]);

const SAFE_STORE_GRADLE_EXCLUDED_TASKS = new Set([
  'assembleDebug',
  'bundleDebug',
  'packageDebug',
  'assembleDebugOptimized',
  'bundleDebugOptimized',
  'lint',
  'lintRelease',
  'lintVitalRelease',
  'test',
  'testDebugUnitTest',
  'testReleaseUnitTest',
  'check',
]);

const GRADLE_VALUE_FLAGS = new Set([
  '-b',
  '--build-file',
  '-c',
  '--settings-file',
  '-g',
  '--gradle-user-home',
  '-I',
  '--init-script',
  '-p',
  '--project-dir',
  '--project-cache-dir',
  '--console',
  '--warning-mode',
  '--max-workers',
  '--priority',
  '--include-build',
  '--configuration-cache-problems',
  '--dependency-verification',
  '--write-verification-metadata',
  '--export-keys',
  '-M',
  '--write-locks',
  '--update-locks',
]);

const SAFE_DIAGNOSTIC_KEYS = new Set([
  'expo',
  'android',
  'ios',
  'infoPlist',
  'extra',
  'plugins',
  'updates',
  'web',
  'name',
  'slug',
  'scheme',
  'manifest',
  'application',
  '$',
  'NSAppTransportSecurity',
  'NSAllowsArbitraryLoads',
  'NSAllowsArbitraryLoadsInWebContent',
  'NSAllowsArbitraryLoadsForMedia',
  'NSAllowsLocalNetworking',
  'NSExceptionAllowsInsecureHTTPLoads',
  'NSThirdPartyExceptionAllowsInsecureHTTPLoads',
  'NSExceptionDomains',
  'usesCleartextTraffic',
  'networkSecurityConfig',
  'gradleProperties',
  'key',
  'value',
  'type',
  'meta-data',
  'activity',
  'service',
  'receiver',
  'provider',
  'uses-permission',
  'intent-filter',
  'data',
  'android:name',
  'android:value',
  'android:host',
  'android:scheme',
  'android:usesCleartextTraffic',
  'android:networkSecurityConfig',
]);

function formatSafePathSegment(key) {
  return SAFE_DIAGNOSTIC_KEYS.has(key) ? key : '<redacted-key>';
}

const PACKAGE_MANAGER_PATTERN =
  /^pnpm@([^+]+?)(?:\+(sha(?:256|512)\.[0-9a-fA-F]+))?$/;

const FORBIDDEN_SDK_ESLINT_PROBES = [
  {
    label: "import 'react'",
    code: "import React from 'react';\nexport const probe = React;\n",
  },
  {
    label: "import 'react-dom/client'",
    code: "import { createRoot } from 'react-dom/client';\nexport const probe = createRoot;\n",
  },
  {
    label: "import 'react-native'",
    code: "import { View } from 'react-native';\nexport const probe = View;\n",
  },
  {
    label: "import 'react-native-gesture-handler'",
    code: "import Gesture from 'react-native-gesture-handler';\nexport const probe = Gesture;\n",
  },
  {
    label: "import '@react-native/assets-registry'",
    code: "import Registry from '@react-native/assets-registry';\nexport const probe = Registry;\n",
  },
  {
    label: "import 'expo'",
    code: "import * as Expo from 'expo';\nexport const probe = Expo;\n",
  },
  {
    label: "import 'expo-secure-store'",
    code: "import * as SecureStore from 'expo-secure-store';\nexport const probe = SecureStore;\n",
  },
  {
    label: "import '@expo/vector-icons'",
    code: "import Icon from '@expo/vector-icons';\nexport const probe = Icon;\n",
  },
  {
    label: "import '@expo/vector-icons/Ionicons'",
    code: "import Ionicons from '@expo/vector-icons/Ionicons';\nexport const probe = Ionicons;\n",
  },
  {
    label: "re-export from '@aparcao/sdk-react-native'",
    code: "export * from '@aparcao/sdk-react-native';\n",
  },
  {
    label: "re-export from '@aparcao/ui'",
    code: "export { DemoBanner } from '@aparcao/ui';\n",
  },
  {
    label: "relative import '../../ui/src/components/DemoBanner'",
    code: "import { DemoBanner } from '../../ui/src/components/DemoBanner';\nexport const probe = DemoBanner;\n",
  },
  {
    label: "relative re-export '../../ui/src/index'",
    code: "export * from '../../ui/src/index';\n",
  },
  {
    label: "bare import 'fs'",
    code: "import fs from 'fs';\nexport const probe = fs;\n",
  },
  {
    label: "bare subpath import 'fs/promises'",
    code: "import { readFile } from 'fs/promises';\nexport const probe = readFile;\n",
  },
  {
    label: "node: import 'node:sqlite'",
    code: "import { DatabaseSync } from 'node:sqlite';\nexport const probe = DatabaseSync;\n",
  },
  {
    label: "node: subpath import 'node:fs/promises'",
    code: "import { readFile } from 'node:fs/promises';\nexport const probe = readFile;\n",
  },
  {
    label: "TypeScript typeof import('node:fs')",
    code: "export type FsType = typeof import('node:fs');\n",
  },
  {
    label: "TypeScript typeof import('fs')",
    code: "export type BareFsType = typeof import('fs');\n",
  },
  {
    label: "TypeScript type import('@aparcao/sdk-react-native')",
    code: "export type RnAdapterType = import('@aparcao/sdk-react-native').ExpoSqliteOperationStore;\n",
  },
  {
    label: "TypeScript relative type import('../../ui/src/index')",
    code: "export type UiEscapeType = import('../../ui/src/index').DemoBannerProps;\n",
  },
  {
    label: "dynamic import('node:fs')",
    code: "export async function probe() { return import('node:fs'); }\n",
  },
  {
    label: "dynamic import('@expo/vector-icons')",
    code: "export async function probe() { return import('@expo/vector-icons'); }\n",
  },
  {
    label: "CommonJS require('fs')",
    code: "export const probe = require('fs');\n",
  },
  {
    label: "TypeScript import = require('fs')",
    code: "import fs = require('fs');\nexport const probe = fs;\n",
  },
  {
    label: "JS file node:fs import",
    ext: '.js',
    code: "import fs from 'node:fs';\nexport const probe = fs;\n",
  },
  {
    label: "MJS file react import",
    ext: '.mjs',
    code: "import React from 'react';\nexport const probe = React;\n",
  },
  {
    label: "MJS file @aparcao/sdk-react-native re-export",
    ext: '.mjs',
    code: "export * from '@aparcao/sdk-react-native';\n",
  },
  {
    label: "MJS file relative UI escape",
    ext: '.mjs',
    code: "export * from '../../ui/src/index';\n",
  },
  {
    label: "CJS file require('fs')",
    ext: '.cjs',
    code: "const fs = require('fs');\nmodule.exports = fs;\n",
  },
  {
    label: "subpath alias import '#platform'",
    code: "import platform from '#platform';\nexport const probe = platform;\n",
  },
  {
    label: "subpath alias re-export '#platform/subpath'",
    code: "export * from '#platform/subpath';\n",
  },
  {
    label: "subpath alias type import '#platform'",
    code: "export type Probe = import('#platform').default;\n",
  },
  {
    label: "nested src/build import 'react'",
    relativeDir: 'build',
    code: "import React from 'react';\nexport const probe = React;\n",
  },
  {
    label: "nested src/dist import 'react'",
    relativeDir: 'dist',
    code: "import React from 'react';\nexport const probe = React;\n",
  },
];

const ALLOWED_SDK_ESLINT_PROBE = {
  label: "allowed import 'zod' and internal './version'",
  code: "import { z } from 'zod';\nimport { SDK_VERSION } from './version';\nexport const probe = z.literal(SDK_VERSION);\n",
};

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function coerceEasBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
    return 'invalid';
  }
  if (value === undefined) {
    return undefined;
  }
  return 'invalid';
}

export function containsCleartextOrLegacyOps(value) {
  const lower = value.toLowerCase();
  return lower.includes('http://') || lower.includes(LEGACY_OPS_HOST);
}

export function collectCleartextPaths(node, pathPrefix, hitPaths, options = {}) {
  if (typeof node === 'string') {
    if (options.isAllowedXmlns && options.isAllowedXmlns(node)) {
      return;
    }
    if (containsCleartextOrLegacyOps(node)) {
      hitPaths.push(pathPrefix);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectCleartextPaths(node[i], `${pathPrefix}[${i}]`, hitPaths, options);
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const [key, val] of Object.entries(node)) {
      const isXmlnsKey =
        options.allowXmlns && (key === 'xmlns' || key.startsWith('xmlns:'));
      collectCleartextPaths(val, `${pathPrefix}.${formatSafePathSegment(key)}`, hitPaths, {
        ...options,
        isAllowedXmlns: isXmlnsKey
          ? (str) => ALLOWED_XMLNS_URI_PATTERN.test(str) && !str.includes(LEGACY_OPS_HOST)
          : undefined,
      });
    }
  }
}

function isForbiddenPackageName(pkgName) {
  return (
    FORBIDDEN_SDK_PACKAGES.has(pkgName) ||
    FORBIDDEN_SDK_PREFIXES.some((prefix) => pkgName.startsWith(prefix))
  );
}

function stripVersionFromPackageSpec(spec) {
  if (spec.startsWith('@')) {
    const secondAt = spec.indexOf('@', 1);
    return secondAt === -1 ? spec : spec.slice(0, secondAt);
  }
  const firstAt = spec.indexOf('@');
  return firstAt === -1 ? spec : spec.slice(0, firstAt);
}

function inspectSdkDependencySpec(spec) {
  if (typeof spec !== 'string') {
    return null;
  }
  const trimmed = spec.trim();

  if (trimmed.startsWith('workspace:')) {
    const rest = trimmed.slice('workspace:'.length);
    if (!rest || /^[*^~<>=0-9]/.test(rest)) {
      return null;
    }
    if (rest.startsWith('.') || rest.startsWith('/') || /^[a-zA-Z]:/.test(rest)) {
      return { reason: 'uses a forbidden relative/path workspace reference' };
    }
    const targetPkg = stripVersionFromPackageSpec(rest);
    if (targetPkg && isForbiddenPackageName(targetPkg)) {
      return { reason: 'aliases a forbidden package (<redacted-package>)' };
    }
    return null;
  }

  for (const proto of ['npm:', 'jsr:']) {
    if (!trimmed.startsWith(proto)) {
      continue;
    }
    const rest = trimmed.slice(proto.length);
    const targetPkg = stripVersionFromPackageSpec(rest);
    if (targetPkg && isForbiddenPackageName(targetPkg)) {
      return { reason: 'aliases a forbidden package (<redacted-package>)' };
    }
    return null;
  }

  if (/^(?:file|link|portal):/i.test(trimmed)) {
    const normalized = trimmed.toLowerCase().replace(/\\/g, '/');
    const pathPart = normalized.replace(/^(?:file|link|portal):/i, '');
    if (
      pathPart.startsWith('..') ||
      pathPart.startsWith('/') ||
      normalized.includes('sdk-react-native') ||
      normalized.includes('react-native') ||
      /(?:^|[:/])(?:\.\.\/)*(?:packages\/)?ui(?:$|\/)/.test(normalized) ||
      /(?:^|[:/])(?:\.\.\/)*(?:apps\/)?mobile(?:$|\/)/.test(normalized) ||
      /(?:^|[:/])(?:\.\.\/)*expo(?:$|\/)/.test(normalized)
    ) {
      return { reason: 'links a forbidden or out-of-package local path' };
    }
  }

  return null;
}

export function isValidSemverRange(value) {
  return typeof value === 'string' && value.trim().length > 0 && semver.validRange(value) !== null;
}

export function findForbiddenTrackedFiles(files) {
  const violations = [];

  for (const rawFile of files) {
    if (!rawFile) {
      continue;
    }

    const normalized = rawFile.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized) {
      continue;
    }

    const lower = normalized.toLowerCase();
    const segments = normalized.split('/');
    const basename = segments[segments.length - 1] ?? '';
    const lowerBasename = basename.toLowerCase();

    const ext = path.posix.extname(lowerBasename);
    if (FORBIDDEN_BINARY_EXTENSIONS.has(ext) || FORBIDDEN_BINARY_EXTENSIONS.has(lowerBasename)) {
      violations.push('Forbidden binary/signing/key file tracked (<redacted-path>)');
      continue;
    }

    if (
      (lowerBasename === '.env' || lowerBasename.startsWith('.env.')) &&
      !ENV_EXAMPLE_PATTERN.test(lowerBasename)
    ) {
      violations.push('Forbidden environment/secret file tracked (<redacted-path>)');
      continue;
    }

    if (
      segments.some((segment) => {
        const lowerSegment = segment.toLowerCase();
        return (
          lowerSegment === 'zaragoza_doc' || lowerSegment.startsWith('viabilidad de aparcao')
        );
      })
    ) {
      violations.push('Forbidden local-only reference artifact tracked (<redacted-path>)');
      continue;
    }

    if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) {
      violations.push('Forbidden generated/cache directory file tracked (<redacted-path>)');
      continue;
    }

    if (FORBIDDEN_BUILD_OUTPUT_PATTERN.test(normalized)) {
      violations.push('Forbidden generated/build output file tracked (<redacted-path>)');
      continue;
    }

    if (lower.startsWith('apps/mobile/android/') || lower.startsWith('apps/mobile/ios/')) {
      violations.push('Forbidden native generated mobile build path tracked (<redacted-path>)');
      continue;
    }

    if (FORBIDDEN_SDK_JS_PATTERN.test(normalized)) {
      violations.push('Forbidden untracked JS module under TypeScript-only SDK src (<redacted-path>)');
      continue;
    }

    if (
      TSBUILDINFO_PATTERN.test(basename) ||
      DEBUG_LOG_PATTERN.test(basename) ||
      FORBIDDEN_JUNK_BASENAMES.has(basename)
    ) {
      violations.push('Forbidden build/debug/OS artifact tracked (<redacted-path>)');
    }
  }

  return violations;
}

export function validateParkingSdkManifest(sdkPackageJson) {
  const violations = [];

  if (!isPlainObject(sdkPackageJson)) {
    violations.push('packages/parking-sdk/package.json must be a JSON object');
    return violations;
  }

  if (sdkPackageJson.imports !== undefined) {
    violations.push(
      'packages/parking-sdk/package.json must not declare subpath "imports" aliases',
    );
  }

  for (const section of SDK_DEPENDENCY_SECTIONS) {
    const deps = sdkPackageJson[section];
    if (!isPlainObject(deps)) {
      continue;
    }
    for (const [pkgName, pkgSpec] of Object.entries(deps)) {
      if (isForbiddenPackageName(pkgName)) {
        violations.push(
          `packages/parking-sdk/package.json "${section}" must not depend on forbidden package <redacted-package>`,
        );
        continue;
      }

      const specViolation = inspectSdkDependencySpec(pkgSpec);
      if (specViolation) {
        violations.push(
          `packages/parking-sdk/package.json "${section}" dependency <redacted-package> ${specViolation.reason}`,
        );
      }
    }
  }

  return violations;
}

export async function validateParkingSdkEslintBoundary(repoRoot, options = {}) {
  const violations = [];
  const eslint = options.eslint ?? new ESLint({ cwd: repoRoot });

  for (const probe of FORBIDDEN_SDK_ESLINT_PROBES) {
    const probeFilePath = probe.relativeDir
      ? path.join(
          repoRoot,
          'packages',
          'parking-sdk',
          'src',
          probe.relativeDir,
          `__hygiene_boundary_probe__${probe.ext ?? '.ts'}`,
        )
      : path.join(
          repoRoot,
          'packages',
          'parking-sdk',
          'src',
          `__hygiene_boundary_probe__${probe.ext ?? '.ts'}`,
        );
    const results = await eslint.lintText(probe.code, { filePath: probeFilePath });
    const messages = results[0]?.messages ?? [];
    const blocked = messages.some(
      (msg) => msg.severity === 2 && msg.ruleId === 'aparcao/sdk-import-boundary',
    );
    if (!blocked) {
      violations.push(
        `ESLint import boundary for @aparcao/parking-sdk failed to block ${probe.label}`,
      );
    }
  }

  const allowedFilePath = path.join(
    repoRoot,
    'packages',
    'parking-sdk',
    'src',
    '__hygiene_boundary_probe__.ts',
  );
  const allowedResults = await eslint.lintText(ALLOWED_SDK_ESLINT_PROBE.code, {
    filePath: allowedFilePath,
  });
  const allowedErrors = (allowedResults[0]?.messages ?? []).filter((msg) => msg.severity === 2);
  if (allowedErrors.length > 0) {
    violations.push(
      `ESLint boundary check unexpectedly rejected ${ALLOWED_SDK_ESLINT_PROBE.label}`,
    );
  }

  return violations;
}

export function inspectTransportSecurityOptions(node, pathPrefix, violations) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      inspectTransportSecurityOptions(node[i], `${pathPrefix}[${i}]`, violations);
    }
    return;
  }
  if (!isPlainObject(node)) {
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    const currentPath = `${pathPrefix}.${formatSafePathSegment(key)}`;
    if (key === 'usesCleartextTraffic' && coerceEasBoolean(value) === true) {
      violations.push(`Cleartext traffic flag forbidden at ${currentPath}`);
    } else if (key === 'networkSecurityConfig' && value !== undefined) {
      violations.push(`Static networkSecurityConfig forbidden at ${currentPath}`);
    } else if (key === 'NSAllowsArbitraryLoads' && coerceEasBoolean(value) === true) {
      violations.push(`ATS NSAllowsArbitraryLoads forbidden at ${currentPath}`);
    } else if (key === 'NSAllowsArbitraryLoadsInWebContent' && coerceEasBoolean(value) === true) {
      violations.push(`ATS NSAllowsArbitraryLoadsInWebContent forbidden at ${currentPath}`);
    } else if (key === 'NSAllowsArbitraryLoadsForMedia' && coerceEasBoolean(value) === true) {
      violations.push(`ATS NSAllowsArbitraryLoadsForMedia forbidden at ${currentPath}`);
    } else if (key === 'NSAllowsLocalNetworking' && coerceEasBoolean(value) === true) {
      violations.push(`ATS NSAllowsLocalNetworking forbidden at ${currentPath}`);
    } else if (key === 'NSExceptionAllowsInsecureHTTPLoads' && coerceEasBoolean(value) === true) {
      violations.push(`ATS NSExceptionAllowsInsecureHTTPLoads forbidden at ${currentPath}`);
    } else if (
      key === 'NSThirdPartyExceptionAllowsInsecureHTTPLoads' &&
      coerceEasBoolean(value) === true
    ) {
      violations.push(`ATS NSThirdPartyExceptionAllowsInsecureHTTPLoads forbidden at ${currentPath}`);
    } else if (key === 'NSExceptionDomains' && value !== undefined) {
      violations.push(`Static ATS NSExceptionDomains forbidden at ${currentPath}`);
    } else if (isPlainObject(value) || Array.isArray(value)) {
      inspectTransportSecurityOptions(value, currentPath, violations);
    }
  }
}

export function validatePluginConfigs(plugins, pathPrefix, violations) {
  if (!Array.isArray(plugins)) {
    return;
  }
  for (let i = 0; i < plugins.length; i += 1) {
    const entry = plugins[i];
    if (Array.isArray(entry)) {
      for (let j = 1; j < entry.length; j += 1) {
        inspectTransportSecurityOptions(entry[j], `${pathPrefix}[${i}][${j}]`, violations);
      }
    }
  }
}

export function validateStaticExpoConfigObject(expoConfig, configPrefix, violations) {
  if (!isPlainObject(expoConfig)) {
    violations.push(`${configPrefix} must define a JSON object`);
    return;
  }

  const expo = isPlainObject(expoConfig.expo) ? expoConfig.expo : expoConfig;
  if (isPlainObject(expo.android)) {
    inspectTransportSecurityOptions(expo.android, `${configPrefix}.expo.android`, violations);
  }

  if (isPlainObject(expo.ios) && isPlainObject(expo.ios.infoPlist)) {
    const ats = expo.ios.infoPlist.NSAppTransportSecurity;
    if (isPlainObject(ats)) {
      inspectTransportSecurityOptions(
        ats,
        `${configPrefix}.expo.ios.infoPlist.NSAppTransportSecurity`,
        violations,
      );
    } else if (ats !== undefined) {
      violations.push(
        `Invalid NSAppTransportSecurity type at ${configPrefix}.expo.ios.infoPlist.NSAppTransportSecurity`,
      );
    }
  }

  validatePluginConfigs(expo.plugins, `${configPrefix}.expo.plugins`, violations);

  const cleartextPaths = [];
  collectCleartextPaths(expoConfig, configPrefix, cleartextPaths);
  for (const hitPath of cleartextPaths) {
    violations.push(`Cleartext HTTP URL or legacy OPS host forbidden at ${hitPath}`);
  }
}

export function validateResolvedExpoIntrospectConfig(introspectConfig, targetLabel) {
  const violations = [];
  const prefix = `expo(${targetLabel})`;

  if (!isPlainObject(introspectConfig)) {
    violations.push(`${prefix} resolved config must be a JSON object`);
    return violations;
  }

  if (isPlainObject(introspectConfig.android)) {
    inspectTransportSecurityOptions(introspectConfig.android, `${prefix}.android`, violations);
  }
  if (isPlainObject(introspectConfig.ios?.infoPlist)) {
    inspectTransportSecurityOptions(
      introspectConfig.ios.infoPlist,
      `${prefix}.ios.infoPlist`,
      violations,
    );
  }
  validatePluginConfigs(introspectConfig.plugins, `${prefix}.plugins`, violations);

  const userSurface = {
    name: introspectConfig.name,
    slug: introspectConfig.slug,
    scheme: introspectConfig.scheme,
    extra: introspectConfig.extra,
    ios: introspectConfig.ios,
    android: introspectConfig.android,
    plugins: introspectConfig.plugins,
    updates: introspectConfig.updates,
    web: introspectConfig.web,
  };
  const userCleartextPaths = [];
  collectCleartextPaths(userSurface, prefix, userCleartextPaths);
  for (const hitPath of userCleartextPaths) {
    violations.push(`Cleartext HTTP URL or legacy OPS host forbidden at ${hitPath}`);
  }

  const modResults = introspectConfig._internal?.modResults ?? introspectConfig.modResults;
  if (!isPlainObject(modResults)) {
    violations.push(`${prefix} missing introspected native modResults`);
    return violations;
  }

function collectXmlnsBindings(attrs, parentBindings = new Map()) {
  const bindings = new Map(parentBindings);
  if (!isPlainObject(attrs)) {
    return bindings;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (key.startsWith('xmlns:') && typeof val === 'string') {
      bindings.set(key.slice('xmlns:'.length), val);
    }
  }
  return bindings;
}

  const androidManifest = modResults.android?.manifest;
  const applications = androidManifest?.manifest?.application;
  if (!Array.isArray(applications) || applications.length === 0) {
    violations.push(`${prefix} missing introspected AndroidManifest application entry`);
  } else {
    const rootBindings = collectXmlnsBindings(androidManifest?.manifest?.['$']);
    for (let i = 0; i < applications.length; i += 1) {
      const attrs = applications[i]?.['$'];
      const appBindings = collectXmlnsBindings(attrs, rootBindings);
      let hasValidExplicitFalse = false;
      let hasNonFalseAndroidCleartext = false;
      let hasNetworkSecurityConfig = false;

      for (const [attrKey, attrVal] of Object.entries(isPlainObject(attrs) ? attrs : {})) {
        if (attrKey === 'xmlns' || attrKey.startsWith('xmlns:')) {
          continue;
        }
        const colonIdx = attrKey.indexOf(':');
        const attrPrefix = colonIdx === -1 ? '' : attrKey.slice(0, colonIdx);
        const localName = colonIdx === -1 ? attrKey : attrKey.slice(colonIdx + 1);
        const nsUri = attrPrefix ? (appBindings.get(attrPrefix) ?? null) : null;

        if (nsUri === ANDROID_XML_NS && localName === 'usesCleartextTraffic') {
          if (attrVal === 'false') {
            hasValidExplicitFalse = true;
          } else {
            hasNonFalseAndroidCleartext = true;
          }
        } else if (
          (nsUri === ANDROID_XML_NS || nsUri === null) &&
          localName.toLowerCase() === 'usescleartexttraffic' &&
          attrVal !== 'false'
        ) {
          hasNonFalseAndroidCleartext = true;
        }

        if (
          (nsUri === ANDROID_XML_NS || nsUri === null) &&
          localName.toLowerCase() === 'networksecurityconfig'
        ) {
          hasNetworkSecurityConfig = true;
        }
      }

      if (hasNonFalseAndroidCleartext || !hasValidExplicitFalse) {
        violations.push(
          `Explicit android:usesCleartextTraffic="false" required at ${prefix}.androidManifest.application[${i}].android:usesCleartextTraffic`,
        );
      }
      if (hasNetworkSecurityConfig) {
        violations.push(
          `Static networkSecurityConfig forbidden at ${prefix}.androidManifest.application[${i}].android:networkSecurityConfig`,
        );
      }
    }

    const manifestPaths = [];
    collectCleartextPaths(androidManifest, `${prefix}.androidManifest`, manifestPaths, {
      allowXmlns: true,
    });
    for (const hitPath of manifestPaths) {
      violations.push(`Cleartext HTTP URL or legacy OPS host forbidden at ${hitPath}`);
    }
  }

  const gradleProps = modResults.android?.gradleProperties;
  if (gradleProps !== undefined) {
    const gradlePaths = [];
    collectCleartextPaths(gradleProps, `${prefix}.gradleProperties`, gradlePaths);
    for (const hitPath of gradlePaths) {
      violations.push(`Cleartext HTTP URL or legacy OPS host forbidden at ${hitPath}`);
    }
  }

  const iosInfoPlist = modResults.ios?.infoPlist;
  if (!isPlainObject(iosInfoPlist)) {
    violations.push(`${prefix} missing introspected iOS Info.plist`);
  } else {
    if (iosInfoPlist.NSAppTransportSecurity !== undefined) {
      if (!isPlainObject(iosInfoPlist.NSAppTransportSecurity)) {
        violations.push(
          `Invalid NSAppTransportSecurity structure at ${prefix}.iosInfoPlist.NSAppTransportSecurity`,
        );
      } else {
        inspectTransportSecurityOptions(
          iosInfoPlist.NSAppTransportSecurity,
          `${prefix}.iosInfoPlist.NSAppTransportSecurity`,
          violations,
        );
      }
    }

    const plistPaths = [];
    collectCleartextPaths(iosInfoPlist, `${prefix}.iosInfoPlist`, plistPaths);
    for (const hitPath of plistPaths) {
      violations.push(`Cleartext HTTP URL or legacy OPS host forbidden at ${hitPath}`);
    }
  }

  return violations;
}

function validateEasSubmitExtends(submitSection, violations) {
  const failedProfiles = new Set();
  if (!isPlainObject(submitSection)) {
    return failedProfiles;
  }

  for (const [profileName, profile] of Object.entries(submitSection)) {
    if (!isPlainObject(profile) || profile.extends === undefined) {
      continue;
    }

    const profilePath = `apps/mobile/eas.json.submit.${formatSafeEasProfileLabel(profileName)}`;
    if (
      typeof profile.extends !== 'string' ||
      profile.extends.trim().length === 0 ||
      !Object.hasOwn(submitSection, profile.extends)
    ) {
      violations.push(`${profilePath}.extends references an undefined submit profile`);
      failedProfiles.add(profileName);
      continue;
    }

    const seen = new Set([profileName]);
    let cursor = profile.extends;
    let depth = 1;
    while (cursor) {
      if (!Object.hasOwn(submitSection, cursor)) {
        violations.push(`${profilePath}.extends references an undefined submit profile`);
        failedProfiles.add(profileName);
        break;
      }
      if (depth >= MAX_EAS_EXTENDS_DEPTH) {
        violations.push(`${profilePath} exceeds EAS maximum extends depth (${MAX_EAS_EXTENDS_DEPTH})`);
        failedProfiles.add(profileName);
        break;
      }
      if (seen.has(cursor)) {
        violations.push(`${profilePath} contains a cyclic "extends" chain`);
        failedProfiles.add(profileName);
        break;
      }
      seen.add(cursor);
      const parent = submitSection[cursor];
      cursor =
        isPlainObject(parent) && typeof parent.extends === 'string' ? parent.extends : null;
      depth += 1;
    }
  }

  return failedProfiles;
}

function clonePlain(obj) {
  return isPlainObject(obj) ? { ...obj } : {};
}

function mergeEnv(baseEnv, overrideEnv) {
  return { ...clonePlain(baseEnv), ...clonePlain(overrideEnv) };
}

function mergePlatformSection(baseSection, overrideSection) {
  const merged = {
    ...clonePlain(baseSection),
    ...clonePlain(overrideSection),
  };
  if (baseSection?.env !== undefined || overrideSection?.env !== undefined) {
    merged.env = mergeEnv(baseSection?.env, overrideSection?.env);
  }
  return merged;
}

function resolveEasProfile(
  buildProfiles,
  profileName,
  violations,
  visited = new Set(),
  rootProfileName = profileName,
) {
  if (visited.size >= MAX_EAS_EXTENDS_DEPTH) {
    violations.push(
      `apps/mobile/eas.json.build.${formatSafeEasProfileLabel(rootProfileName)} exceeds EAS maximum extends depth (${MAX_EAS_EXTENDS_DEPTH})`,
    );
    return null;
  }

  if (visited.has(profileName)) {
    violations.push(
      `apps/mobile/eas.json.build.${formatSafeEasProfileLabel(rootProfileName)} contains a cyclic "extends" chain`,
    );
    return null;
  }

  const rawProfile = buildProfiles[profileName];
  if (!isPlainObject(rawProfile)) {
    return null;
  }

  let baseResolved = { common: {}, android: {}, ios: {} };
  if (rawProfile.extends !== undefined) {
    if (typeof rawProfile.extends !== 'string' || rawProfile.extends.trim().length === 0) {
      return null;
    }
    const parentName = rawProfile.extends;
    if (!Object.hasOwn(buildProfiles, parentName)) {
      violations.push(
        `apps/mobile/eas.json.build.${formatSafeEasProfileLabel(profileName)}.extends references an undefined build profile`,
      );
      return null;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(profileName);
    const parentResolved = resolveEasProfile(
      buildProfiles,
      parentName,
      violations,
      nextVisited,
      rootProfileName,
    );
    if (!parentResolved) {
      return null;
    }
    baseResolved = parentResolved;
  }

  const {
    extends: _ignoredExtends,
    android: rawAndroid,
    ios: rawIos,
    env: rawEnv,
    ...commonRest
  } = rawProfile;
  void _ignoredExtends;

  const common = {
    ...baseResolved.common,
    ...commonRest,
  };
  if (baseResolved.common.env !== undefined || rawEnv !== undefined) {
    common.env = mergeEnv(baseResolved.common.env, rawEnv);
  }

  const android = mergePlatformSection(baseResolved.android, rawAndroid);
  const ios = mergePlatformSection(baseResolved.ios, rawIos);

  return { common, android, ios };
}

function parseGradleTaskRef(rawToken) {
  if (!rawToken || rawToken.startsWith('-') || rawToken.endsWith(':')) {
    return null;
  }
  const taskName = rawToken.split(':').pop() ?? '';
  return taskName ? { raw: rawToken, taskName } : null;
}

export function parseGradleCommand(gradleCommand) {
  const emptyResult = {
    validSyntax: false,
    selectedTasks: [],
    excludedTasks: [],
    effectiveSelectedTasks: [],
    unsafeOptions: [],
  };
  if (typeof gradleCommand !== 'string') {
    return emptyResult;
  }
  const trimmed = gradleCommand.trim();
  if (!trimmed || /[;&|`$\n\r'"]/.test(trimmed)) {
    return emptyResult;
  }

  let validSyntax = true;
  const selectedTasks = [];
  const excludedTasks = [];
  const unsafeOptions = [];
  const tokens = trimmed.split(/\s+/);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '-x' || token === '--exclude-task') {
      i += 1;
      const parsedEx = parseGradleTaskRef(tokens[i]);
      if (!parsedEx) {
        validSyntax = false;
        continue;
      }
      excludedTasks.push(parsedEx);
      continue;
    }
    if (token.startsWith('--exclude-task=')) {
      const parsedEx = parseGradleTaskRef(token.slice('--exclude-task='.length));
      if (!parsedEx) {
        validSyntax = false;
        continue;
      }
      excludedTasks.push(parsedEx);
      continue;
    }
    if (token.startsWith('-x=')) {
      const parsedEx = parseGradleTaskRef(token.slice('-x='.length));
      if (!parsedEx) {
        validSyntax = false;
        continue;
      }
      excludedTasks.push(parsedEx);
      continue;
    }
    if (token.startsWith('-x') && token.length > 2) {
      const parsedEx = parseGradleTaskRef(token.slice(2));
      if (!parsedEx) {
        validSyntax = false;
        continue;
      }
      excludedTasks.push(parsedEx);
      continue;
    }
    if (token.startsWith('-')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const flagName = token.slice(0, eqIdx);
        const flagVal = token.slice(eqIdx + 1);
        const validator = SAFE_STORE_GRADLE_VALUE_FLAGS.get(flagName);
        if (!validator || !validator(flagVal)) {
          unsafeOptions.push(token);
        }
        continue;
      }
      if (SAFE_STORE_GRADLE_BOOL_FLAGS.has(token)) {
        continue;
      }
      const valueValidator = SAFE_STORE_GRADLE_VALUE_FLAGS.get(token);
      if (valueValidator) {
        i += 1;
        if (i >= tokens.length) {
          validSyntax = false;
        } else if (!valueValidator(tokens[i])) {
          unsafeOptions.push(token);
        }
        continue;
      }
      if (GRADLE_VALUE_FLAGS.has(token)) {
        unsafeOptions.push(token);
        i += 1;
        if (i >= tokens.length) {
          validSyntax = false;
        }
        continue;
      }
      unsafeOptions.push(token);
      continue;
    }

    const parsedTask = parseGradleTaskRef(token);
    if (!parsedTask) {
      validSyntax = false;
      continue;
    }
    selectedTasks.push(parsedTask);
  }

  const effectiveSelectedTasks = selectedTasks.filter(
    (sel) =>
      !excludedTasks.some(
        (ex) =>
          ex.raw === sel.raw ||
          (!ex.raw.includes(':') && ex.taskName === sel.taskName) ||
          (!sel.raw.includes(':') && ex.taskName === sel.taskName),
      ),
  );

  return {
    validSyntax,
    selectedTasks,
    excludedTasks,
    effectiveSelectedTasks,
    unsafeOptions,
  };
}

export function splitGradleWords(name) {
  return String(name ?? '')
    .split(/(?=[A-Z])|_/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

export function isGradleCamelAbbreviation(candidate, target) {
  const candWords = splitGradleWords(candidate);
  const targetWords = splitGradleWords(target);
  if (candWords.length === 0 || candWords.length > targetWords.length) {
    return false;
  }
  for (let i = 0; i < candWords.length; i += 1) {
    if (!targetWords[i]?.startsWith(candWords[i])) {
      return false;
    }
  }
  return true;
}

export function isUnambiguousNonDebugAndroidBuildTask(taskName) {
  const match = ANDROID_EXPLICIT_RELEASE_TASK_PATTERN.exec(String(taskName ?? ''));
  if (!match || !match[1]) {
    return false;
  }
  const variant = `${match[1][0].toLowerCase()}${match[1].slice(1)}`;
  const words = splitGradleWords(variant);
  if (words.length === 0) {
    return false;
  }
  if (words[0] === 'test' || (words[0] === 'android' && words[1] === 'test')) {
    return false;
  }
  const precedingWords = words.slice(0, -1);
  if (precedingWords.some((w) => w.length < 2)) {
    return false;
  }
  return true;
}

export function validateStoreGradleCommand(gradleCommand) {
  const parsed = parseGradleCommand(gradleCommand);
  if (!parsed.validSyntax) {
    return {
      valid: false,
      reason: 'invalid Gradle command syntax or dangling exclusion flag',
      parsed,
    };
  }
  if (parsed.unsafeOptions.length > 0) {
    return {
      valid: false,
      reason: 'disallowed Gradle option in store build command',
      parsed,
    };
  }
  for (const ex of parsed.excludedTasks) {
    if (
      !SAFE_STORE_GRADLE_EXCLUDED_TASKS.has(ex.taskName) &&
      !isUnambiguousNonDebugAndroidBuildTask(ex.taskName)
    ) {
      return {
        valid: false,
        reason: 'must only exclude verified safe tasks in store builds',
        parsed,
      };
    }
  }
  let buildTaskCount = 0;
  for (const task of parsed.effectiveSelectedTasks) {
    if (task.taskName === 'clean') {
      continue;
    }
    if (!isUnambiguousNonDebugAndroidBuildTask(task.taskName)) {
      return {
        valid: false,
        reason: 'selected task is not an unambiguous non-debug Android release build task',
        parsed,
      };
    }
    buildTaskCount += 1;
  }
  if (buildTaskCount === 0) {
    return {
      valid: false,
      reason: 'no non-debug Android build task selected',
      parsed,
    };
  }
  return { valid: true, reason: '', parsed };
}

export function isDebugGradleCommand(gradleCommand) {
  return !validateStoreGradleCommand(gradleCommand).valid;
}

export function isDebugIosBuildConfiguration(buildConfiguration) {
  if (typeof buildConfiguration !== 'string') {
    return true;
  }
  const trimmed = buildConfiguration.trim();
  if (!trimmed) {
    return true;
  }
  return /(?:debug|debugoptimized)$/i.test(trimmed);
}

function isInternalDebugTarget(config, platform) {
  if (platform === 'ios' && config.buildConfiguration !== undefined) {
    return typeof config.buildConfiguration === 'string' &&
      /(?:Debug|DebugOptimized)$/i.test(config.buildConfiguration.trim());
  }
  if (platform === 'android' && config.gradleCommand !== undefined) {
    const parsed = parseGradleCommand(config.gradleCommand);
    const tasks = parsed.effectiveSelectedTasks.filter(task => task.taskName !== 'clean');
    return parsed.validSyntax && parsed.unsafeOptions.length === 0 && tasks.length > 0 &&
      tasks.every(task => /^(?:assemble|bundle)(?:[A-Z][A-Za-z0-9]*)?Debug(?:Optimized)?$/.test(task.taskName));
  }
  return config.developmentClient === true;
}

function validateStoreEasTarget(targetProfile, targetPath, platform, violations) {
  const devClient = coerceEasBoolean(targetProfile.developmentClient);
  if (devClient === true) {
    violations.push(`${targetPath}.developmentClient must not be enabled for store builds`);
  } else if (devClient === 'invalid') {
    violations.push(`${targetPath}.developmentClient must be a boolean`);
  }

  if (targetProfile.environment !== 'production') {
    violations.push(
      `${targetPath}.environment must be set to "production" for store builds`,
    );
  }

  if (platform === 'android' && targetProfile.gradleCommand !== undefined) {
    if (!validateStoreGradleCommand(targetProfile.gradleCommand).valid) {
      violations.push(
        `${targetPath}.gradleCommand must unambiguously select non-debug Android build task(s)`,
      );
    }
  }

  if (platform === 'ios') {
    if (targetProfile.buildConfiguration !== undefined) {
      if (isDebugIosBuildConfiguration(targetProfile.buildConfiguration)) {
        violations.push(
          `${targetPath}.buildConfiguration must not select a debug configuration`,
        );
      }
    }

    const simulator = coerceEasBoolean(targetProfile.simulator);
    if (simulator === true) {
      violations.push(`${targetPath}.simulator must not be enabled for store builds`);
    } else if (simulator === 'invalid') {
      violations.push(`${targetPath}.simulator must be a boolean`);
    }
  }

}

function validateReleaseEnv(targetProfile, targetPath, violations) {
  if (targetProfile.env !== undefined) {
    if (!isPlainObject(targetProfile.env)) {
      violations.push(`${targetPath}.env must be an object when present`);
    } else {
      for (const [key, rawValue] of Object.entries(targetProfile.env)) {
        const normalizedValue =
          typeof rawValue === 'boolean' || typeof rawValue === 'number'
            ? String(rawValue)
            : typeof rawValue === 'string'
              ? rawValue.trim()
              : '';

        if (
          FORBIDDEN_PROD_ENV_KEY_PATTERN.test(key) &&
          TRUTHY_ENV_VALUES.has(normalizedValue.toLowerCase())
        ) {
          violations.push(`${targetPath}.env.<redacted-key> must not be enabled for release builds`);
        }

        if (typeof rawValue === 'string' && containsCleartextOrLegacyOps(rawValue)) {
          violations.push(
            `Cleartext HTTP URL or legacy OPS host forbidden at ${targetPath}.env.<redacted-key>`,
          );
        }
      }
    }
  }
}

export function evaluateEasConfig(easJson) {
  const violations = [];
  const releaseTargets = [];
  const resolvedProfiles = new Map();

  if (!isPlainObject(easJson)) {
    violations.push('apps/mobile/eas.json must be a JSON object');
    return { violations, releaseTargets, resolvedProfiles };
  }

  const { error: schemaError } = EasJsonSchema.validate(easJson, {
    allowUnknown: false,
    abortEarly: false,
    convert: true,
    noDefaults: true,
  });
  if (schemaError) {
    for (const detail of schemaError.details) {
      const fieldPath = formatSafeEasPath(detail.path);
      violations.push(
        `apps/mobile/eas.json${fieldPath} failed EAS schema validation (${detail.type})`,
      );
    }
  }

  const failedSubmitProfiles = validateEasSubmitExtends(easJson.submit, violations);

  if (!isPlainObject(easJson.build)) {
    violations.push('apps/mobile/eas.json must define a top-level "build" object');
    return { violations, releaseTargets, resolvedProfiles };
  }

  if (!Object.hasOwn(easJson.build, 'production')) {
    violations.push('apps/mobile/eas.json must define build.production');
  }

  for (const profileName of Object.keys(easJson.build)) {
    const resolved = resolveEasProfile(easJson.build, profileName, violations);
    if (!resolved) {
      continue;
    }

    const androidConfig = {
      ...resolved.common,
      ...resolved.android,
      ...(resolved.common.env !== undefined || resolved.android.env !== undefined
        ? { env: mergeEnv(resolved.common.env, resolved.android.env) }
        : {}),
    };
    const iosConfig = {
      ...resolved.common,
      ...resolved.ios,
      ...(resolved.common.env !== undefined || resolved.ios.env !== undefined
        ? { env: mergeEnv(resolved.common.env, resolved.ios.env) }
        : {}),
    };

    resolvedProfiles.set(profileName, { android: androidConfig, ios: iosConfig });

    for (const [platform, config] of [
      ['android', androidConfig],
      ['ios', iosConfig],
    ]) {
      const targetPath = `apps/mobile/eas.json.build.${formatSafeEasProfileLabel(profileName)}.${platform}`;
      if (!schemaError) {
        try {
          resolveBuildProfile({ easJson, platform, profileName });
        } catch {
          violations.push(
            `${targetPath} failed official EAS build profile resolution`,
          );
        }
      }
      const dist = config.distribution;
      if (config.config !== undefined) {
        violations.push(`${targetPath}.config selects a custom EAS workflow whose release checks cannot be verified`);
      }

      if (dist === 'internal') {
        if (profileName === 'production') {
          violations.push(`${targetPath}.distribution must be "store" for production`);
        }
        if (isInternalDebugTarget(config, platform)) continue;
      } else {
        validateStoreEasTarget(config, targetPath, platform, violations);
      }

      if (dist !== 'internal' && dist !== undefined && dist !== 'store') {
        violations.push(`${targetPath}.distribution must be "store" or "internal"`);
      }

      validateReleaseEnv(config, targetPath, violations);
      releaseTargets.push({
        profileName,
        platform,
        env: isPlainObject(config.env) ? config.env : {},
        ...(platform === 'android' && typeof config.gradleCommand === 'string'
          ? { gradleCommand: config.gradleCommand }
          : {}),
      });
    }
  }

  if (!schemaError && isPlainObject(easJson.submit)) {
    for (const profileName of Object.keys(easJson.submit)) {
      if (failedSubmitProfiles.has(profileName)) {
        continue;
      }
      for (const platform of ['android', 'ios']) {
        try {
          resolveSubmitProfile({ easJson, platform, profileName });
        } catch {
          violations.push(
            `apps/mobile/eas.json.submit.${formatSafeEasProfileLabel(profileName)}.${platform} failed official EAS submit profile resolution`,
          );
        }
      }
    }
  }

  return { violations, releaseTargets, resolvedProfiles };
}

export function validateMobileReleaseConfig(appJson, easJson) {
  const violations = [];

  if (!isPlainObject(appJson) || !isPlainObject(appJson.expo)) {
    violations.push('apps/mobile/app.json must define a top-level "expo" object');
  } else {
    validateStaticExpoConfigObject(appJson, 'apps/mobile/app.json', violations);
  }

  const easEval = evaluateEasConfig(easJson);
  violations.push(...easEval.violations);

  return violations;
}

export function validateRootConfig(rootPackageJson) {
  const violations = [];

  if (!isPlainObject(rootPackageJson)) {
    violations.push('package.json must be a JSON object');
    return violations;
  }

  if (typeof rootPackageJson.packageManager !== 'string') {
    violations.push('package.json must strictly pin "packageManager" to a pnpm@x.y.z version');
  } else {
    const pmMatch = PACKAGE_MANAGER_PATTERN.exec(rootPackageJson.packageManager);
    const versionPart = pmMatch?.[1];
    if (!pmMatch || !versionPart || semver.valid(versionPart) !== versionPart) {
      violations.push('package.json must strictly pin "packageManager" to a valid pnpm@x.y.z version');
    }
  }

  if (!isPlainObject(rootPackageJson.engines)) {
    violations.push('package.json must define "engines"');
  } else {
    if (!isValidSemverRange(rootPackageJson.engines.node)) {
      violations.push('package.json must define a valid semver range for "engines.node"');
    }
    if (!isValidSemverRange(rootPackageJson.engines.pnpm)) {
      violations.push('package.json must define a valid semver range for "engines.pnpm"');
    }
  }

  return violations;
}

export function readJsonFile(filePath, relativeLabel) {
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new SafeHygieneError(`Failed to read JSON file: ${relativeLabel}`);
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new SafeHygieneError(`Failed to parse JSON file: ${relativeLabel}`);
  }
}

function loadStaticMobileConfig(mobileDir) {
  const appConfigJsonPath = path.join(mobileDir, 'app.config.json');
  if (fs.existsSync(appConfigJsonPath)) {
    return {
      label: 'apps/mobile/app.config.json',
      data: readJsonFile(appConfigJsonPath, 'apps/mobile/app.config.json'),
    };
  }
  const appJsonPath = path.join(mobileDir, 'app.json');
  if (fs.existsSync(appJsonPath)) {
    return {
      label: 'apps/mobile/app.json',
      data: readJsonFile(appJsonPath, 'apps/mobile/app.json'),
    };
  }
  return null;
}

function runExpoIntrospect(mobileDir, target) {
  let expoCliPath;
  try {
    expoCliPath = require.resolve('expo/bin/cli', { paths: [mobileDir] });
  } catch {
    throw new SafeHygieneError('Unable to locate Expo CLI in apps/mobile');
  }

  const stringifiedEnv = {};
  for (const [key, value] of Object.entries(target.env ?? {})) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      stringifiedEnv[key] = String(value);
    }
  }

  let stdout;
  try {
    stdout = execFileSync(process.execPath, [expoCliPath, 'config', '--type', 'introspect', '--json'], {
      cwd: mobileDir,
      env: {
        ...process.env,
        NODE_ENV: target.nodeEnv ?? 'production',
        EAS_BUILD: 'true',
        EAS_BUILD_PROFILE: target.profileName,
        EAS_BUILD_PLATFORM: target.platform,
        ...stringifiedEnv,
      },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    const safeLabel = `${formatSafeEasProfileLabel(target.profileName)}.${target.platform}`;
    throw new SafeHygieneError(
      `Failed to resolve Expo introspect config for ${safeLabel}`,
    );
  }

  try {
    return JSON.parse(stdout);
  } catch {
    const safeLabel = `${formatSafeEasProfileLabel(target.profileName)}.${target.platform}`;
    throw new SafeHygieneError(
      `Failed to parse Expo introspect JSON for ${safeLabel}`,
    );
  }
}

const EXPECTED_MOBILE_EAS_HOOK_PATTERN =
  /^[ \t]*node[ \t]+(?:\.\.\/){2}scripts\/check-mobile-native-release\.mjs[ \t]+--eas-hook[ \t]*$/;

export function validateMobileEasHook(mobilePackageJson, violations) {
  const hook = mobilePackageJson?.scripts?.['eas-build-post-install'];
  if (typeof hook !== 'string' || !EXPECTED_MOBILE_EAS_HOOK_PATTERN.test(hook)) {
    violations.push(
      'apps/mobile/package.json must define "scripts.eas-build-post-install" invoking check-mobile-native-release.mjs --eas-hook',
    );
  }
}

export function listRepositoryFiles(repoRoot) {
  let output;
  try {
    output = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch {
    throw new SafeHygieneError('Failed to list repository files via git ls-files');
  }
  return [...new Set(output.split('\0').filter((entry) => entry.length > 0))];
}

export async function runHygieneCheck(repoRoot, options = {}) {
  const repositoryFiles = listRepositoryFiles(repoRoot);

  const rootPackageJson = readJsonFile(path.join(repoRoot, 'package.json'), 'package.json');
  const sdkPackageJson = readJsonFile(
    path.join(repoRoot, 'packages', 'parking-sdk', 'package.json'),
    'packages/parking-sdk/package.json',
  );
  const mobileDir = path.join(repoRoot, 'apps', 'mobile');
  const mobilePackageJson = readJsonFile(
    path.join(mobileDir, 'package.json'),
    'apps/mobile/package.json',
  );
  const staticMobile = loadStaticMobileConfig(mobileDir);
  const easJson = readJsonFile(path.join(mobileDir, 'eas.json'), 'apps/mobile/eas.json');

  const eslintViolations = await validateParkingSdkEslintBoundary(repoRoot);

  const violations = [
    ...findForbiddenTrackedFiles(repositoryFiles),
    ...validateParkingSdkManifest(sdkPackageJson),
    ...eslintViolations,
    ...validateRootConfig(rootPackageJson),
  ];

  validateMobileEasHook(mobilePackageJson, violations);

  if (staticMobile) {
    validateStaticExpoConfigObject(staticMobile.data, staticMobile.label, violations);
  }

  const easEval = evaluateEasConfig(easJson);
  violations.push(...easEval.violations);

  const introspectFn = options.introspectExpo ?? runExpoIntrospect;
  for (const target of easEval.releaseTargets) {
    const resolved = introspectFn(mobileDir, { ...target, nodeEnv: 'production' });
    violations.push(
      ...validateResolvedExpoIntrospectConfig(
        resolved,
        `${formatSafeEasProfileLabel(target.profileName)}.${target.platform}`,
      ),
    );
  }

  const devIos = easEval.resolvedProfiles.get('development')?.ios;
  if (devIos) {
    const devResolved = introspectFn(mobileDir, {
      profileName: 'development',
      platform: 'ios',
      env: isPlainObject(devIos.env) ? devIos.env : {},
      nodeEnv: 'development',
    });
    const devAts =
      devResolved?._internal?.modResults?.ios?.infoPlist?.NSAppTransportSecurity ??
      devResolved?.ios?.infoPlist?.NSAppTransportSecurity;
    if (!isPlainObject(devAts) || devAts.NSAllowsArbitraryLoads !== false) {
      violations.push(
        'expo(development.ios) must keep shared Info.plist NSAllowsArbitraryLoads=false and scope local networking strictly to Debug Xcode builds',
      );
    }
    const devAtsViolations = [];
    inspectTransportSecurityOptions(
      devAts,
      'expo(development.ios).iosInfoPlist.NSAppTransportSecurity',
      devAtsViolations,
    );
    violations.push(...devAtsViolations);
  }

  return {
    checkedFileCount: repositoryFiles.length,
    violations,
  };
}

async function main() {
  const repoRoot = process.cwd();
  const { checkedFileCount, violations } = await runHygieneCheck(repoRoot);

  if (violations.length > 0) {
    console.error(`Repository hygiene check failed with ${violations.length} violation(s):`);
    for (const violation of violations) {
      console.error(`- ${violation}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Repository hygiene check passed (${checkedFileCount} repository files verified).`);
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    const message =
      error instanceof SafeHygieneError
        ? error.message
        : 'Repository hygiene check failed with an unexpected error.';
    console.error(message);
    process.exitCode = 1;
  });
}
