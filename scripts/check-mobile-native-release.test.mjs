import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SafeHygieneError } from './check-repo-hygiene.mjs';
import {
  CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
  CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES,
  isNonDebugAndroidSourceSet,
  resolveEffectiveAndroidSourceSets,
  runPrebuildCheck,
  runSanitizedExec,
  validateAndroidBuildGradle,
  validateAndroidManifestXml,
  validateAndroidResXmlFiles,
  validateExpoPublicConfigCheck,
  validateGeneratedNativeDirs,
  validateIosDebugInfoPlistXml,
  validateIosInfoPlistXml,
  validateIosXcodeProjectPbxproj,
  validateRuntimeStoreEnv,
} from './check-mobile-native-release.mjs';

const require = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE_DIR = path.join(REPO_ROOT, 'apps', 'mobile');

describe('validateAndroidManifestXml & validateAndroidResXmlFiles', () => {
  it('accepts clean generated AndroidManifest.xml with official xmlns URIs and explicit cleartext=false', () => {
    const cleanXml = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools"
    package="es.aparcao.app">
  <application android:name=".MainApplication" android:allowBackup="true" android:usesCleartextTraffic="false" />
</manifest>`;
    assert.deepEqual(validateAndroidManifestXml(cleanXml, 'test'), []);

    const customPrefixFalseXml = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:a="http://schemas.android.com/apk/res/android">
  <application a:name=".MainApplication" a:usesCleartextTraffic="false" />
</manifest>`;
    assert.deepEqual(validateAndroidManifestXml(customPrefixFalseXml, 'test'), []);

    const overlayWithoutAttr = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication" />
</manifest>`;
    assert.deepEqual(
      validateAndroidManifestXml(overlayWithoutAttr, 'overlay', { requireApplication: false }),
      [],
    );
  });

  it('requires explicit android:usesCleartextTraffic="false" with proper namespace and casing', () => {
    const omittedXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication" />
</manifest>`;
    assert.equal(validateAndroidManifestXml(omittedXml, 'test').length, 1);

    const unnamespacedFalseXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication" usesCleartextTraffic="false" />
</manifest>`;
    assert.equal(validateAndroidManifestXml(unnamespacedFalseXml, 'test').length, 1);

    const wrongCaseFalseXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication" android:usescleartexttraffic="false" />
</manifest>`;
    assert.equal(validateAndroidManifestXml(wrongCaseFalseXml, 'test').length, 1);

    const paddedFalseXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication" android:usesCleartextTraffic=" false " />
</manifest>`;
    assert.equal(validateAndroidManifestXml(paddedFalseXml, 'test').length, 1);
  });

  it('rejects cleartext traffic, networkSecurityConfig, and embedded http URLs without disclosing secrets', () => {
    const secret = 'SECRET_XML_99';
    const dirtyXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication" android:usesCleartextTraffic="true" android:networkSecurityConfig="@xml/dev_net">
    <meta-data android:name="ops" android:value="http://u:${secret}@81.47.179.119:5499" />
  </application>
</manifest>`;
    const violations = validateAndroidManifestXml(dirtyXml, 'test');
    assert.equal(violations.length, 4);
    for (const v of violations) {
      assert.ok(!v.includes(secret), 'AndroidManifest diagnostic leaked secret');
      assert.ok(!v.includes('81.47.179.119'), 'AndroidManifest diagnostic leaked host');
    }
  });

  it('rejects non-android XML namespace prefixes bound to the Android namespace URI', () => {
    const customPrefixCleartext = `<manifest xmlns:a="http://schemas.android.com/apk/res/android">
  <application a:name=".MainApplication" a:usesCleartextTraffic="true" />
</manifest>`;
    assert.equal(validateAndroidManifestXml(customPrefixCleartext, 'test').length, 1);

    const customPrefixNsc = `<manifest xmlns:ns0="http://schemas.android.com/apk/res/android">
  <application ns0:name=".MainApplication" ns0:usesCleartextTraffic="false" ns0:networkSecurityConfig="@xml/dev_net" />
</manifest>`;
    assert.equal(validateAndroidManifestXml(customPrefixNsc, 'test').length, 1);
  });

  it('rejects cleartext placeholder attributes and legacy host in comments while allowing standard Apache license comments', () => {
    const placeholderXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <!-- Licensed under http://www.apache.org/licenses/LICENSE-2.0 -->
  <application android:name=".MainApplication" android:usesCleartextTraffic="\${allowCleartext}" />
</manifest>`;
    const placeholderViolations = validateAndroidManifestXml(placeholderXml, 'test');
    assert.equal(placeholderViolations.length, 1);

    const hostInComment = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <!-- http://81.47.179.119:5499 -->
  <application android:name=".MainApplication" android:usesCleartextTraffic="false" />
</manifest>`;
    const hostViolations = validateAndroidManifestXml(hostInComment, 'test');
    assert.equal(hostViolations.length, 1);
    assert.ok(!hostViolations[0].includes('81.47.179.119'));
  });

  it('rejects malformed XML including unclosed AndroidManifest elements', () => {
    const unclosedManifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
</manifest>`;
    const violations = validateAndroidManifestXml(unclosedManifest, 'test');
    assert.equal(violations.length, 1);
  });

  it('validates effective Android variant source sets (excluding demoDebug when narrowed, keeping ambiguous flavors in fallback) and qualified res/xml-*', () => {
    assert.equal(isNonDebugAndroidSourceSet('qaDebugRelease'), true);
    assert.equal(isNonDebugAndroidSourceSet('qaDebug'), true);
    assert.equal(isNonDebugAndroidSourceSet('demoDebug'), true);
    assert.equal(isNonDebugAndroidSourceSet('debug'), false);
    assert.equal(isNonDebugAndroidSourceSet('debugOptimized'), false);
    assert.equal(isNonDebugAndroidSourceSet('test'), false);
    assert.equal(isNonDebugAndroidSourceSet('androidTest'), false);
    assert.equal(isNonDebugAndroidSourceSet('testDemoRelease'), false);
    assert.equal(isNonDebugAndroidSourceSet('demoDebugUnitTest'), false);
    assert.equal(isNonDebugAndroidSourceSet('demoAndroidTest'), false);

    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoDebug', 'demoRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleDemoRelease',
      }),
      ['main', 'demo', 'demoRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'qaDebug', 'qaDebugRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleQaDebugRelease',
      }),
      ['main', 'qaDebug', 'qaDebugRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: [
          'main',
          'demo',
          'demoDebug',
          'demoRelease',
          'prod',
          'prodDebug',
          'prodRelease',
          'release',
          'debug',
        ],
        gradleCommand: ':app:bundleDemoRelease :app:bundleProdRelease',
      }),
      ['main', 'demo', 'demoRelease', 'prod', 'prodRelease', 'release'],
    );

    const multiFlavorEffective = resolveEffectiveAndroidSourceSets({
      availableSourceSets: [
        'main',
        'demo',
        'free',
        'demoFree',
        'freeRelease',
        'release',
        'demoFreeRelease',
        'demoDebug',
        'freeDebug',
        'prod',
        'debug',
      ],
      gradleCommand: ':app:bundleDemoFreeRelease',
    });
    for (const expectedDir of ['main', 'demo', 'free', 'demoFree', 'release', 'demoFreeRelease']) {
      assert.ok(multiFlavorEffective.includes(expectedDir), `Missing expected source set ${expectedDir}`);
    }
    for (const excludedDir of ['demoDebug', 'freeDebug', 'prod', 'debug']) {
      assert.ok(!multiFlavorEffective.includes(excludedDir), `Unexpected source set ${excludedDir}`);
    }

    for (const bareOrAllTask of [':app:bundle', ':app:bundleAll', ':app:assemble', ':app:assembleAll']) {
      const bareResult = resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoDebug', 'demoRelease', 'prodRelease', 'release', 'debug'],
        gradleCommand: bareOrAllTask,
      });
      assert.deepEqual(bareResult, ['main', 'demo', 'demoDebug', 'demoRelease', 'prodRelease', 'release']);
    }

    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoRelease', 'prod', 'prodRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleDemoRelease -x :app:bundleProdRelease',
      }),
      ['main', 'demo', 'demoRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoDebug', 'release', 'debug'],
        gradleCommand: ':app:bundleRelease --exclude-task :app:assembleDebug',
      }),
      ['main', 'demo', 'demoDebug', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoDebug', 'demoRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleDemoRelease --exclude-task :app:assembleDebug',
      }),
      ['main', 'demo', 'demoRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'prod', 'release', 'debug'],
        gradleCommand: ':app:assembleRelease',
      }),
      ['main', 'demo', 'prod', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'prod', 'release', 'debug'],
        gradleCommand: ':app:bundleRelease',
      }),
      ['main', 'demo', 'prod', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoRelease', 'prod', 'prodRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleDemoRelease :app:bundleProdRelease --exclude-task :app:bundleProdRelease',
      }),
      ['main', 'demo', 'demoRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoDebug', 'demoRelease', 'prodRelease', 'release', 'debug'],
        gradleCommand: ':app:aR',
      }),
      ['main', 'demo', 'demoDebug', 'demoRelease', 'prodRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoDebug', 'demoRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleRel',
      }),
      ['main', 'demo', 'demoDebug', 'demoRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demoDebug', 'demoRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleDemRelease',
      }),
      ['main', 'demo', 'demoDebug', 'demoRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'qaDebug', 'release', 'debug'],
      }),
      ['main', 'qaDebug', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'release', 'debug'],
        gradleCommand: ':app:bundleDemRelease',
      }),
      ['main', 'demo', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'demo', 'demonstration', 'demoRelease', 'release', 'debug'],
        gradleCommand: ':app:bundleDemoRelease',
      }),
      ['main', 'demo', 'demonstration', 'demoRelease', 'release'],
    );
    assert.deepEqual(
      resolveEffectiveAndroidSourceSets({
        availableSourceSets: ['main', 'release', 'releasePlus', 'debug'],
        gradleCommand: ':app:bundleRelease',
      }),
      ['main', 'release', 'releasePlus'],
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-android-variants-'));
    try {
      const mobileDir = path.join(tmpDir, 'mobile');
      const androidDir = path.join(mobileDir, 'android');
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'main'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'demoDebug', 'res', 'xml'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'demoRelease'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'release'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'qaDebug'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'qaDebugRelease'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'prod', 'res', 'xml-v24'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'debug', 'res', 'xml-v24'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'debugOptimized'), { recursive: true });

      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:name=".MainApplication" android:usesCleartextTraffic="false" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'demoDebug', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'demoDebug', 'res', 'xml', 'debug_only.xml'),
        '<network-security-config><base-config cleartextTrafficPermitted="true" /></network-security-config>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'demoRelease', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="false" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'release', 'AndroidManifest.xml'),
        '<manifest xmlns:a="http://schemas.android.com/apk/res/android"><application a:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'qaDebug', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'qaDebugRelease', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'prod', 'res', 'xml-v24', 'net.xml'),
        '<network-security-config><base-config cleartextTrafficPermitted="true" /></network-security-config>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'debug', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'debugOptimized', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'debug', 'res', 'xml-v24', 'debug_net.xml'),
        '<network-security-config><base-config cleartextTrafficPermitted="true" /></network-security-config>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(androidDir, 'app', 'build.gradle'),
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'utf8',
      );

      // Selected :app:bundleDemoRelease inspects main, demoRelease, release (NOT demoDebug/qaDebug)
      const demoReleaseViolations = validateGeneratedNativeDirs({
        mobileDir,
        platform: 'android',
        label: 'test-demo-release',
        skipLibraryScan: true,
        gradleCommand: ':app:bundleDemoRelease',
      });
      assert.equal(demoReleaseViolations.length, 1);

      // Selected :app:bundleQaDebugRelease inspects main, qaDebug, qaDebugRelease, release
      const qaDebugReleaseViolations = validateGeneratedNativeDirs({
        mobileDir,
        platform: 'android',
        label: 'test-qadebug-release',
        skipLibraryScan: true,
        gradleCommand: ':app:bundleQaDebugRelease',
      });
      assert.equal(qaDebugReleaseViolations.length, 3);

      // Default scan without gradleCommand keeps ambiguous flavor dirs in scope while ignoring debug & debugOptimized
      assert.equal(validateAndroidResXmlFiles(androidDir, 'test-xml-v24').length, 2);
      const defaultViolations = validateGeneratedNativeDirs({
        mobileDir,
        platform: 'android',
        label: 'test-variants',
        skipLibraryScan: true,
      });
      assert.equal(defaultViolations.length, 6);

      // Omitted gradleCommand keeps ambiguous qaDebug in scope even with no qaDebugRelease directory on disk
      const qaDebugFallbackDir = path.join(tmpDir, 'mobile-qadebug-fallback');
      const qaAndroid = path.join(qaDebugFallbackDir, 'android');
      for (const dir of ['main', 'qaDebug', 'release', 'debug']) {
        fs.mkdirSync(path.join(qaAndroid, 'app', 'src', dir), { recursive: true });
      }
      fs.writeFileSync(
        path.join(qaAndroid, 'app', 'src', 'main', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:name=".MainApplication" android:usesCleartextTraffic="false" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(qaAndroid, 'app', 'src', 'qaDebug', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(qaAndroid, 'app', 'src', 'release', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="false" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(qaAndroid, 'app', 'src', 'debug', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(qaAndroid, 'app', 'build.gradle'),
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'utf8',
      );
      const qaFallbackViolations = validateGeneratedNativeDirs({
        mobileDir: qaDebugFallbackDir,
        platform: 'android',
        label: 'test-qadebug-fallback',
        skipLibraryScan: true,
      });
      assert.equal(qaFallbackViolations.length, 1);
      assert.ok(qaFallbackViolations[0].includes('(<redacted-source-set>)'));
      assert.ok(!qaFallbackViolations[0].includes('qaDebug'));

      // Multi-task gradleCommand catches cleartext in the first built variant too (not only the last)
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'demoRelease', 'res', 'xml'), { recursive: true });
      fs.mkdirSync(path.join(androidDir, 'app', 'src', 'prodRelease'), { recursive: true });
      fs.writeFileSync(
        path.join(androidDir, 'app', 'src', 'demoRelease', 'res', 'xml', 'network.xml'),
        '<network-security-config><base-config cleartextTrafficPermitted="true" /></network-security-config>',
        'utf8',
      );
      const multiTaskViolations = validateGeneratedNativeDirs({
        mobileDir,
        platform: 'android',
        label: 'test-multi-task',
        skipLibraryScan: true,
        gradleCommand: ':app:bundleDemoRelease :app:bundleProdRelease',
      });
      assert.equal(multiTaskViolations.length, 3);
      assert.ok(multiTaskViolations.some((v) => v.includes('Android resource <redacted-path>')));
      assert.ok(multiTaskViolations.some((v) => v.includes('(release)')));
      assert.ok(!multiTaskViolations.some((v) => v.includes('network.xml') || v.includes('net.xml')));

      // Multi-flavor with colliding freeRelease still catches cleartext in free and release (while ignoring demoDebug)
      const multiFlavorDir = path.join(tmpDir, 'mobile-multiflavor');
      const mfAndroid = path.join(multiFlavorDir, 'android');
      for (const dir of ['main', 'demo', 'free', 'freeRelease', 'release', 'demoFreeRelease', 'demoDebug']) {
        fs.mkdirSync(path.join(mfAndroid, 'app', 'src', dir, 'res', 'xml'), { recursive: true });
      }
      fs.writeFileSync(
        path.join(mfAndroid, 'app', 'src', 'main', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:name=".MainApplication" android:usesCleartextTraffic="false" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(mfAndroid, 'app', 'src', 'free', 'res', 'xml', 'net.xml'),
        '<network-security-config><base-config cleartextTrafficPermitted="true" /></network-security-config>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(mfAndroid, 'app', 'src', 'release', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(mfAndroid, 'app', 'src', 'demoDebug', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(mfAndroid, 'app', 'build.gradle'),
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'utf8',
      );
      const multiFlavorViolations = validateGeneratedNativeDirs({
        mobileDir: multiFlavorDir,
        platform: 'android',
        label: 'test-multi-flavor',
        skipLibraryScan: true,
        gradleCommand: ':app:bundleDemoFreeRelease',
      });
      assert.equal(multiFlavorViolations.length, 2);
      assert.ok(multiFlavorViolations.some((v) => v.includes('Android resource <redacted-path>')));
      assert.ok(multiFlavorViolations.some((v) => v.includes('(release)')));
      assert.ok(!multiFlavorViolations.some((v) => v.includes('free') || v.includes('net.xml')));

      // Redacts sensitive Android XML resource filenames and non-standard source-set labels
      const secretResFile = 'SECRET_RES_FILE_77';
      const secretFlavor = 'SECRET_FLAVOR_77';
      const secretPathDir = path.join(tmpDir, 'mobile-redacted-paths');
      const secretAndroid = path.join(secretPathDir, 'android');
      fs.mkdirSync(path.join(secretAndroid, 'app', 'src', 'main'), { recursive: true });
      fs.mkdirSync(path.join(secretAndroid, 'app', 'src', secretFlavor, 'res', 'xml'), { recursive: true });
      fs.writeFileSync(
        path.join(secretAndroid, 'app', 'src', 'main', 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:name=".MainApplication" android:usesCleartextTraffic="false" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(secretAndroid, 'app', 'src', secretFlavor, 'AndroidManifest.xml'),
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:usesCleartextTraffic="true" /></manifest>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(secretAndroid, 'app', 'src', secretFlavor, 'res', 'xml', `${secretResFile}.xml`),
        '<network-security-config><base-config cleartextTrafficPermitted="true" /></network-security-config>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(secretAndroid, 'app', 'build.gradle'),
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'utf8',
      );
      const redactedAndroidViolations = validateGeneratedNativeDirs({
        mobileDir: secretPathDir,
        platform: 'android',
        label: 'test-redacted-paths',
        skipLibraryScan: true,
      });
      assert.equal(redactedAndroidViolations.length, 2);
      assert.ok(redactedAndroidViolations.some((v) => v.includes('<redacted-source-set>')));
      assert.ok(redactedAndroidViolations.some((v) => v.includes('<redacted-path>')));
      for (const v of redactedAndroidViolations) {
        assert.ok(!v.includes(secretResFile), 'Android violation leaked resource filename');
        assert.ok(!v.includes(secretFlavor), 'Android violation leaked custom flavor name');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects cleartextTrafficPermitted in generated Android res/xml files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-android-res-'));
    try {
      const xmlDir = path.join(tmpDir, 'app', 'src', 'main', 'res', 'xml');
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'network_security_config.xml'),
        '<network-security-config><base-config cleartextTrafficPermitted="true" /></network-security-config>',
        'utf8',
      );
      const violations = validateAndroidResXmlFiles(tmpDir, 'test');
      assert.equal(violations.length, 1);

      fs.writeFileSync(
        path.join(xmlDir, 'network_security_config.xml'),
        '<network-security-config><base-config cleartextTrafficPermitted=" false " /></network-security-config>',
        'utf8',
      );
      const paddedResViolations = validateAndroidResXmlFiles(tmpDir, 'test');
      assert.equal(paddedResViolations.length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('validateIosInfoPlistXml', () => {
  it('accepts clean Info.plist with Apple DTD DOCTYPE and strict NSAllowsArbitraryLoads=false', () => {
    const cleanPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>es.aparcao.app</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </dict>
</dict>
</plist>`;
    assert.deepEqual(validateIosInfoPlistXml(cleanPlist, 'test'), []);
  });

  it('rejects permissive ATS flags, NSExceptionDomains, missing ATS, and cleartext URLs without disclosing secrets', () => {
    const missingAtsPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>es.aparcao.app</string></dict></plist>`;
    assert.equal(validateIosInfoPlistXml(missingAtsPlist, 'test').length, 1);

    const secret = 'PLIST_SECRET_77';
    const dirtyPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <true/>
    <key>NSAllowsArbitraryLoadsInWebContent</key>
    <true/>
    <key>NSAllowsArbitraryLoadsForMedia</key>
    <true/>
    <key>NSAllowsLocalNetworking</key>
    <true/>
    <key>NSExceptionDomains</key>
    <dict>
      <key>localhost</key>
      <dict/>
    </dict>
  </dict>
  <key>DevOpsEndpoint</key>
  <string>http://u:${secret}@81.47.179.119:5499</string>
</dict>
</plist>`;
    const violations = validateIosInfoPlistXml(dirtyPlist, 'test');
    assert.equal(violations.length, 8);
    for (const v of violations) {
      assert.ok(!v.includes(secret), 'Info.plist diagnostic leaked secret');
      assert.ok(!v.includes('81.47.179.119'), 'Info.plist diagnostic leaked host');
    }

    const commentedAtsPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
    <key>NSAllowsLocalNetworking</key><!-- inline comment -->
    <true/>
  </dict>
</dict>
</plist>`;
    const commentedViolations = validateIosInfoPlistXml(commentedAtsPlist, 'test');
    assert.equal(commentedViolations.length, 1);

    const unclosedTagPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false>
  </dict>
</dict>
</plist>`;
    const malformedPlistViolations = validateIosInfoPlistXml(unclosedTagPlist, 'test');
    assert.equal(malformedPlistViolations.length, 1);

    const mismatchedClosingTagPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </other>
</dict>
</plist>`;
    const mismatchedTagViolations = validateIosInfoPlistXml(mismatchedClosingTagPlist, 'test');
    assert.equal(mismatchedTagViolations.length, 1);
  });
});

describe('validateRuntimeStoreEnv & sanitized subprocess checks', () => {
  it('flags enabled dev/cleartext env vars and cleartext EXPO_PUBLIC URLs without disclosing secrets', () => {
    const secret = 'ENV_SECRET_66';
    const envKeySecret = 'ENV_KEY_CRED_SECRET_88';
    const violations = validateRuntimeStoreEnv(
      {
        EXPO_PUBLIC_ENABLE_ZARAGOZA_OPS: 'true',
        EXPO_PUBLIC_API_URL: `http://u:${secret}@81.47.179.119:5499`,
        [`EXPO_PUBLIC_ZARAGOZA_OPS_${envKeySecret}`]: 'true',
        [`EXPO_PUBLIC_URL_${envKeySecret}`]: 'http://81.47.179.119:5499',
      },
      'eas-hook',
    );
    assert.equal(violations.length, 4);
    assert.ok(violations.every((v) => v.includes('<redacted-key>')));
    for (const v of violations) {
      assert.ok(!v.includes(secret), 'env diagnostic leaked secret');
      assert.ok(!v.includes(envKeySecret), 'env diagnostic leaked env key credential');
      assert.ok(!v.includes('81.47.179.119'), 'env diagnostic leaked host');
    }
  });

  it('omits raw stderr and stdout when Expo public config subprocess fails or returns malformed JSON', () => {
    const stderrSecret = 'STDERR_SECRET_123';
    assert.throws(
      () =>
        runSanitizedExec(
          process.execPath,
          ['-e', `console.error('${stderrSecret}'); process.exit(2);`],
          { cwd: REPO_ROOT, env: process.env, label: 'Expo public config check' },
        ),
      (err) =>
        err instanceof SafeHygieneError &&
        err.message.includes('exit status 2') &&
        !err.message.includes(stderrSecret),
    );

    const stdoutSecret = 'STDOUT_SECRET_456';
    assert.throws(
      () =>
        validateExpoPublicConfigCheck(MOBILE_DIR, {
          expoCliPath: 'mock-expo',
          execFn: () => `{"secret":"${stdoutSecret}", invalid`,
        }),
      (err) =>
        err instanceof SafeHygieneError &&
        err.message.includes('Expo public config JSON') &&
        !err.message.includes(stdoutSecret),
    );
  });

  it('validates Expo SDK 58 app.config.ts Android DOM/XML and iOS Info.Debug.plist/pbxproj mods end-to-end with idempotency', async () => {
    const { getConfig } = require(require.resolve('expo/config', { paths: [MOBILE_DIR] }));
    const configPlugins = require(require.resolve('expo/config-plugins', { paths: [MOBILE_DIR] }));
    const xcode = require(require.resolve('xcode', { paths: [MOBILE_DIR] }));
    const plistMod = require(require.resolve('@expo/plist', { paths: [MOBILE_DIR] }));
    const plist = plistMod.default ?? plistMod;
    const tgzPath = require.resolve('expo/template.tgz', { paths: [MOBILE_DIR] });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-mods-e2e-'));
    try {
      execFileSync('tar', ['-xzf', tgzPath, '-C', tmpRoot, 'package/android', 'package/ios'], {
        stdio: 'ignore',
      });
      fs.cpSync(path.join(tmpRoot, 'package', 'android'), path.join(tmpRoot, 'android'), {
        recursive: true,
      });
      fs.cpSync(path.join(tmpRoot, 'package', 'ios'), path.join(tmpRoot, 'ios'), {
        recursive: true,
      });
      fs.rmSync(path.join(tmpRoot, 'package'), { recursive: true, force: true });

      const originalWarn = console.warn;
      const originalLog = console.log;
      console.warn = () => {};
      console.log = () => {};
      try {
        for (let pass = 0; pass < 2; pass += 1) {
          const { exp } = getConfig(MOBILE_DIR, {
            skipSDKVersionRequirement: true,
            isModdedConfig: true,
          });
          const withBase = configPlugins.withDefaultBaseMods(exp, {
            platforms: ['android', 'ios'],
            projectName: 'HelloWorld',
          });
          await configPlugins.evalModsAsync(withBase, {
            projectRoot: tmpRoot,
            platforms: ['android', 'ios'],
            projectName: 'HelloWorld',
          });
        }
      } finally {
        console.warn = originalWarn;
        console.log = originalLog;
      }

      const gradlePath = path.join(tmpRoot, 'android', 'app', 'build.gradle');
      const gradleText = fs.readFileSync(gradlePath, 'utf8');
      assert.equal((gradleText.match(/APARCAO_RELEASE_TRANSPORT_GUARD_START/g) ?? []).length, 1);
      assert.ok(gradleText.startsWith('// APARCAO_RELEASE_TRANSPORT_GUARD_START\n'));
      assert.ok(gradleText.includes('project.pluginManager.withPlugin("com.android.application")'));
      assert.ok(gradleText.includes('val != "false"'));
      assert.ok(gradleText.includes('val == "false"'));
      assert.ok(!gradleText.includes('val.trim()'));
      assert.ok(gradleText.includes('builder.setErrorHandler(new org.xml.sax.ErrorHandler()'));
      assert.deepEqual(validateAndroidBuildGradle(gradleText, 'e2e'), []);

      const mainManifestPath = path.join(tmpRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
      const mainManifestText = fs.readFileSync(mainManifestPath, 'utf8');
      assert.ok(mainManifestText.includes('android:usesCleartextTraffic="false"'));
      assert.deepEqual(validateAndroidManifestXml(mainManifestText, 'e2e'), []);

      const plistPath = path.join(tmpRoot, 'ios', 'HelloWorld', 'Info.plist');
      const plistText = fs.readFileSync(plistPath, 'utf8');
      const parsedStrict = plist.parse(plistText);
      assert.deepEqual(
        { ...parsedStrict.NSAppTransportSecurity },
        { NSAllowsArbitraryLoads: false },
      );
      assert.deepEqual(validateIosInfoPlistXml(plistText, 'e2e'), []);

      const debugPlistPath = path.join(tmpRoot, 'ios', 'HelloWorld', 'Info.Debug.plist');
      assert.equal(fs.existsSync(debugPlistPath), true);
      const debugPlistText = fs.readFileSync(debugPlistPath, 'utf8');
      const parsedDebug = plist.parse(debugPlistText);
      assert.equal(parsedDebug.CFBundleIdentifier, '$(PRODUCT_BUNDLE_IDENTIFIER)');
      assert.deepEqual(
        { ...parsedDebug.NSAppTransportSecurity },
        {
          NSAllowsArbitraryLoads: false,
          NSAllowsLocalNetworking: true,
        },
      );
      assert.deepEqual(validateIosDebugInfoPlistXml(debugPlistText, 'e2e'), []);

      const pbxPath = path.join(tmpRoot, 'ios', 'HelloWorld.xcodeproj', 'project.pbxproj');
      const pbxText = fs.readFileSync(pbxPath, 'utf8');
      const parsedProj = xcode.project(pbxPath);
      parsedProj.parseSync();
      const shellPhases = Object.entries(
        parsedProj.hash.project.objects.PBXShellScriptBuildPhase ?? {},
      ).filter(
        ([k, v]) =>
          !k.endsWith('_comment') &&
          typeof v === 'object' &&
          v !== null &&
          String(v.name ?? '').replace(/^"|"$/g, '') === '[Aparcao] Verify Non-Debug ATS Policy',
      );
      assert.equal(shellPhases.length, 1);
      assert.deepEqual(validateIosXcodeProjectPbxproj(pbxText, 'e2e', { mobileDir: MOBILE_DIR }), []);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects invalid, commented-out, or keyword-only Android build.gradle and iOS project.pbxproj guards and redacts custom Xcode configs', () => {
    const missingGradle = validateAndroidBuildGradle('android {}', 'test');
    assert.ok(missingGradle.length >= 1);

    const cleartextPlaceholder = validateAndroidBuildGradle(
      [
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'manifestPlaceholders = [usesCleartextTraffic: "true"]',
        '// 81.47.179.119',
      ].join('\n'),
      'test',
    );
    assert.equal(cleartextPlaceholder.length, 2);
    for (const v of cleartextPlaceholder) {
      assert.ok(!v.includes('81.47.179.119'));
    }

    const bracketPlaceholderGradle = validateAndroidBuildGradle(
      [
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'android.defaultConfig.manifestPlaceholders["usesCleartextTraffic"] = true',
      ].join('\n'),
      'test-bracket-placeholder',
    );
    assert.equal(bracketPlaceholderGradle.length, 1);

    const propPlaceholderGradle = validateAndroidBuildGradle(
      [
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'android.defaultConfig.manifestPlaceholders.usesCleartextTraffic = true',
      ].join('\n'),
      'test-prop-placeholder',
    );
    assert.equal(propPlaceholderGradle.length, 1);

    const putPlaceholderGradle = validateAndroidBuildGradle(
      [
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        'android.defaultConfig.manifestPlaceholders.put("usesCleartextTraffic", "true")',
      ].join('\n'),
      'test-put-placeholder',
    );
    assert.equal(putPlaceholderGradle.length, 1);

    const commentMentionsGradle = validateAndroidBuildGradle(
      [
        CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
        '// usesCleartextTraffic is true in the debug manifest only',
        '/* manifestPlaceholders = [usesCleartextTraffic: "true"] */',
      ].join('\n'),
      'test-comment-mentions',
    );
    assert.deepEqual(commentMentionsGradle, []);

    const commentOnlyGradle = validateAndroidBuildGradle(
      [
        '// APARCAO_RELEASE_TRANSPORT_GUARD_START',
        '// AparcaoVerifyReleaseTransportTask SingleArtifact.MERGED_MANIFEST.INSTANCE variant.buildType',
        '// setNamespaceAware(true) http://schemas.android.com/apk/res/android xml-*/**/*.xml',
        '// requires explicit android:usesCleartextTraffic=false',
        '// APARCAO_RELEASE_TRANSPORT_GUARD_END',
      ].join('\n'),
      'test',
    );
    assert.equal(commentOnlyGradle.length, 1);

    const blockCommentedGradle = validateAndroidBuildGradle(
      `/*\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}\n*/`,
      'test',
    );
    assert.equal(blockCommentedGradle.length, 1);

    const tripleSingleGradle = validateAndroidBuildGradle(
      `def ignored = '''\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}\n'''`,
      'test-triple-single',
    );
    assert.equal(tripleSingleGradle.length, 1);

    const tripleDoubleGradle = validateAndroidBuildGradle(
      `def ignored = """\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}\n"""`,
      'test-triple-double',
    );
    assert.equal(tripleDoubleGradle.length, 1);

    const dollarSlashyGradle = validateAndroidBuildGradle(
      `def ignored = $/\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}\n/$`,
      'test-dollar-slashy',
    );
    assert.equal(dollarSlashyGradle.length, 1);

    const slashyGradle = validateAndroidBuildGradle(
      `def ignored = /\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}\n/`,
      'test-slashy',
    );
    assert.equal(slashyGradle.length, 1);

    const nestedBlockGradle = validateAndroidBuildGradle(
      `if (false) {\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}\n}`,
      'test-nested-block',
    );
    assert.equal(nestedBlockGradle.length, 1);

    const singleStmtIfGradle = validateAndroidBuildGradle(
      `if (false)\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}`,
      'test-single-stmt-if',
    );
    assert.equal(singleStmtIfGradle.length, 1);

    const earlyReturnGradle = validateAndroidBuildGradle(
      `return\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}`,
      'test-early-return',
    );
    assert.equal(earlyReturnGradle.length, 1);

    const ifTrueReturnGradle = validateAndroidBuildGradle(
      `if (true) { return }\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}`,
      'test-if-true-return',
    );
    assert.equal(ifTrueReturnGradle.length, 1);

    const tryReturnGradle = validateAndroidBuildGradle(
      `try { return } finally {}\n${CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}`,
      'test-try-return',
    );
    assert.equal(tryReturnGradle.length, 1);

    const validPostGuardGroovy = [
      CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
      'apply plugin: "com.android.application"',
      "def comparison = 'x' > /{/",
      "def escapedSingle = 'line1 \\",
      "line2'",
      'def escapedDouble = "line1 \\',
      'line2"',
      'do { } while (false)',
      'def escaped = "a \\" b"',
      'def interpolated = "outer ${\'inner\'} \\"/*"',
      'def ratio = 10 / 2',
      'def pattern = ~/foo\\/bar/',
      '// trailing comment with " and /*',
      '/* block comment with """ and { */',
    ].join('\n');
    assert.deepEqual(validateAndroidBuildGradle(validPostGuardGroovy, 'test-valid-groovy'), []);

    const unwiredGradle = validateAndroidBuildGradle(
      CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK.replace(
        'downstream.dependsOn(verifyTask)',
        '// disabled',
      ),
      'test',
    );
    assert.equal(unwiredGradle.length, 1);

    const missingPbx = validateIosXcodeProjectPbxproj('isa = PBXProject;', 'test', {
      mobileDir: MOBILE_DIR,
    });
    assert.ok(missingPbx.length >= 1);

    const configPlugins = require(require.resolve('expo/config-plugins', { paths: [MOBILE_DIR] }));
    const xcode = require(require.resolve('xcode', { paths: [MOBILE_DIR] }));
    const tgzPath = require.resolve('expo/template.tgz', { paths: [MOBILE_DIR] });
    const templatePbxText = execFileSync(
      'tar',
      ['-xOzf', tgzPath, 'package/ios/HelloWorld.xcodeproj/project.pbxproj'],
      { encoding: 'utf8' },
    );

    const buildPbx = (mutate) => {
      const pbxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-pbx-guard-'));
      try {
        const pbxFile = path.join(pbxTmp, 'project.pbxproj');
        fs.writeFileSync(pbxFile, templatePbxText, 'utf8');
        const proj = xcode.project(pbxFile);
        proj.parseSync();
        const appTarget = proj.getTarget('com.apple.product-type.application');
        const cfgs = configPlugins.IOSConfig.XcodeUtils.getBuildConfigurationsForListId(
          proj,
          String(appTarget.target.buildConfigurationList),
        );
        for (const [, cfg] of cfgs) {
          const cfgName = configPlugins.IOSConfig.XcodeUtils.unquote(String(cfg.name));
          cfg.buildSettings.INFOPLIST_FILE =
            cfgName === 'Debug' ? '"Aparcao/Info.Debug.plist"' : '"Aparcao/Info.plist"';
        }
        mutate(proj, appTarget, cfgs);
        return proj.writeSync();
      } finally {
        fs.rmSync(pbxTmp, { recursive: true, force: true });
      }
    };

    const keywordPhasePbx = buildPbx((proj, appTarget) => {
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/bin/sh',
          shellScript:
            'CONFIGURATION Debug PlistBuddy NSAllowsArbitraryLoads NSAllowsLocalNetworking NSExceptionDomains',
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
    });
    assert.equal(
      validateIosXcodeProjectPbxproj(keywordPhasePbx, 'test-kw', { mobileDir: MOBILE_DIR }).length,
      1,
    );

    const wrongShellPathPbx = buildPbx((proj, appTarget) => {
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/usr/bin/true',
          shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) => line.replace(/\\/g, '\\\\')).join('\\n'),
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
    });
    assert.equal(
      validateIosXcodeProjectPbxproj(wrongShellPathPbx, 'test-shellpath', { mobileDir: MOBILE_DIR })
        .length,
      1,
    );

    const noExitPhasePbx = buildPbx((proj, appTarget) => {
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/bin/sh',
          shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) =>
            line.replace('exit 1', 'true').replace(/\\/g, '\\\\'),
          ).join('\\n'),
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
    });
    assert.equal(
      validateIosXcodeProjectPbxproj(noExitPhasePbx, 'test-noexit', { mobileDir: MOBILE_DIR })
        .length,
      1,
    );

    const secretCfgName = 'SECRET_XCODE_CFG_77';
    const customCfgPbx = buildPbx((proj, appTarget, cfgs) => {
      for (const [, cfg] of cfgs) {
        const cfgName = configPlugins.IOSConfig.XcodeUtils.unquote(String(cfg.name));
        if (cfgName !== 'Debug') {
          cfg.name = `"${secretCfgName}"`;
          cfg.buildSettings.INFOPLIST_FILE = '"Aparcao/Info.Debug.plist"';
        }
      }
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/bin/sh',
          shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) => line.replace(/\\/g, '\\\\')).join('\\n'),
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
    });
    const customCfgViolations = validateIosXcodeProjectPbxproj(customCfgPbx, 'test-cfg-redact', {
      mobileDir: MOBILE_DIR,
    });
    assert.equal(customCfgViolations.length, 1);
    assert.ok(customCfgViolations[0].includes('<redacted-config>'));
    assert.ok(!customCfgViolations[0].includes(secretCfgName));

    const reorderedInputsPbx = buildPbx((proj, appTarget) => {
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/bin/sh',
          shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) => line.replace(/\\/g, '\\\\')).join('\\n'),
          inputPaths: ['"$(SRCROOT)/Other.plist"', '"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
    });
    const reorderedInputsViolations = validateIosXcodeProjectPbxproj(
      reorderedInputsPbx,
      'test-reordered-inputs',
      { mobileDir: MOBILE_DIR },
    );
    assert.equal(reorderedInputsViolations.length, 1);
    assert.ok(reorderedInputsViolations[0].includes('inputPaths[0]'));

    const reorderedOutputsPbx = buildPbx((proj, appTarget) => {
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/bin/sh',
          shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) => line.replace(/\\/g, '\\\\')).join('\\n'),
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: [
            '"$(DERIVED_FILE_DIR)/other.stamp"',
            '"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"',
          ],
        },
      );
    });
    const reorderedOutputsViolations = validateIosXcodeProjectPbxproj(
      reorderedOutputsPbx,
      'test-reordered-outputs',
      { mobileDir: MOBILE_DIR },
    );
    assert.equal(reorderedOutputsViolations.length, 1);
    assert.ok(reorderedOutputsViolations[0].includes('outputPaths[0]'));

    const runOnlyDeploymentPbx = buildPbx((proj, appTarget) => {
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/bin/sh',
          shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) => line.replace(/\\/g, '\\\\')).join('\\n'),
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
      const entry = Object.entries(proj.hash.project.objects.PBXShellScriptBuildPhase ?? {}).find(
        ([k, v]) =>
          !k.endsWith('_comment') &&
          v &&
          typeof v === 'object' &&
          String(v.name ?? '').replace(/^"|"$/g, '') === '[Aparcao] Verify Non-Debug ATS Policy',
      );
      assert.ok(entry);
      entry[1].runOnlyForDeploymentPostprocessing = 1;
    });
    const runOnlyDeploymentViolations = validateIosXcodeProjectPbxproj(
      runOnlyDeploymentPbx,
      'test-run-only-deployment',
      { mobileDir: MOBILE_DIR },
    );
    assert.equal(runOnlyDeploymentViolations.length, 1);
    assert.ok(runOnlyDeploymentViolations[0].includes('runOnlyForDeploymentPostprocessing'));

    const zeroBuildActionMaskPbx = buildPbx((proj, appTarget) => {
      proj.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        '[Aparcao] Verify Non-Debug ATS Policy',
        appTarget.uuid,
        {
          shellPath: '/bin/sh',
          shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) => line.replace(/\\/g, '\\\\')).join('\\n'),
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
      const entry = Object.entries(proj.hash.project.objects.PBXShellScriptBuildPhase ?? {}).find(
        ([k, v]) =>
          !k.endsWith('_comment') &&
          v &&
          typeof v === 'object' &&
          String(v.name ?? '').replace(/^"|"$/g, '') === '[Aparcao] Verify Non-Debug ATS Policy',
      );
      assert.ok(entry);
      entry[1].buildActionMask = 0;
    });
    const zeroBuildActionMaskViolations = validateIosXcodeProjectPbxproj(
      zeroBuildActionMaskPbx,
      'test-zero-build-action-mask',
      { mobileDir: MOBILE_DIR },
    );
    assert.equal(zeroBuildActionMaskViolations.length, 1);
    assert.ok(zeroBuildActionMaskViolations[0].includes('buildActionMask'));
  });

  it('prebuilds each resolved store target in an isolated workspace with per-platform envs and zero repo mutations', () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-per-target-'));
    try {
      const mobileDir = path.join(tmpRepo, 'apps', 'mobile');
      fs.mkdirSync(mobileDir, { recursive: true });
      const initialMobilePkg = JSON.stringify({
        name: 'tmp-mobile',
        scripts: { android: 'expo start --android' },
      });
      fs.writeFileSync(path.join(mobileDir, 'package.json'), initialMobilePkg, 'utf8');
      fs.writeFileSync(
        path.join(mobileDir, 'eas.json'),
        JSON.stringify({
          build: {
            development: {
              distribution: 'internal',
              developmentClient: true,
            },
            production: {
              environment: 'production',
              android: { env: { EXPO_PUBLIC_ANDROID_ONLY: 'android-val' } },
              ios: { env: { EXPO_PUBLIC_IOS_ONLY: 'ios-val' } },
            },
          },
        }),
        'utf8',
      );

      const configPlugins = require(require.resolve('expo/config-plugins', { paths: [MOBILE_DIR] }));
      const xcode = require(require.resolve('xcode', { paths: [MOBILE_DIR] }));
      const tgzPath = require.resolve('expo/template.tgz', { paths: [MOBILE_DIR] });
      const templatePbxText = execFileSync(
        'tar',
        ['-xOzf', tgzPath, 'package/ios/HelloWorld.xcodeproj/project.pbxproj'],
        { encoding: 'utf8' },
      );

      const calls = [];
      const mockExec = (_cmd, args, { cwd, env }) => {
        const platform = args[args.indexOf('--platform') + 1];
        calls.push({
          cwd,
          args,
          platformProp: env['EAS_BUILD_PLATFORM'],
          profileProp: env['EAS_BUILD_PROFILE'],
          androidOnly: env['EXPO_PUBLIC_ANDROID_ONLY'],
          iosOnly: env['EXPO_PUBLIC_IOS_ONLY'],
        });
        assert.notEqual(path.resolve(cwd), path.resolve(mobileDir));

        // Simulate Expo prebuild mutating the temporary copy's package.json
        fs.writeFileSync(
          path.join(cwd, 'package.json'),
          JSON.stringify({ name: 'tmp-mobile', scripts: { android: 'expo run:android' } }),
          'utf8',
        );

        if (platform === 'android') {
          fs.mkdirSync(path.join(cwd, 'android', 'app', 'src', 'main'), { recursive: true });
          fs.writeFileSync(
            path.join(cwd, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
            '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:name=".MainApplication" android:usesCleartextTraffic="false" /></manifest>',
            'utf8',
          );
          fs.writeFileSync(
            path.join(cwd, 'android', 'app', 'build.gradle'),
            CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK,
            'utf8',
          );
        } else if (platform === 'ios') {
          fs.mkdirSync(path.join(cwd, 'ios', 'Aparcao'), { recursive: true });
          fs.mkdirSync(path.join(cwd, 'ios', 'Aparcao.xcodeproj'), { recursive: true });
          fs.writeFileSync(
            path.join(cwd, 'ios', 'Aparcao', 'Info.plist'),
            '<plist version="1.0"><dict><key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><false/></dict></dict></plist>',
            'utf8',
          );
          fs.writeFileSync(
            path.join(cwd, 'ios', 'Aparcao', 'Info.Debug.plist'),
            '<plist version="1.0"><dict><key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><false/><key>NSAllowsLocalNetworking</key><true/></dict></dict></plist>',
            'utf8',
          );
          const pbxPath = path.join(cwd, 'ios', 'Aparcao.xcodeproj', 'project.pbxproj');
          fs.writeFileSync(pbxPath, templatePbxText, 'utf8');
          const proj = xcode.project(pbxPath);
          proj.parseSync();
          const appTarget = proj.getTarget('com.apple.product-type.application');
          const cfgs = configPlugins.IOSConfig.XcodeUtils.getBuildConfigurationsForListId(
            proj,
            String(appTarget.target.buildConfigurationList),
          );
          for (const [, cfg] of cfgs) {
            const cfgName = configPlugins.IOSConfig.XcodeUtils.unquote(String(cfg.name));
            cfg.buildSettings.INFOPLIST_FILE =
              cfgName === 'Debug' ? '"Aparcao/Info.Debug.plist"' : '"Aparcao/Info.plist"';
          }
          proj.addBuildPhase(
            [],
            'PBXShellScriptBuildPhase',
            '[Aparcao] Verify Non-Debug ATS Policy',
            appTarget.uuid,
            {
              shellPath: '/bin/sh',
              shellScript: CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES.map((line) =>
                line.replace(/\\/g, '\\\\'),
              ).join('\\n'),
              inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
              outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
            },
          );
          fs.writeFileSync(pbxPath, proj.writeSync(), 'utf8');
        }
        return '';
      };

      const linuxResult = runPrebuildCheck(tmpRepo, {
        expoCliPath: 'mock-expo',
        execFn: mockExec,
        platformOverride: 'linux',
        skipLibraryScan: true,
      });
      assert.deepEqual(linuxResult.violations, []);
      assert.deepEqual(linuxResult.checkedTargets, ['production.android', 'production.ios']);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].platformProp, 'android');
      assert.equal(calls[0].androidOnly, 'android-val');
      assert.equal(calls[0].iosOnly, undefined);
      assert.equal(calls[1].platformProp, 'ios');
      assert.equal(calls[1].iosOnly, 'ios-val');
      assert.equal(calls[1].androidOnly, undefined);
      assert.equal(fs.readFileSync(path.join(mobileDir, 'package.json'), 'utf8'), initialMobilePkg);
      assert.equal(fs.existsSync(path.join(mobileDir, 'android')), false);
      assert.equal(fs.existsSync(path.join(mobileDir, 'ios')), false);

      calls.length = 0;
      const winResult = runPrebuildCheck(tmpRepo, {
        expoCliPath: 'mock-expo',
        execFn: mockExec,
        platformOverride: 'win32',
        skipLibraryScan: true,
      });
      assert.deepEqual(winResult.violations, []);
      assert.deepEqual(winResult.checkedTargets, ['production.android']);
      assert.deepEqual(winResult.skippedTargets, ['production.ios']);
      assert.equal(calls.length, 1);
      assert.equal(fs.readFileSync(path.join(mobileDir, 'package.json'), 'utf8'), initialMobilePkg);
      assert.equal(fs.existsSync(path.join(mobileDir, 'android')), false);
      assert.equal(fs.existsSync(path.join(mobileDir, 'ios')), false);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('cleans up temporary prebuild workspace if isolated workspace setup fails', () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-prebuild-fail-'));
    const realTmpBase = fs.realpathSync.native(os.tmpdir());
    try {
      const mobileDir = path.join(tmpRepo, 'apps', 'mobile');
      fs.mkdirSync(mobileDir, { recursive: true });
      fs.writeFileSync(
        path.join(mobileDir, 'eas.json'),
        JSON.stringify({ build: { production: { environment: 'production' } } }),
        'utf8',
      );
      // Create a directory at apps/mobile/app.json so copyFileSync fails during setup
      fs.mkdirSync(path.join(mobileDir, 'app.json'), { recursive: true });

      const beforeEntries = fs
        .readdirSync(realTmpBase)
        .filter((name) => name.startsWith('aparcao-prebuild-'));

      assert.throws(() =>
        runPrebuildCheck(tmpRepo, {
          expoCliPath: 'mock-expo',
          execFn: () => '',
          skipLibraryScan: true,
        }),
      );

      const afterEntries = fs
        .readdirSync(realTmpBase)
        .filter((name) => name.startsWith('aparcao-prebuild-'));
      assert.deepEqual(afterEntries, beforeEntries);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('validates live Expo public config in apps/mobile and prints constant success output via CLI', () => {
    const result = validateExpoPublicConfigCheck(MOBILE_DIR);
    assert.equal(result.slug, 'aparcao');
    assert.deepEqual(result.violations, []);

    const stdout = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'check-mobile-native-release.mjs'), '--public-config'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(stdout.trim(), 'Expo public config check passed.');
  });
});
