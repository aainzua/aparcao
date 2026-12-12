import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import {
  SafeHygieneError,
  evaluateEasConfig,
  findForbiddenTrackedFiles,
  isValidSemverRange,
  listRepositoryFiles,
  readJsonFile,
  runHygieneCheck,
  validateMobileEasHook,
  validateMobileReleaseConfig,
  validateParkingSdkEslintBoundary,
  validateParkingSdkManifest,
  validateResolvedExpoIntrospectConfig,
  validateRootConfig,
  validateStoreGradleCommand,
} from './check-repo-hygiene.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('findForbiddenTrackedFiles', () => {
  it('accepts clean workspace files and .env example templates', () => {
    const violations = findForbiddenTrackedFiles([
      'package.json',
      '.env.example',
      '.env.ci.example',
      'apps/mobile/.env.example',
      'packages/parking-sdk/src/index.ts',
      'packages/parking-sdk/src/build/helper.ts',
      'packages/parking-sdk/src/dist/helper.ts',
      'packages/parking-sdk/src/coverage/helper.ts',
      'research/zaragoza/HANDOFF.md',
    ]);
    assert.deepEqual(violations, []);
  });

  it('rejects binaries (including dotfiles), nested reference folders, SDK JS files, env secrets, caches and OS junk', () => {
    const badFiles = [
      'apps/mobile/dist/app-release.apk',
      '.apk',
      'certs/.pem',
      'apps/mobile/build/app.aab',
      'apps/mobile/Aparcao.ipa',
      'certs/release.keystore',
      'certs/private.key',
      '.env',
      '.env.local',
      'apps/mobile/.env.production',
      'zaragoza_doc/notes.txt',
      'docs/zaragoza_doc/notes.txt',
      'Viabilidad de Aparcao.html',
      'archive/Viabilidad de Aparcao_files/style.css',
      'node_modules/pkg/index.js',
      'apps/mobile/.expo/types.d.ts',
      'apps/mobile/android/app/build.gradle',
      'packages/parking-sdk/src/escape.mjs',
      'packages/parking-sdk/tsconfig.tsbuildinfo',
      'packages/parking-sdk/dist/index.js',
      'packages/parking-sdk/build/index.ts',
      'packages/parking-sdk/coverage/index.html',
      '.DS_Store',
    ];

    const violations = findForbiddenTrackedFiles(badFiles);
    assert.equal(violations.length, badFiles.length);

    const pathSecret = 'CRED_SECRET_PATH_99';
    const secretPathViolations = findForbiddenTrackedFiles([
      `.env.${pathSecret}`,
      `certs/${pathSecret}.pem`,
      `apps/mobile/${pathSecret}.keystore`,
    ]);
    assert.equal(secretPathViolations.length, 3);
    for (const v of secretPathViolations) {
      assert.ok(v.includes('<redacted-path>'), 'expected redacted path placeholder');
      assert.ok(!v.includes(pathSecret), 'forbidden file violation leaked filename');
    }
  });
});

describe('validateParkingSdkManifest & ESLint boundary', () => {
  it('accepts a clean SDK manifest', () => {
    const violations = validateParkingSdkManifest({
      name: '@aparcao/parking-sdk',
      dependencies: { zod: '^4.6.7' },
      devDependencies: { typescript: '~6.0.3', vitest: '^5.1.2' },
    });
    assert.deepEqual(violations, []);
  });

  it('flags forbidden packages, pnpm aliases, and relative/path workspace dependencies', () => {
    const violations = validateParkingSdkManifest({
      dependencies: {
        react: '19.3.0',
        'aliased-expo': 'npm:expo@^58.0.0',
        'aliased-icons': 'npm:@expo/vector-icons@^1.0.0',
      },
      peerDependencies: {
        'react-native': '0.88.1',
        'rn-alias': 'npm:react-native@0.88.1',
      },
      optionalDependencies: {
        'expo-sqlite': '~58.0.18',
        'rel-ws-rn': 'workspace:../sdk-react-native',
      },
      devDependencies: {
        '@expo/vector-icons': '^1.0.0',
        'rn-adapter': 'workspace:@aparcao/sdk-react-native@*',
        'rel-ws-ui': 'workspace:../../packages/ui',
        'local-ui': 'file:../ui',
      },
    });
    assert.equal(violations.length, 11);
  });

  it('rejects subpath imports aliases and redacts forbidden manifest names and alias targets', () => {
    const depSecret = '@expo/SECRET_DEP_77';
    const aliasKeySecret = 'SECRET_ALIAS_KEY_77';
    const targetSecret = '@expo/SECRET_TARGET_77';
    const wsTargetSecret = '@aparcao/SECRET_WS_77';
    const violations = validateParkingSdkManifest({
      imports: {
        '#platform': 'react',
      },
      dependencies: {
        [depSecret]: '^1.0.0',
        [aliasKeySecret]: `npm:${targetSecret}@^1.0.0`,
        [`${aliasKeySecret}-ws`]: `workspace:${wsTargetSecret}@*`,
      },
    });
    assert.equal(violations.length, 4);
    assert.ok(violations.some((v) => v.includes('subpath "imports" aliases')));
    assert.equal(violations.filter((v) => v.includes('<redacted-package>')).length, 3);
    for (const v of violations) {
      assert.ok(!v.includes('SECRET_DEP_77'), 'SDK manifest diagnostic leaked dependency name');
      assert.ok(!v.includes(aliasKeySecret), 'SDK manifest diagnostic leaked alias key');
      assert.ok(!v.includes('SECRET_TARGET_77'), 'SDK manifest diagnostic leaked alias target');
      assert.ok(!v.includes('SECRET_WS_77'), 'SDK manifest diagnostic leaked workspace target');
    }
  });

  it('enforces resolved ESLint boundary across TS and JS/MJS/CJS probes', async () => {
    const cleanViolations = await validateParkingSdkEslintBoundary(REPO_ROOT);
    assert.deepEqual(cleanViolations, []);

    const disabledEslint = new ESLint({
      cwd: REPO_ROOT,
      overrideConfig: {
        files: ['packages/parking-sdk/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
        rules: {
          'aparcao/sdk-import-boundary': 'off',
        },
      },
    });
    const disabledViolations = await validateParkingSdkEslintBoundary(REPO_ROOT, {
      eslint: disabledEslint,
    });
    assert.ok(disabledViolations.length >= 28);

    const liveEslint = new ESLint({ cwd: REPO_ROOT });
    const nestedBuildResults = await liveEslint.lintText(
      "import React from 'react';\nexport const probe = React;\n",
      {
        filePath: path.join(REPO_ROOT, 'packages', 'parking-sdk', 'src', 'build', '__probe__.ts'),
      },
    );
    const nestedDistResults = await liveEslint.lintText(
      "import React from 'react';\nexport const probe = React;\n",
      {
        filePath: path.join(REPO_ROOT, 'packages', 'parking-sdk', 'src', 'dist', '__probe__.ts'),
      },
    );
    assert.ok(
      (nestedBuildResults[0]?.messages ?? []).some(
        (m) => m.severity === 2 && m.ruleId === 'aparcao/sdk-import-boundary',
      ),
    );
    assert.ok(
      (nestedDistResults[0]?.messages ?? []).some(
        (m) => m.severity === 2 && m.ruleId === 'aparcao/sdk-import-boundary',
      ),
    );

    const importSecret = 'SECRET_IMPORT_77';
    const aliasSecret = 'SECRET_ALIAS_77';
    const dirSecret = 'SECRET_DIR_77';
    const leakedSpecResults = await liveEslint.lintText(
      [
        `import x from '@expo/${importSecret}';`,
        `import y from '#${aliasSecret}';`,
        `import z from '../../${dirSecret}/mod';`,
        'export const probe = [x, y, z];',
      ].join('\n'),
      {
        filePath: path.join(REPO_ROOT, 'packages', 'parking-sdk', 'src', '__redact_probe__.ts'),
      },
    );
    const leakedMessages = (leakedSpecResults[0]?.messages ?? []).filter(
      (m) => m.severity === 2 && m.ruleId === 'aparcao/sdk-import-boundary',
    );
    assert.equal(leakedMessages.length, 3);
    for (const msg of leakedMessages) {
      assert.ok(!msg.message.includes(importSecret), 'ESLint leaked secret package name');
      assert.ok(!msg.message.includes(aliasSecret), 'ESLint leaked secret alias name');
      assert.ok(!msg.message.includes(dirSecret), 'ESLint leaked secret directory name');
    }
  });
});

describe('validateMobileReleaseConfig & resolved Expo/EAS checks', () => {
  const cleanAppJson = {
    expo: {
      name: 'Aparcao',
      android: { package: 'es.aparcao.app' },
      ios: {
        bundleIdentifier: 'es.aparcao.app',
        infoPlist: {
          NSAppTransportSecurity: {
            NSAllowsArbitraryLoads: false,
          },
        },
      },
      plugins: ['expo-router', ['expo-sqlite', {}]],
    },
  };
  const cleanEasJson = {
    build: {
      base: {
        distribution: 'internal',
        env: { EXPO_PUBLIC_APP_ENV: 'production' },
      },
      development: {
        distribution: 'internal',
        developmentClient: true,
        env: { EXPO_PUBLIC_ENABLE_ZARAGOZA_OPS: 'true' },
      },
      production: {
        extends: 'base',
        distribution: 'store',
        environment: 'production',
        android: { gradleCommand: ':app:bundleRelease' },
        ios: { buildConfiguration: 'Release' },
      },
    },
    submit: {
      production: {},
    },
  };

  it('accepts clean base-inherited store config even when internal development profile enables dev flags', () => {
    assert.deepEqual(validateMobileReleaseConfig(cleanAppJson, cleanEasJson), []);
  });

  it('checks internal release variants while allowing internal debug variants', () => {
    const env = { EXPO_PUBLIC_ENABLE_DEV_PROVIDER: 'true' };
    const build = {
      ...cleanEasJson.build,
      preview: { distribution: 'internal', env },
      mixed: { extends: 'development', ios: { buildConfiguration: 'Release' } },
      debug: { extends: 'preview', ios: { buildConfiguration: 'Debug' }, android: { gradleCommand: ':app:assembleDebug' } },
    };
    const { violations, releaseTargets } = evaluateEasConfig({ ...cleanEasJson, build });
    assert.equal(violations.length, 3);
    assert.ok(violations.every(v => v.includes('env.<redacted-key>')));
    assert.deepEqual(releaseTargets.filter(t => ['preview', 'mixed', 'debug'].includes(t.profileName))
      .map(t => [t.profileName, t.platform]), [['preview', 'android'], ['preview', 'ios'], ['mixed', 'ios']]);
  });

  it('flags cleartext, NSAllowsLocalNetworking, NSAllowsArbitraryLoadsForMedia, and leaks zero secret values', () => {
    const secretMarker = 'TOP_SECRET_CRED_VALUE';
    const badApp = {
      expo: {
        android: {
          usesCleartextTraffic: true,
          networkSecurityConfig: './network_security_config.xml',
        },
        ios: {
          infoPlist: {
            NSAppTransportSecurity: {
              NSAllowsArbitraryLoads: true,
              NSAllowsArbitraryLoadsInWebContent: true,
              NSAllowsArbitraryLoadsForMedia: true,
              NSAllowsLocalNetworking: true,
              NSExceptionDomains: { '81.47.179.119': {} },
            },
          },
        },
        plugins: [
          'expo-router',
          [
            'expo-build-properties',
            {
              android: {
                usesCleartextTraffic: true,
                networkSecurityConfig: './dev_net.xml',
              },
              ios: {
                NSAppTransportSecurity: {
                  NSAllowsArbitraryLoadsForMedia: true,
                  NSAllowsLocalNetworking: true,
                },
              },
            },
          ],
        ],
        extra: {
          opsBaseUrl: `http://user:${secretMarker}@81.47.179.119:5499/ops`,
        },
      },
    };
    const violations = validateMobileReleaseConfig(badApp, cleanEasJson);
    assert.equal(violations.length, 12);
    assert.ok(violations.some((v) => v.includes('NSAllowsArbitraryLoadsForMedia')));
    for (const v of violations) {
      assert.ok(!v.includes(secretMarker), 'diagnostic leaked secret value');
      assert.ok(!v.includes('81.47.179.119'), 'diagnostic leaked host value');
    }
  });

  it('enforces official EAS schema (rejecting invalid cache/groups/submit fields and unknown keys) without leaking secrets', () => {
    const extendsSecret = 'EXTENDS_SECRET_99';
    const envSecret = 'EAS_EMBEDDED_SECRET_1234';
    const schemaSecret = 'SECRET_SCHEMA_VAL_99';
    const easWithSchemaErrors = {
      unknownTopKey: true,
      build: {
        development: {
          distribution: 'internal',
          developmentClient: true,
          env: { EXPO_PUBLIC_ENABLE_ZARAGOZA_OPS: 'true' },
        },
        'store-release': {
          developmentClient: 'true',
          environment: 'development',
          ios: { simulator: 'true' },
        },
        production: {
          environment: 'development',
          unsupportedBuildKey: 'x',
          cache: [],
          android: {
            gradleCommand: ':app:assembleDebug',
            env: {
              EXPO_PUBLIC_DEV_PROXY: `http://admin:${envSecret}@81.47.179.119:5499`,
            },
          },
          ios: {
            buildConfiguration: 'Debug',
          },
        },
        broken: {
          extends: `http://u:${extendsSecret}@81.47.179.119:5499`,
          env: schemaSecret,
        },
      },
      submit: {
        production: {
          environment: 'production',
          ios: {
            groups: 'beta',
          },
        },
      },
    };

    const { violations, releaseTargets } = evaluateEasConfig(easWithSchemaErrors);
    assert.ok(releaseTargets.some((t) => t.profileName === 'store-release'));
    assert.ok(violations.some((v) => v.includes('apps/mobile/eas.json.<redacted-key> failed EAS schema validation')));
    assert.ok(violations.some((v) => v.includes('build.production.<redacted-key> failed EAS schema validation')));
    assert.ok(violations.some((v) => v.includes('build.production.cache')));
    assert.ok(violations.some((v) => v.includes('submit.production.environment')));
    assert.ok(violations.some((v) => v.includes('submit.production.ios.groups')));
    assert.ok(violations.some((v) => v.includes('build.<redacted-profile>.env')));
    assert.ok(violations.some((v) => v.includes('<redacted-profile>.android.developmentClient')));
    assert.ok(violations.some((v) => v.includes('<redacted-profile>.android.environment')));
    assert.ok(violations.some((v) => v.includes('<redacted-profile>.ios.simulator')));
    assert.ok(violations.some((v) => v.includes('production.android.environment')));
    assert.ok(violations.some((v) => v.includes('production.android.gradleCommand')));
    assert.ok(violations.some((v) => v.includes('production.ios.buildConfiguration')));
    assert.ok(violations.some((v) => v.includes('production.android.env.<redacted-key>')));
    assert.ok(violations.some((v) => v.includes('<redacted-profile>.extends')));
    for (const v of violations) {
      assert.ok(!v.includes(extendsSecret), 'EAS extends diagnostic leaked secret value');
      assert.ok(!v.includes(envSecret), 'EAS env diagnostic leaked secret value');
      assert.ok(!v.includes(schemaSecret), 'EAS schema diagnostic leaked secret value');
      assert.ok(!v.includes('81.47.179.119'), 'EAS diagnostic leaked host value');
      assert.ok(!v.includes('unknownTopKey'), 'EAS diagnostic leaked unknown schema key');
      assert.ok(!v.includes('unsupportedBuildKey'), 'EAS diagnostic leaked unknown build key');
      assert.ok(!v.includes('EXPO_PUBLIC_DEV_PROXY'), 'EAS diagnostic leaked dynamic env key');
      assert.ok(!v.includes('store-release'), 'EAS diagnostic leaked custom profile name');
      assert.ok(!v.includes('broken'), 'EAS diagnostic leaked custom broken profile name');
    }
  });

  it('checks internal custom workflows before applying the debug exemption', () => {
    const { violations } = evaluateEasConfig({
      build: {
        production: { environment: 'production' },
        preview: { distribution: 'internal', ios: { config: 'preview.yml' } },
        development: { extends: 'preview', developmentClient: true },
      },
    });
    assert.deepEqual(violations.map(v => v.split(' ')[0]).sort(), [
      'apps/mobile/eas.json.build.development.ios.config',
      'apps/mobile/eas.json.build.preview.ios.config',
    ]);
  });

  it('rejects custom EAS build workflows (config) on store profiles directly, per-platform, and via extends', () => {
    const directViolations = validateMobileReleaseConfig(cleanAppJson, {
      build: {
        production: {
          environment: 'production',
          config: 'custom.yml',
        },
      },
    });
    assert.ok(directViolations.some((v) => v.includes('production.android.config')));
    assert.ok(directViolations.some((v) => v.includes('production.ios.config')));

    const inheritedViolations = validateMobileReleaseConfig(cleanAppJson, {
      build: {
        base: {
          distribution: 'internal',
          config: 'shared-custom.yml',
        },
        production: {
          extends: 'base',
          distribution: 'store',
          environment: 'production',
        },
        storeIosOnly: {
          distribution: 'store',
          environment: 'production',
          ios: { config: 'ios-custom.yml' },
        },
      },
    });
    assert.ok(inheritedViolations.some((v) => v.includes('production.android.config')));
    assert.ok(inheritedViolations.some((v) => v.includes('production.ios.config')));
    assert.ok(inheritedViolations.some((v) => v.includes('<redacted-profile>.ios.config')));
    assert.ok(!inheritedViolations.some((v) => v.includes('storeIosOnly')));
  });

  it('rejects 5-ancestor EAS extends chains for build and submit profiles while accepting 4-ancestor chains', () => {
    const fourAncestorEas = {
      build: {
        a: { distribution: 'internal' },
        b: { extends: 'a' },
        c: { extends: 'b' },
        d: { extends: 'c' },
        production: { extends: 'd', distribution: 'store', environment: 'production' },
      },
      submit: {
        sa: {},
        sb: { extends: 'sa' },
        sc: { extends: 'sb' },
        sd: { extends: 'sc' },
        production: { extends: 'sd' },
      },
    };
    assert.deepEqual(evaluateEasConfig(fourAncestorEas).violations, []);

    const fiveAncestorEas = {
      build: {
        a: { distribution: 'internal' },
        b: { extends: 'a' },
        c: { extends: 'b' },
        d: { extends: 'c' },
        e: { extends: 'd' },
        production: { extends: 'e', distribution: 'store', environment: 'production' },
      },
      submit: {
        sa: {},
        sb: { extends: 'sa' },
        sc: { extends: 'sb' },
        sd: { extends: 'sc' },
        se: { extends: 'sd' },
        production: { extends: 'se' },
      },
    };
    const deepResult = evaluateEasConfig(fiveAncestorEas);
    assert.ok(deepResult.violations.some((v) => v.includes('build.production') && v.includes('depth (5)')));
    assert.ok(deepResult.violations.some((v) => v.includes('submit.production') && v.includes('depth (5)')));
  });

  it('accepts release flavors containing Debug (e.g. :app:bundleQaDebugRelease) and safe exclusions while rejecting bare, abbreviated, or guard-excluding Gradle tasks', () => {
    for (const [goodGradle, goodIosConfig] of [
      [':app:bundleRelease', 'Release'],
      [':app:bundleQaDebugRelease --no-daemon', 'QaDebugRelease'],
      [':app:bundleRelease --exclude-task :app:assembleDebug', 'Release'],
      [':app:bundleRelease -x :app:assembleDebug', 'Release'],
      [':app:bundleRelease --exclude-task=:app:assembleDebug', 'Release'],
      [':app:clean :app:bundleRelease', 'Release'],
      [':app:bundleDemoRelease :app:bundleProdRelease', 'Release'],
      [':app:bundleRelease --no-daemon --stacktrace --info --max-workers 4 --console plain --warning-mode=summary', 'Release'],
      [':app:bundleRelease -x :app:lintVitalRelease', 'Release'],
      [':app:bundleRelease --no-scan', 'Release'],
    ]) {
      assert.equal(validateStoreGradleCommand(goodGradle).valid, true, `Expected valid Gradle command "${goodGradle}"`);
      const validResult = evaluateEasConfig({
        build: {
          production: {
            environment: 'production',
            distribution: 'store',
            android: { gradleCommand: goodGradle },
            ios: { buildConfiguration: goodIosConfig },
          },
        },
        submit: {
          production: {},
        },
      });
      assert.deepEqual(validResult.violations, [], `Expected valid EAS config for "${goodGradle}"`);
      assert.equal(validResult.releaseTargets[0]?.gradleCommand, goodGradle);
    }

    for (const [badGradle, badIosConfig] of [
      [':app:assembleDebug', 'Debug'],
      [':app:bundleQaDebug', 'ProdDebug'],
      [':app:bundleProdDebugOptimized', 'DebugOptimized'],
      [':app:clean :app:assembleDebug', 'StagingDebug'],
      [':app:assemble', 'Debug'],
      [':app:bundle', 'Debug'],
      [':app:package', 'Debug'],
      [':app:assembleAll', 'Debug'],
      [':app:bundleAll', 'Debug'],
      [':app:aD', 'Debug'],
      [':app:assDeb', 'Debug'],
      [':app:bD', 'Debug'],
      [':app:bQaD', 'Debug'],
      [':app:assembleD', 'Debug'],
      [':app:assembleDeb', 'Debug'],
      [':app:bundleQaDeb', 'Debug'],
      [':app:assembleDO', 'Debug'],
      [':app:bundleProdDebOpt', 'Debug'],
      [':app:aR', 'Debug'],
      [':app:bR', 'Debug'],
      [':app:build', 'Debug'],
      [':app:clean', 'Debug'],
      [':app:bundleRelease -x', 'Debug'],
      [':app:bundleRelease -x :app:bundleRelease', 'Debug'],
      [':app:bundleRelease -x :app:verifyReleaseReleaseTransportSecurity', 'Debug'],
      [':app:bundleRelease -x :app:vRRTS', 'Debug'],
      [':app:bundleRel', 'Debug'],
      [':app:bundleDemoRel', 'Debug'],
      [':app:bundleQRelease', 'Debug'],
      [':app:bundleRelease -x :app:v', 'Debug'],
      [':app:bundleRelease -x :app:ve', 'Debug'],
      [':app:bundleRelease -x :app:ver', 'Debug'],
      [':app:bundleRelease -x :app:veri', 'Debug'],
      [':app:bundleRelease -x :app:verif', 'Debug'],
      [':app:bundleRelease -x :app:vR', 'Debug'],
      [':app:bundleRelease -x :app:verRel', 'Debug'],
      [':app:bundleRelease -x :app:bundleRel', 'Debug'],
      [':app:bundleRelease -x :app:aD', 'Debug'],
      [':app:bundleRelease -x :app:verifyreleaserelease', 'Debug'],
      [':app:bundleRelease -x :app:VERIFY', 'Debug'],
      [':app:bundleRelease -x :app:processReleaseResources', 'Debug'],
      [':app:bundleRelease --init-script evil.gradle', 'Debug'],
      [':app:bundleRelease -I evil.gradle', 'Debug'],
      [':app:bundleRelease --init-script=evil.gradle', 'Debug'],
      [':app:bundleRelease --gradle-user-home /tmp/evil', 'Debug'],
      [':app:bundleRelease -g /tmp/evil', 'Debug'],
      [':app:bundleRelease --gradle-user-home=/tmp/evil', 'Debug'],
      [':app:bundleRelease --build-file evil.gradle', 'Debug'],
      [':app:bundleRelease --settings-file evil.gradle', 'Debug'],
      [':app:bundleRelease --project-dir ../evil', 'Debug'],
      [':app:bundleRelease --include-build ../evil', 'Debug'],
      [':app:bundleRelease -PusesCleartextTraffic=true', 'Debug'],
      [':app:bundleRelease -Dgradle.user.home=/tmp/evil', 'Debug'],
      [':app:bundleRelease --debug', 'Debug'],
      [':app:bundleRelease --max-workers 0', 'Debug'],
      [':app:bundleRelease --console evil', 'Debug'],
      [':app:bundleRelease --unknown-flag', 'Debug'],
      [':app:bundleRelease --scan', 'Debug'],
    ]) {
      assert.equal(validateStoreGradleCommand(badGradle).valid, false, `Expected rejected Gradle command "${badGradle}"`);
      const badResult = evaluateEasConfig({
        build: {
          production: {
            environment: 'production',
            distribution: 'store',
            android: { gradleCommand: badGradle },
            ios: { buildConfiguration: badIosConfig },
          },
        },
      });
      assert.ok(
        badResult.violations.some((v) => v.includes('production.android.gradleCommand')),
        `Expected gradleCommand rejection for "${badGradle}"`,
      );
      assert.ok(badResult.violations.some((v) => v.includes('production.ios.buildConfiguration')));
    }
  });

  it('rejects production profile marked distribution=internal', () => {
    const violations = validateMobileReleaseConfig(cleanAppJson, {
      build: {
        production: {
          distribution: 'internal',
        },
      },
    });
    assert.ok(violations.some((v) => v.includes('distribution')));
  });

  it('validates resolved native AndroidManifest and iOS Info.plist from expo introspect', () => {
    const cleanIntrospect = {
      name: 'Aparcao',
      slug: 'aparcao',
      scheme: 'aparcao',
      android: { package: 'es.aparcao.app' },
      ios: { bundleIdentifier: 'es.aparcao.app' },
      plugins: ['expo-router'],
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
                application: [
                  { $: { 'android:name': '.MainApplication', 'android:usesCleartextTraffic': 'false' } },
                ],
              },
            },
            gradleProperties: [{ type: 'property', key: 'expo.foo', value: 'bar' }],
          },
          ios: {
            infoPlist: {
              NSAppTransportSecurity: {
                NSAllowsArbitraryLoads: false,
              },
            },
          },
        },
      },
    };
    assert.deepEqual(
      validateResolvedExpoIntrospectConfig(cleanIntrospect, 'production.android'),
      [],
    );

    const dirtyIntrospect = {
      ...cleanIntrospect,
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
                application: [
                  {
                    $: {
                      'android:name': '.MainApplication',
                      'android:usesCleartextTraffic': 'true',
                      'android:networkSecurityConfig': '@xml/dev_net',
                    },
                  },
                ],
              },
            },
          },
          ios: {
            infoPlist: {
              NSAppTransportSecurity: {
                NSAllowsArbitraryLoads: true,
                NSAllowsArbitraryLoadsForMedia: true,
                NSExceptionDomains: { localhost: { NSExceptionAllowsInsecureHTTPLoads: true } },
              },
            },
          },
        },
      },
    };
    const dirtyViolations = validateResolvedExpoIntrospectConfig(
      dirtyIntrospect,
      'production.ios',
    );
    assert.equal(dirtyViolations.length, 5);

    const omittedCleartextIntrospect = {
      ...cleanIntrospect,
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
                application: [{ $: { 'android:name': '.MainApplication' } }],
              },
            },
          },
          ios: cleanIntrospect._internal.modResults.ios,
        },
      },
    };
    const omittedViolations = validateResolvedExpoIntrospectConfig(
      omittedCleartextIntrospect,
      'production.android',
    );
    assert.equal(omittedViolations.length, 1);
    assert.ok(omittedViolations[0].includes('android:usesCleartextTraffic="false"'));

    const fakeNamespaceManifest = {
      ...cleanIntrospect,
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:android': 'https://example.com/fake' },
                application: [
                  { $: { 'android:name': '.MainApplication', 'android:usesCleartextTraffic': 'false' } },
                ],
              },
            },
          },
          ios: cleanIntrospect._internal.modResults.ios,
        },
      },
    };
    assert.equal(
      validateResolvedExpoIntrospectConfig(fakeNamespaceManifest, 'production.android').length,
      1,
    );

    const overriddenAppNamespaceManifest = {
      ...cleanIntrospect,
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
                application: [
                  {
                    $: {
                      'xmlns:android': 'https://example.com/fake',
                      'android:name': '.MainApplication',
                      'android:usesCleartextTraffic': 'false',
                    },
                  },
                ],
              },
            },
          },
          ios: cleanIntrospect._internal.modResults.ios,
        },
      },
    };
    assert.equal(
      validateResolvedExpoIntrospectConfig(overriddenAppNamespaceManifest, 'production.android')
        .length,
      1,
    );

    const paddedFalseManifest = {
      ...cleanIntrospect,
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
                application: [
                  { $: { 'android:name': '.MainApplication', 'android:usesCleartextTraffic': ' false ' } },
                ],
              },
            },
          },
          ios: cleanIntrospect._internal.modResults.ios,
        },
      },
    };
    assert.equal(
      validateResolvedExpoIntrospectConfig(paddedFalseManifest, 'production.android').length,
      1,
    );

    const customPrefixManifest = {
      ...cleanIntrospect,
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:a': 'http://schemas.android.com/apk/res/android' },
                application: [
                  { $: { 'a:name': '.MainApplication', 'a:usesCleartextTraffic': 'false' } },
                ],
              },
            },
          },
          ios: cleanIntrospect._internal.modResults.ios,
        },
      },
    };
    assert.deepEqual(
      validateResolvedExpoIntrospectConfig(customPrefixManifest, 'production.android'),
      [],
    );
  });

  it('redacts synthetic credentials placed in EAS env keys, custom profile names, and unknown schema keys', () => {
    const envKeySecret = 'ENV_KEY_SECRET_33';
    const profileSecret = 'PROFILE_NAME_SECRET_44';
    const schemaKeySecret = 'SCHEMA_KEY_SECRET_55';
    const { violations } = evaluateEasConfig({
      [schemaKeySecret]: true,
      build: {
        production: {
          environment: 'production',
        },
        [profileSecret]: {
          environment: 'production',
          distribution: 'store',
          env: {
            [`EXPO_PUBLIC_CLEAR_DEV_PROVIDER_${envKeySecret}`]: 'true',
            [`EXPO_PUBLIC_URL_${envKeySecret}`]: 'http://81.47.179.119:5499',
          },
        },
      },
      submit: {
        [profileSecret]: {
          extends: 'missing-parent',
        },
      },
    });
    assert.ok(violations.length >= 4);
    assert.ok(violations.some((v) => v.includes('<redacted-key>')));
    assert.ok(violations.some((v) => v.includes('<redacted-profile>')));
    for (const v of violations) {
      assert.ok(!v.includes(envKeySecret), 'EAS diagnostic leaked env key credential');
      assert.ok(!v.includes(profileSecret), 'EAS diagnostic leaked custom profile credential');
      assert.ok(!v.includes(schemaKeySecret), 'EAS diagnostic leaked unknown schema key credential');
    }
  });

  it('redacts synthetic credentials used as dynamic object keys in Expo static and introspected diagnostics', () => {
    const keySecret = 'DYNAMIC_KEY_CRED_SECRET_42';
    const appWithSecretKey = {
      expo: {
        name: 'Aparcao',
        android: { package: 'es.aparcao.app' },
        ios: {
          bundleIdentifier: 'es.aparcao.app',
          infoPlist: {
            NSAppTransportSecurity: { NSAllowsArbitraryLoads: false },
          },
        },
        extra: {
          [keySecret]: 'http://81.47.179.119:5499/ops',
        },
        plugins: [
          ['custom-plugin', { [keySecret]: { usesCleartextTraffic: true } }],
        ],
      },
    };
    const staticViolations = validateMobileReleaseConfig(appWithSecretKey, cleanEasJson);
    assert.equal(staticViolations.length, 2);
    for (const v of staticViolations) {
      assert.ok(!v.includes(keySecret), 'static diagnostic leaked dynamic object key');
      assert.ok(!v.includes('81.47.179.119'), 'static diagnostic leaked legacy OPS host');
      assert.ok(v.includes('<redacted-key>'), 'expected redacted key placeholder in diagnostic');
    }

    const introspectWithSecretKey = {
      ...appWithSecretKey.expo,
      slug: 'aparcao',
      scheme: 'aparcao',
      _internal: {
        modResults: {
          android: {
            manifest: {
              manifest: {
                $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
                application: [
                  { $: { 'android:name': '.MainApplication', 'android:usesCleartextTraffic': 'false' } },
                ],
              },
            },
          },
          ios: {
            infoPlist: {
              NSAppTransportSecurity: { NSAllowsArbitraryLoads: false },
            },
          },
        },
      },
    };
    const introspectViolations = validateResolvedExpoIntrospectConfig(
      introspectWithSecretKey,
      'production.android',
    );
    assert.equal(introspectViolations.length, 2);
    for (const v of introspectViolations) {
      assert.ok(!v.includes(keySecret), 'introspect diagnostic leaked dynamic object key');
      assert.ok(!v.includes('81.47.179.119'), 'introspect diagnostic leaked legacy OPS host');
      assert.ok(v.includes('<redacted-key>'), 'expected redacted key placeholder in diagnostic');
    }
  });

  it('structurally enforces apps/mobile eas-build-post-install hook invocation', () => {
    const cleanViolations = [];
    validateMobileEasHook(
      { scripts: { 'eas-build-post-install': 'node ../../scripts/check-mobile-native-release.mjs --eas-hook' } },
      cleanViolations,
    );
    assert.deepEqual(cleanViolations, []);

    for (const badHook of [
      'echo ../../scripts/check-mobile-native-release.mjs --eas-hook',
      'true # node ../../scripts/check-mobile-native-release.mjs --eas-hook',
      'node ../../scripts/check-mobile-native-release.mjs --eas-hook || true',
      'node ../../scripts/check-mobile-native-release.mjs --eas-hook; true',
      'node ../../scripts/check-mobile-native-release.mjs\n--eas-hook',
      'node\n../../scripts/check-mobile-native-release.mjs --eas-hook',
      'node ../../scripts/check-mobile-native-release.mjs --eas-hook\necho pwned',
      'node ../../scripts/check-mobile-native-release.mjs --eas-hook\n',
      '',
    ]) {
      const badViolations = [];
      validateMobileEasHook({ scripts: { 'eas-build-post-install': badHook } }, badViolations);
      assert.equal(badViolations.length, 1, `Expected EAS hook rejection for "${badHook}"`);
    }

    const missingViolations = [];
    validateMobileEasHook({}, missingViolations);
    assert.equal(missingViolations.length, 1);
  });

  it('sanitizes JSON parse errors without disclosing embedded secrets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-safe-json-'));
    try {
      const secret = 'JSON_PARSE_SECRET_88';
      const malformedPath = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(malformedPath, `{"secret":"${secret}", bad`, 'utf8');
      assert.throws(
        () => readJsonFile(malformedPath, 'apps/mobile/app.json'),
        (err) =>
          err instanceof SafeHygieneError &&
          err.message.includes('apps/mobile/app.json') &&
          !err.message.includes(secret),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('validateRootConfig & semver compliance', () => {
  it('accepts pinned pnpm packageManager (with optional integrity) and valid npm semver ranges', () => {
    assert.deepEqual(
      validateRootConfig({
        packageManager: 'pnpm@11.28.4+sha256.abcdef0123456789',
        engines: { node: '^22.13.0 || ^24.3.0 || >=26.0.0', pnpm: '>=10.0.0' },
      }),
      [],
    );
    assert.equal(isValidSemverRange('22.x'), true);
    assert.equal(isValidSemverRange('22.13.0 - 24.99.99 || >=26.0.0'), true);
  });

  it('rejects leading-zero versions, malformed prerelease ranges, and trailing text', () => {
    assert.equal(isValidSemverRange('>=22.13.0-..'), false);
    const violations = validateRootConfig({
      packageManager: 'pnpm@01.02.03',
      engines: { node: '>=22.13.0-..', pnpm: '>=10.0.0 garbage' },
    });
    assert.equal(violations.length, 3);
  });
});

describe('listRepositoryFiles untracked & force-staged coverage', () => {
  it('captures untracked non-ignored SDK JS files before git add while respecting gitignore until force-staged', () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-ls-files-'));
    try {
      execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
      fs.writeFileSync(path.join(tmpRepo, '.gitignore'), 'zaragoza_doc/\n', 'utf8');
      fs.writeFileSync(path.join(tmpRepo, 'package.json'), '{"name":"tmp"}\n', 'utf8');
      execFileSync('git', ['add', '.gitignore', 'package.json'], { cwd: tmpRepo, stdio: 'ignore' });

      fs.mkdirSync(path.join(tmpRepo, 'packages', 'parking-sdk', 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRepo, 'packages', 'parking-sdk', 'src', 'rogue.mjs'),
        'export const rogue = 1;\n',
        'utf8',
      );
      fs.mkdirSync(path.join(tmpRepo, 'zaragoza_doc'), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, 'zaragoza_doc', 'ref.pdf'), 'pdf\n', 'utf8');

      const filesBeforeAdd = listRepositoryFiles(tmpRepo);
      assert.ok(filesBeforeAdd.includes('packages/parking-sdk/src/rogue.mjs'));
      assert.ok(!filesBeforeAdd.includes('zaragoza_doc/ref.pdf'));
      const violationsBeforeAdd = findForbiddenTrackedFiles(filesBeforeAdd);
      assert.equal(violationsBeforeAdd.length, 1);

      execFileSync('git', ['add', '-f', 'zaragoza_doc/ref.pdf'], { cwd: tmpRepo, stdio: 'ignore' });
      const filesAfterForceAdd = listRepositoryFiles(tmpRepo);
      assert.ok(filesAfterForceAdd.includes('zaragoza_doc/ref.pdf'));
      assert.equal(findForbiddenTrackedFiles(filesAfterForceAdd).length, 2);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});

describe('runHygieneCheck on current repository', () => {
  it('passes including real Expo introspect validation on store targets and strict shared development.ios Info.plist ATS', async () => {
    const result = await runHygieneCheck(REPO_ROOT);
    assert.ok(result.checkedFileCount > 0);
    assert.deepEqual(result.violations, []);
  });
});
