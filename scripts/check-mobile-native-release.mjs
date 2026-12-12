import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DOMParser } from '@xmldom/xmldom';
import {
  ANDROID_EXPLICIT_RELEASE_TASK_PATTERN,
  FORBIDDEN_PROD_ENV_KEY_PATTERN,
  LEGACY_OPS_HOST,
  SafeHygieneError,
  TRUTHY_ENV_VALUES,
  collectCleartextPaths,
  containsCleartextOrLegacyOps,
  evaluateEasConfig,
  formatSafeEasProfileLabel,
  isGradleCamelAbbreviation,
  isPlainObject,
  readJsonFile,
  splitGradleWords,
  validateStaticExpoConfigObject,
  validateStoreGradleCommand,
} from './check-repo-hygiene.mjs';

const require = createRequire(import.meta.url);
const plistMod = require('@expo/plist');
const plist = plistMod.default ?? plistMod;
const sax = require('sax');
const REPO_ROOT_FALLBACK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ANDROID_XML_NS = 'http://schemas.android.com/apk/res/android';
const ALLOWED_XMLNS_URI_PATTERN = /^http:\/\/(?:schemas\.android\.com|www\.w3\.org)\//i;

const FORBIDDEN_ATS_BOOL_KEYS = [
  'NSAllowsArbitraryLoads',
  'NSAllowsArbitraryLoadsInWebContent',
  'NSAllowsArbitraryLoadsForMedia',
  'NSAllowsLocalNetworking',
  'NSExceptionAllowsInsecureHTTPLoads',
  'NSThirdPartyExceptionAllowsInsecureHTTPLoads',
];

const LEGACY_OPS_HOST_PARTS = LEGACY_OPS_HOST.split('.');

export const CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK = [
  '// APARCAO_RELEASE_TRANSPORT_GUARD_START',
  'abstract class AparcaoVerifyReleaseTransportTask extends org.gradle.api.DefaultTask {',
  '    @org.gradle.api.tasks.InputFile',
  '    @org.gradle.api.tasks.PathSensitive(org.gradle.api.tasks.PathSensitivity.RELATIVE)',
  '    abstract org.gradle.api.file.RegularFileProperty getMergedManifest()',
  '',
  '    @org.gradle.api.tasks.InputFiles',
  '    @org.gradle.api.tasks.PathSensitive(org.gradle.api.tasks.PathSensitivity.RELATIVE)',
  '    @org.gradle.api.tasks.Optional',
  '    abstract org.gradle.api.file.ConfigurableFileCollection getXmlResources()',
  '',
  '    @org.gradle.api.tasks.OutputFile',
  '    abstract org.gradle.api.file.RegularFileProperty getVerificationStamp()',
  '',
  '    private static org.w3c.dom.Document parseXmlStrict(String xmlText, String failureMessage) {',
  '        try {',
  '            def factory = javax.xml.parsers.DocumentBuilderFactory.newInstance()',
  '            factory.setNamespaceAware(true)',
  '            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true)',
  '            factory.setFeature("http://xml.org/sax/features/external-general-entities", false)',
  '            factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false)',
  '            factory.setXIncludeAware(false)',
  '            factory.setExpandEntityReferences(false)',
  '            def builder = factory.newDocumentBuilder()',
  '            builder.setErrorHandler(new org.xml.sax.ErrorHandler() {',
  '                void warning(org.xml.sax.SAXParseException e) throws org.xml.sax.SAXException {}',
  '                void error(org.xml.sax.SAXParseException e) throws org.xml.sax.SAXException { throw e }',
  '                void fatalError(org.xml.sax.SAXParseException e) throws org.xml.sax.SAXException { throw e }',
  '            })',
  '            def bytes = xmlText.getBytes(java.nio.charset.StandardCharsets.UTF_8)',
  '            return builder.parse(new java.io.ByteArrayInputStream(bytes))',
  '        } catch (Exception ignored) {',
  '            throw new org.gradle.api.GradleException(failureMessage)',
  '        }',
  '    }',
  '',
  '    private static void verifyDomTransportSafety(org.w3c.dom.Document doc, String sourceLabel, boolean isManifest, String forbiddenOpsHost) {',
  '        def androidNs = "http://schemas.android.com/apk/res/android"',
  '        def allowedXmlnsPattern = ~/(?i)^http:\\/\\/(?:schemas\\.android\\.com|www\\.w3\\.org)\\/.*/',
  '        def nodes = doc.getElementsByTagNameNS("*", "*")',
  '        boolean foundApplication = false',
  '        for (int i = 0; i < nodes.getLength(); i++) {',
  '            def node = nodes.item(i)',
  '            def nodeLocalName = (node.getLocalName() ?: node.getNodeName())',
  '            boolean isApplicationElement = isManifest && nodeLocalName == "application"',
  '            boolean appHasExplicitFalseCleartext = false',
  '            if (isApplicationElement) {',
  '                foundApplication = true',
  '            }',
  '            def attrs = node.getAttributes()',
  '            if (attrs != null) {',
  '                for (int j = 0; j < attrs.getLength(); j++) {',
  '                    def attr = attrs.item(j)',
  '                    def ns = attr.getNamespaceURI()',
  '                    def localName = (attr.getLocalName() ?: attr.getName())',
  '                    def qName = attr.getName()',
  '                    def val = attr.getValue() ?: ""',
  '                    if (qName == "xmlns" || qName.startsWith("xmlns:")) {',
  '                        if (val.contains(forbiddenOpsHost) || (val.toLowerCase(java.util.Locale.ROOT).contains("http://") && !allowedXmlnsPattern.matcher(val).find())) {',
  '                            throw new org.gradle.api.GradleException("Aparcao release transport guard rejected cleartext xmlns URI in " + sourceLabel + ".")',
  '                        }',
  '                        continue',
  '                    }',
  '                    if (isManifest) {',
  '                        if (ns == androidNs || ns == null) {',
  '                            if (localName.equalsIgnoreCase("usesCleartextTraffic") && val != "false") {',
  '                                throw new org.gradle.api.GradleException("Aparcao release transport guard rejected non-false usesCleartextTraffic in " + sourceLabel + ".")',
  '                            }',
  '                            if (isApplicationElement && ns == androidNs && localName == "usesCleartextTraffic" && val == "false") {',
  '                                appHasExplicitFalseCleartext = true',
  '                            }',
  '                            if (localName.equalsIgnoreCase("networkSecurityConfig")) {',
  '                                throw new org.gradle.api.GradleException("Aparcao release transport guard rejected networkSecurityConfig in " + sourceLabel + ".")',
  '                            }',
  '                        }',
  '                    } else {',
  '                        if (localName.equalsIgnoreCase("cleartextTrafficPermitted") && val != "false") {',
  '                            throw new org.gradle.api.GradleException("Aparcao release transport guard rejected cleartextTrafficPermitted in " + sourceLabel + ".")',
  '                        }',
  '                    }',
  '                    if (val.toLowerCase(java.util.Locale.ROOT).contains("http://") || val.contains(forbiddenOpsHost)) {',
  '                        throw new org.gradle.api.GradleException("Aparcao release transport guard rejected cleartext http:// URL in " + sourceLabel + ".")',
  '                    }',
  '                }',
  '            }',
  '            if (isApplicationElement && !appHasExplicitFalseCleartext) {',
  '                throw new org.gradle.api.GradleException("Aparcao release transport guard requires explicit android:usesCleartextTraffic=false in " + sourceLabel + ".")',
  '            }',
  '            def children = node.getChildNodes()',
  '            if (children != null) {',
  '                for (int c = 0; c < children.getLength(); c++) {',
  '                    def child = children.item(c)',
  '                    def nodeType = child.getNodeType()',
  '                    if (nodeType == org.w3c.dom.Node.TEXT_NODE || nodeType == org.w3c.dom.Node.CDATA_SECTION_NODE) {',
  '                        def textVal = child.getNodeValue() ?: ""',
  '                        if (textVal.toLowerCase(java.util.Locale.ROOT).contains("http://") || textVal.contains(forbiddenOpsHost)) {',
  '                            throw new org.gradle.api.GradleException("Aparcao release transport guard rejected cleartext http:// text in " + sourceLabel + ".")',
  '                        }',
  '                    }',
  '                }',
  '            }',
  '        }',
  '        if (isManifest && !foundApplication) {',
  '            throw new org.gradle.api.GradleException("Aparcao release transport guard requires explicit android:usesCleartextTraffic=false in " + sourceLabel + ".")',
  '        }',
  '    }',
  '',
  '    @org.gradle.api.tasks.TaskAction',
  '    void verify() {',
  '        def manifestFile = getMergedManifest().get().asFile',
  '        if (!manifestFile.isFile()) {',
  '            throw new org.gradle.api.GradleException("Aparcao release transport guard could not find merged AndroidManifest.")',
  '        }',
  `        def forbiddenOpsHost = ["${LEGACY_OPS_HOST_PARTS.join('", "')}"].join(".")`,
  '        def manifestText = manifestFile.getText("UTF-8")',
  '        if (manifestText.contains(forbiddenOpsHost)) {',
  '            throw new org.gradle.api.GradleException("Aparcao release transport guard rejected legacy OPS host in merged AndroidManifest.")',
  '        }',
  '        def manifestDoc = parseXmlStrict(manifestText, "Aparcao release transport guard could not parse merged AndroidManifest.")',
  '        verifyDomTransportSafety(manifestDoc, "merged AndroidManifest", true, forbiddenOpsHost)',
  '',
  '        for (java.io.File xmlFile : getXmlResources().getFiles()) {',
  '            if (!xmlFile.isFile()) {',
  '                continue',
  '            }',
  '            def rawXml = xmlFile.getText("UTF-8")',
  '            if (rawXml.contains(forbiddenOpsHost)) {',
  '                throw new org.gradle.api.GradleException("Aparcao release transport guard rejected legacy OPS host in Android XML resource.")',
  '            }',
  '            def xmlDoc = parseXmlStrict(rawXml, "Aparcao release transport guard could not parse Android XML resource.")',
  '            verifyDomTransportSafety(xmlDoc, "Android XML resource", false, forbiddenOpsHost)',
  '        }',
  '',
  '        def outFile = getVerificationStamp().get().asFile',
  '        outFile.getParentFile().mkdirs()',
  '        outFile.setText("verified\\n", "UTF-8")',
  '    }',
  '}',
  '',
  'project.pluginManager.withPlugin("com.android.application") {',
  '    def androidComponentsExt = project.extensions.getByName("androidComponents")',
  '    def appExt = project.extensions.findByName("android")',
  '    androidComponentsExt.onVariants(androidComponentsExt.selector().all()) { variant ->',
  '        if (variant.buildType != null && (variant.buildType.equalsIgnoreCase("debug") || variant.buildType.equalsIgnoreCase("debugOptimized"))) {',
  '            return',
  '        }',
  '        def activeSourceSets = new java.util.LinkedHashSet<String>()',
  '        activeSourceSets.add("main")',
  '        if (variant.buildType != null && !variant.buildType.isEmpty()) {',
  '            activeSourceSets.add(variant.buildType)',
  '        }',
  '        if (variant.flavorName != null && !variant.flavorName.isEmpty()) {',
  '            activeSourceSets.add(variant.flavorName)',
  '        }',
  '        if (variant.productFlavors != null) {',
  '            variant.productFlavors.each { flavorPair ->',
  '                if (flavorPair?.second != null && !flavorPair.second.isEmpty()) {',
  '                    activeSourceSets.add(flavorPair.second)',
  '                }',
  '            }',
  '        }',
  '        if (variant.name != null && !variant.name.isEmpty()) {',
  '            activeSourceSets.add(variant.name)',
  '        }',
  '        def capVariant = variant.name.substring(0, 1).toUpperCase(java.util.Locale.ROOT) + variant.name.substring(1)',
  '        def verifyTask = project.tasks.register("verify" + capVariant + "ReleaseTransportSecurity", AparcaoVerifyReleaseTransportTask) { task ->',
  '            task.mergedManifest.set(variant.artifacts.get(com.android.build.api.artifact.SingleArtifact.MERGED_MANIFEST.INSTANCE))',
  '            activeSourceSets.each { sourceSetName ->',
  '                def ss = appExt?.sourceSets?.findByName(sourceSetName)',
  '                if (ss != null) {',
  '                    ss.res.srcDirs.each { resDir ->',
  '                        task.xmlResources.from(project.fileTree(resDir) {',
  '                            include("xml/**/*.xml", "xml-*/**/*.xml")',
  '                        })',
  '                    }',
  '                } else {',
  '                    task.xmlResources.from(project.fileTree("src/" + sourceSetName + "/res") {',
  '                        include("xml/**/*.xml", "xml-*/**/*.xml")',
  '                    })',
  '                }',
  '            }',
  '            task.verificationStamp.set(project.layout.buildDirectory.file("intermediates/aparcao_transport_guard/" + variant.name + "/verified.txt"))',
  '        }',
  '        def watchedTaskNames = [',
  '            "process" + capVariant + "Resources",',
  '            "package" + capVariant,',
  '            "bundle" + capVariant,',
  '            "assemble" + capVariant,',
  '            "package" + capVariant + "Bundle"',
  '        ] as Set',
  '        project.tasks.matching { t -> watchedTaskNames.contains(t.name) }.configureEach { downstream ->',
  '            downstream.dependsOn(verifyTask)',
  '        }',
  '    }',
  '}',
  '// APARCAO_RELEASE_TRANSPORT_GUARD_END',
].join('\n');

export const CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES = [
  'set -eu',
  'PLIST="${SCRIPT_INPUT_FILE_0:-${TARGET_BUILD_DIR}/${INFOPLIST_PATH}}"',
  'STAMP="${SCRIPT_OUTPUT_FILE_0:-${DERIVED_FILE_DIR}/aparcao-ats-verified.stamp}"',
  'PLISTBUDDY="/usr/libexec/PlistBuddy"',
  'if [ ! -f "$PLIST" ]; then',
  '  echo "error: Aparcao ATS guard could not find compiled Info.plist" >&2',
  '  exit 1',
  'fi',
  'if [ "$CONFIGURATION" != "Debug" ]; then',
  '  for KEY in NSAllowsArbitraryLoads NSAllowsArbitraryLoadsInWebContent NSAllowsArbitraryLoadsForMedia NSAllowsLocalNetworking NSExceptionAllowsInsecureHTTPLoads NSThirdPartyExceptionAllowsInsecureHTTPLoads; do',
  '    VAL=$("$PLISTBUDDY" -c "Print :NSAppTransportSecurity:$KEY" "$PLIST" 2>/dev/null || true)',
  '    if [ -n "$VAL" ] && [ "$VAL" != "false" ]; then',
  '      echo "error: Aparcao ATS guard rejected enabled NSAppTransportSecurity:$KEY in non-Debug build" >&2',
  '      exit 1',
  '    fi',
  '  done',
  '  if "$PLISTBUDDY" -c "Print :NSAppTransportSecurity:NSExceptionDomains" "$PLIST" >/dev/null 2>&1; then',
  '    echo "error: Aparcao ATS guard rejected NSExceptionDomains in non-Debug build" >&2',
  '    exit 1',
  '  fi',
  '  if ! "$PLISTBUDDY" -c "Print :NSAppTransportSecurity:NSAllowsArbitraryLoads" "$PLIST" >/dev/null 2>&1; then',
  '    echo "error: Aparcao ATS guard requires NSAppTransportSecurity:NSAllowsArbitraryLoads=false in non-Debug build" >&2',
  '    exit 1',
  '  fi',
  'fi',
  'mkdir -p "$(dirname "$STAMP")"',
  'printf "verified\\n" > "$STAMP"',
];

function encodeCanonicalIosPbxprojScript(lines) {
  return lines.map((line) => line.replace(/\\/g, '\\\\').replace(/"/g, '\\"')).join('\\n');
}

const SAFE_ANDROID_SOURCE_SET_LABELS = new Set(['main', 'release']);
const SAFE_XCODE_CONFIG_LABELS = new Set(['Debug', 'Release']);

function formatSafeSourceSetLabel(name) {
  return SAFE_ANDROID_SOURCE_SET_LABELS.has(name) ? name : '<redacted-source-set>';
}

function formatSafeXcodeConfigLabel(name) {
  return SAFE_XCODE_CONFIG_LABELS.has(name) ? name : '<redacted-config>';
}

const EXCLUDED_ANDROID_SOURCE_SETS = new Set([
  'debug',
  'debugoptimized',
  'test',
  'androidtest',
  'testdebug',
  'androidtestdebug',
  'testrelease',
  'androidtestrelease',
]);

const APPLE_PLIST_DOCTYPE_PATTERN =
  /<!DOCTYPE\s+plist\s+PUBLIC\s+"-\/\/Apple(?: Computer)?\/\/DTD PLIST 1\.0\/\/EN"\s+"https?:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd"\s*>/i;

export function isNonDebugAndroidSourceSet(dirName) {
  const trimmed = String(dirName ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (!lower) {
    return false;
  }
  if (EXCLUDED_ANDROID_SOURCE_SETS.has(lower)) {
    return false;
  }
  if (/^(?:test|androidTest)[A-Z0-9_]/.test(trimmed)) {
    return false;
  }
  if (/(?:UnitTest|AndroidTest)$/.test(trimmed)) {
    return false;
  }
  return true;
}

function getVariantContiguousComponents(variantName) {
  const lowerVariant = String(variantName ?? '').toLowerCase();
  if (!lowerVariant) {
    return new Set();
  }
  const segments = String(variantName)
    .split(/(?=[A-Z])/)
    .map((s) => s.toLowerCase())
    .filter(Boolean);
  const components = new Set(
    EXCLUDED_ANDROID_SOURCE_SETS.has(lowerVariant) ? [] : [lowerVariant],
  );
  for (let i = 0; i < segments.length; i += 1) {
    let joined = '';
    for (let j = i; j < segments.length; j += 1) {
      joined += segments[j];
      if (!EXCLUDED_ANDROID_SOURCE_SETS.has(joined)) {
        components.add(joined);
      }
    }
  }
  return components;
}

export function resolveEffectiveAndroidSourceSets({ availableSourceSets, gradleCommand } = {}) {
  const available = Array.isArray(availableSourceSets) ? availableSourceSets : [];
  if (available.length === 0) {
    return [];
  }

  let selectsAllVariants = false;
  const parsedVariants = [];
  if (typeof gradleCommand === 'string' && gradleCommand.trim().length > 0) {
    const storeValidation = validateStoreGradleCommand(gradleCommand);
    if (!storeValidation.valid) {
      selectsAllVariants = true;
    } else {
      for (const task of storeValidation.parsed.effectiveSelectedTasks) {
        if (task.taskName === 'clean') {
          continue;
        }
        const taskMatch = ANDROID_EXPLICIT_RELEASE_TASK_PATTERN.exec(task.taskName);
        if (taskMatch && taskMatch[1]) {
          parsedVariants.push(`${taskMatch[1][0].toLowerCase()}${taskMatch[1].slice(1)}`);
        } else {
          selectsAllVariants = true;
        }
      }
    }
  }

  if (!selectsAllVariants && parsedVariants.length > 0) {
    const availableLower = new Set(available.map((s) => String(s).toLowerCase()));
    const effectiveLower = new Set(['main']);

    for (const variant of parsedVariants) {
      const words = splitGradleWords(variant);
      const flavorWords = words.slice(0, -1);
      if (flavorWords.length === 0) {
        selectsAllVariants = true;
        break;
      }
      const combinedFlavor = flavorWords.join('');
      const hasExactVariant = availableLower.has(variant.toLowerCase());
      const hasExactCombinedFlavor = availableLower.has(combinedFlavor);
      const hasAllFlavorWords = flavorWords.every((w) => availableLower.has(w));
      if (!hasExactVariant && !hasExactCombinedFlavor && !hasAllFlavorWords) {
        selectsAllVariants = true;
        break;
      }
      for (const comp of getVariantContiguousComponents(variant)) {
        effectiveLower.add(comp);
      }
    }

    if (!selectsAllVariants) {
      for (const dir of available) {
        const dirLower = String(dir).toLowerCase();
        if (
          EXCLUDED_ANDROID_SOURCE_SETS.has(dirLower) ||
          effectiveLower.has(dirLower) ||
          !isNonDebugAndroidSourceSet(dir)
        ) {
          continue;
        }
        const dirWords = splitGradleWords(dir);
        for (const variant of parsedVariants) {
          const words = splitGradleWords(variant);
          const flavorWords = words.slice(0, -1);
          if (
            isGradleCamelAbbreviation(variant, dir) ||
            (flavorWords.length > 0 &&
              dirWords.some((dw) => flavorWords.some((fw) => dw.startsWith(fw) && dw !== fw)))
          ) {
            selectsAllVariants = true;
            break;
          }
        }
        if (selectsAllVariants) {
          break;
        }
      }
    }

    if (!selectsAllVariants) {
      return available.filter((dir) => {
        const lower = String(dir).toLowerCase();
        return !EXCLUDED_ANDROID_SOURCE_SETS.has(lower) && effectiveLower.has(lower);
      });
    }
  }

  return available.filter((dir) => isNonDebugAndroidSourceSet(dir));
}

export function runSanitizedExec(command, args, { cwd, env, label }) {
  try {
    return execFileSync(command, args, {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const status =
      typeof error?.status === 'number'
        ? String(error.status)
        : error?.signal
          ? `signal:${error.signal}`
          : 'unknown';
    throw new SafeHygieneError(`${label} failed with exit status ${status}`);
  }
}

function resolveExpoCliPath(mobileDir) {
  try {
    return require.resolve('expo/bin/cli', { paths: [mobileDir, REPO_ROOT_FALLBACK] });
  } catch {
    throw new SafeHygieneError('Unable to locate Expo CLI in apps/mobile');
  }
}

export function validateExpoPublicConfigCheck(mobileDir, options = {}) {
  const execFn = options.execFn ?? runSanitizedExec;
  const expoCliPath = options.expoCliPath ?? resolveExpoCliPath(mobileDir);

  const stdout = execFn(
    process.execPath,
    [expoCliPath, 'config', '--type', 'public', '--json'],
    {
      cwd: mobileDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        EAS_BUILD: 'true',
        EAS_BUILD_PROFILE: 'production',
      },
      label: 'Expo public config check',
    },
  );

  let cfg;
  try {
    cfg = JSON.parse(stdout);
  } catch {
    throw new SafeHygieneError('Failed to parse Expo public config JSON output');
  }

  const violations = [];
  if (!isPlainObject(cfg)) {
    violations.push('Expo public config output must be a JSON object');
    return { slug: '', version: '', violations };
  }

  if (typeof cfg.slug !== 'string' || cfg.slug.trim().length === 0) {
    violations.push('Expo public config missing required "slug"');
  }
  if (typeof cfg.ios?.bundleIdentifier !== 'string' || cfg.ios.bundleIdentifier.trim().length === 0) {
    violations.push('Expo public config missing required "ios.bundleIdentifier"');
  }
  if (typeof cfg.android?.package !== 'string' || cfg.android.package.trim().length === 0) {
    violations.push('Expo public config missing required "android.package"');
  }

  validateStaticExpoConfigObject(cfg, 'expo(public:production)', violations);

  const ats = cfg.ios?.infoPlist?.NSAppTransportSecurity;
  if (!isPlainObject(ats) || ats.NSAllowsArbitraryLoads !== false) {
    violations.push(
      'Expo public config must enforce ios.infoPlist.NSAppTransportSecurity.NSAllowsArbitraryLoads=false in production',
    );
  }

  return {
    slug: typeof cfg.slug === 'string' ? cfg.slug : '',
    version: typeof cfg.version === 'string' ? cfg.version : '',
    violations,
  };
}

function parseXmlStrict(xmlText, options = {}) {
  if (typeof xmlText !== 'string' || xmlText.trim().length === 0) {
    throw new Error('Empty XML input');
  }
  const withoutBom = xmlText.replace(/^\uFEFF/, '');
  if (/<!ENTITY\b/i.test(withoutBom)) {
    throw new Error('ENTITY declarations are forbidden');
  }

  const normalizedXml = options.allowApplePlistDoctype
    ? withoutBom.replace(APPLE_PLIST_DOCTYPE_PATTERN, '')
    : withoutBom;

  if (/<!DOCTYPE\b/i.test(normalizedXml)) {
    throw new Error('DOCTYPE declarations are forbidden');
  }

  const saxParser = sax.parser(true, { xmlns: true });
  saxParser.onerror = (err) => {
    throw err;
  };
  saxParser.write(normalizedXml).close();

  const parser = new DOMParser({
    errorHandler: {
      warning(msg) {
        throw new Error(String(msg));
      },
      error(msg) {
        throw new Error(String(msg));
      },
      fatalError(msg) {
        throw new Error(String(msg));
      },
    },
  });

  const doc = parser.parseFromString(normalizedXml, 'text/xml');
  if (!doc?.documentElement) {
    throw new Error('Missing root XML element');
  }
  return doc;
}

function inspectAndroidDomTransport({ doc, label, isManifest }) {
  const issues = new Set();
  const elements = doc.getElementsByTagName('*');

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    const attrs = el?.attributes;
    if (attrs) {
      for (let j = 0; j < attrs.length; j += 1) {
        const attr = attrs[j];
        if (!attr) {
          continue;
        }
        const qName = String(attr.name ?? '');
        const localName = String(attr.localName ?? qName).toLowerCase();
        const nsUri = attr.namespaceURI ?? null;
        const val = String(attr.value ?? '');

        if (qName === 'xmlns' || qName.startsWith('xmlns:')) {
          const isAllowed = ALLOWED_XMLNS_URI_PATTERN.test(val) && !val.includes(LEGACY_OPS_HOST);
          if (!isAllowed && containsCleartextOrLegacyOps(val)) {
            issues.add(`${label}: contains forbidden cleartext xmlns URI or legacy OPS host`);
          }
          continue;
        }

        if (isManifest) {
          if (nsUri === ANDROID_XML_NS || nsUri === null) {
            if (localName === 'usescleartexttraffic' && val !== 'false') {
              issues.add(`${label}: AndroidManifest.xml must not set non-false usesCleartextTraffic`);
            }
            if (localName === 'networksecurityconfig') {
              issues.add(`${label}: AndroidManifest.xml sets networkSecurityConfig`);
            }
          }
        } else if (localName === 'cleartexttrafficpermitted' && val !== 'false') {
          issues.add(`${label}: enables cleartextTrafficPermitted`);
        }

        if (containsCleartextOrLegacyOps(val)) {
          issues.add(`${label}: contains cleartext http:// URL or legacy OPS host`);
        }
      }
    }

    const childNodes = el?.childNodes;
    if (childNodes) {
      for (let c = 0; c < childNodes.length; c += 1) {
        const child = childNodes[c];
        if (child && (child.nodeType === 3 || child.nodeType === 4)) {
          const textVal = String(child.nodeValue ?? '');
          if (containsCleartextOrLegacyOps(textVal)) {
            issues.add(`${label}: contains cleartext http:// URL or legacy OPS host`);
          }
        }
      }
    }
  }

  return [...issues];
}

export function validateAndroidManifestXml(xmlText, label, options = {}) {
  const requireApplication = options.requireApplication ?? true;
  const requireExplicitCleartextFalse =
    options.requireExplicitCleartextFalse ?? requireApplication;
  const violations = [];
  if (typeof xmlText !== 'string') {
    violations.push(`${label}: invalid or unreadable AndroidManifest.xml`);
    return violations;
  }

  if (xmlText.includes(LEGACY_OPS_HOST)) {
    violations.push(`${label}: AndroidManifest.xml contains forbidden legacy OPS host`);
  }

  let doc;
  try {
    doc = parseXmlStrict(xmlText);
  } catch {
    violations.push(`${label}: invalid or malformed AndroidManifest.xml`);
    return violations;
  }

  const rootName = String(doc.documentElement.localName ?? doc.documentElement.tagName ?? '').toLowerCase();
  if (rootName !== 'manifest') {
    violations.push(`${label}: AndroidManifest.xml root element must be <manifest>`);
    return violations;
  }

  const appElements = Array.from(doc.getElementsByTagName('*')).filter(
    (el) => String(el.localName ?? el.tagName ?? '') === 'application',
  );
  if (requireApplication && appElements.length === 0) {
    violations.push(`${label}: missing <application> in AndroidManifest.xml`);
    return violations;
  }

  if (requireExplicitCleartextFalse) {
    for (const appEl of appElements) {
      let hasAttr = false;
      const attrs = appEl?.attributes;
      if (attrs) {
        for (let i = 0; i < attrs.length; i += 1) {
          const attr = attrs[i];
          if (
            attr &&
            attr.namespaceURI === ANDROID_XML_NS &&
            String(attr.localName ?? '') === 'usesCleartextTraffic'
          ) {
            hasAttr = true;
            break;
          }
        }
      }
      if (!hasAttr) {
        violations.push(
          `${label}: AndroidManifest.xml must explicitly set android:usesCleartextTraffic="false" on <application>`,
        );
      }
    }
  }

  violations.push(
    ...inspectAndroidDomTransport({
      doc,
      label: `${label}: AndroidManifest.xml`,
      isManifest: true,
    }),
  );

  return violations;
}

function collectXmlFiles(dirPath, outFiles) {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectXmlFiles(fullPath, outFiles);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
      outFiles.push(fullPath);
    }
  }
}

export function validateAndroidSourceSetResXml(srcDir, baseDir, label, options = {}) {
  const violations = [];
  if (!fs.existsSync(srcDir)) {
    return violations;
  }

  const availableSourceSets = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const effectiveSourceSets = resolveEffectiveAndroidSourceSets({
    availableSourceSets,
    gradleCommand: options.gradleCommand,
  });

  const xmlFiles = [];
  for (const variantName of effectiveSourceSets) {
    const resDir = path.join(srcDir, variantName, 'res');
    if (!fs.existsSync(resDir)) {
      continue;
    }
    for (const resEntry of fs.readdirSync(resDir, { withFileTypes: true })) {
      if (resEntry.isDirectory() && /^xml(?:-.+)?$/i.test(resEntry.name)) {
        collectXmlFiles(path.join(resDir, resEntry.name), xmlFiles);
      }
    }
  }

  void baseDir;
  for (const filePath of xmlFiles) {
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      violations.push(`${label}: unreadable Android XML resource <redacted-path>`);
      continue;
    }

    if (content.includes(LEGACY_OPS_HOST)) {
      violations.push(`${label}: Android resource <redacted-path> contains forbidden legacy OPS host`);
    }

    let doc;
    try {
      doc = parseXmlStrict(content);
    } catch {
      violations.push(`${label}: malformed Android XML resource <redacted-path>`);
      continue;
    }

    violations.push(
      ...inspectAndroidDomTransport({
        doc,
        label: `${label}: Android resource <redacted-path>`,
        isManifest: false,
      }),
    );
  }

  return violations;
}

export function validateAndroidResXmlFiles(androidDir, label, options = {}) {
  return validateAndroidSourceSetResXml(
    path.join(androidDir, 'app', 'src'),
    androidDir,
    label,
    options,
  );
}

function stripGroovyComments(source) {
  const out = [];
  let idx = 0;
  while (idx < source.length) {
    const ch = source[idx];
    const next = source[idx + 1] ?? '';

    if (ch === '/' && next === '/') {
      out.push(' ');
      idx += 2;
      while (idx < source.length && source[idx] !== '\n') {
        idx += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      let sawNewline = false;
      idx += 2;
      while (idx < source.length) {
        if (source[idx] === '\n') {
          sawNewline = true;
        }
        if (source[idx] === '*' && source[idx + 1] === '/') {
          idx += 2;
          break;
        }
        idx += 1;
      }
      out.push(sawNewline ? '\n' : ' ');
      continue;
    }

    if (source.startsWith("'''", idx)) {
      out.push("'''");
      idx += 3;
      while (idx < source.length) {
        if (source[idx] === '\\' && idx + 1 < source.length) {
          out.push(source[idx], source[idx + 1]);
          idx += 2;
          continue;
        }
        if (source.startsWith("'''", idx)) {
          out.push("'''");
          idx += 3;
          break;
        }
        out.push(source[idx]);
        idx += 1;
      }
      continue;
    }

    if (source.startsWith('"""', idx)) {
      out.push('"""');
      idx += 3;
      while (idx < source.length) {
        if (source[idx] === '\\' && idx + 1 < source.length) {
          out.push(source[idx], source[idx + 1]);
          idx += 2;
          continue;
        }
        if (source.startsWith('"""', idx)) {
          out.push('"""');
          idx += 3;
          break;
        }
        out.push(source[idx]);
        idx += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(quote);
      idx += 1;
      while (idx < source.length) {
        if (source[idx] === '\\' && idx + 1 < source.length) {
          out.push(source[idx], source[idx + 1]);
          idx += 2;
          continue;
        }
        out.push(source[idx]);
        if (source[idx] === quote || source[idx] === '\n') {
          idx += 1;
          break;
        }
        idx += 1;
      }
      continue;
    }

    if (ch === '$' && next === '/') {
      out.push('$/');
      idx += 2;
      while (idx < source.length) {
        if (source[idx] === '$' && (source[idx + 1] === '$' || source[idx + 1] === '/')) {
          out.push(source[idx], source[idx + 1]);
          idx += 2;
          continue;
        }
        if (source[idx] === '/' && source[idx + 1] === '$') {
          out.push('/$');
          idx += 2;
          break;
        }
        out.push(source[idx]);
        idx += 1;
      }
      continue;
    }

    out.push(ch);
    idx += 1;
  }
  return out.join('');
}

function hasCleartextManifestPlaceholder(source) {
  const uncommented = stripGroovyComments(source);
  return /(?:(?:['"]usesCleartextTraffic['"]|\busesCleartextTraffic\b)\s*(?:\]\s*=\s*|[:=]\s*)|\.put\s*\(\s*['"]usesCleartextTraffic['"]\s*,\s*)(?:['"]true['"]|\bBoolean\.TRUE\b|\btrue\b)/i.test(
    uncommented,
  );
}

export function validateAndroidBuildGradle(gradleText, label) {
  const violations = [];
  if (typeof gradleText !== 'string' || gradleText.length === 0) {
    violations.push(`${label}: missing or unreadable android/app/build.gradle`);
    return violations;
  }

  const normalized = gradleText.replace(/\r\n/g, '\n');

  if (normalized.includes(LEGACY_OPS_HOST)) {
    violations.push(`${label}: android/app/build.gradle contains forbidden legacy OPS host`);
  }

  const startMarker = '// APARCAO_RELEASE_TRANSPORT_GUARD_START';
  const endMarker = '// APARCAO_RELEASE_TRANSPORT_GUARD_END';
  const startCount = normalized.split(startMarker).length - 1;
  const endCount = normalized.split(endMarker).length - 1;
  const startIdx = normalized.indexOf(startMarker);
  const endIdx = normalized.indexOf(endMarker);

  if (startCount !== 1 || endCount !== 1 || startIdx !== 0 || endIdx <= startIdx) {
    violations.push(
      `${label}: android/app/build.gradle must start with a single canonical executable release transport guard block`,
    );
    if (hasCleartextManifestPlaceholder(normalized)) {
      violations.push(`${label}: android/app/build.gradle must not enable cleartext manifestPlaceholders`);
    }
    return violations;
  }

  const endPos = endIdx + endMarker.length;
  const guardedBlock = normalized.slice(0, endPos);

  if (
    guardedBlock !== CANONICAL_ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK ||
    (endPos < normalized.length && normalized[endPos] !== '\n')
  ) {
    violations.push(
      `${label}: android/app/build.gradle release transport guard block does not match the canonical executable guard`,
    );
  }

  const outsideGuard = normalized.slice(endPos);
  if (hasCleartextManifestPlaceholder(outsideGuard)) {
    violations.push(`${label}: android/app/build.gradle must not enable cleartext manifestPlaceholders`);
  }

  return violations;
}

export function validateAutolinkedAndroidLibraries(mobileDir, label, options = {}) {
  const execFn = options.execFn ?? runSanitizedExec;
  const autolinkedDirs = new Map();

  let autolinkCliPath;
  try {
    autolinkCliPath = require.resolve('expo-modules-autolinking/bin/expo-modules-autolinking.js', {
      paths: [mobileDir, REPO_ROOT_FALLBACK],
    });
  } catch {
    throw new SafeHygieneError('Unable to locate expo-modules-autolinking in apps/mobile');
  }

  const stdout = execFn(
    process.execPath,
    [autolinkCliPath, 'resolve', '--platform', 'android', '--json'],
    {
      cwd: mobileDir,
      env: process.env,
      label: `${label}: Android autolinking resolve`,
    },
  );

  let resolvedJson;
  try {
    resolvedJson = JSON.parse(stdout);
  } catch {
    throw new SafeHygieneError(`${label}: Failed to parse Android autolinking JSON output`);
  }

  for (const mod of resolvedJson?.modules ?? []) {
    const pkgName = typeof mod?.packageName === 'string' ? mod.packageName : 'unknown-module';
    for (const proj of mod?.projects ?? []) {
      if (typeof proj?.sourceDir === 'string' && fs.existsSync(proj.sourceDir)) {
        const realDir = fs.realpathSync(proj.sourceDir);
        if (!autolinkedDirs.has(realDir)) {
          autolinkedDirs.set(realDir, pkgName);
        }
      }
    }
  }

  const mobilePkgPath = path.join(mobileDir, 'package.json');
  if (fs.existsSync(mobilePkgPath)) {
    const mobilePkg = readJsonFile(mobilePkgPath, 'apps/mobile/package.json');
    const mobileRequire = createRequire(mobilePkgPath);
    for (const depName of Object.keys(mobilePkg.dependencies ?? {})) {
      try {
        const depPkgPath = mobileRequire.resolve(`${depName}/package.json`);
        const depAndroidDir = path.join(path.dirname(depPkgPath), 'android');
        if (fs.existsSync(depAndroidDir)) {
          const realDir = fs.realpathSync(depAndroidDir);
          if (!autolinkedDirs.has(realDir)) {
            autolinkedDirs.set(realDir, depName);
          }
        }
      } catch {
        // Skip workspace or non-Node packages whose package.json isn't exported
      }
    }
  }

  const violations = [];
  for (const androidLibDir of autolinkedDirs.keys()) {
    const srcDir = path.join(androidLibDir, 'src');
    if (!fs.existsSync(srcDir)) {
      continue;
    }

    for (const variant of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!variant.isDirectory() || !isNonDebugAndroidSourceSet(variant.name)) {
        continue;
      }
      const manifestPath = path.join(srcDir, variant.name, 'AndroidManifest.xml');
      if (fs.existsSync(manifestPath)) {
        const xmlText = fs.readFileSync(manifestPath, 'utf8');
        violations.push(
          ...validateAndroidManifestXml(
            xmlText,
            `${label}:lib(<redacted-module>/${formatSafeSourceSetLabel(variant.name)})`,
            { requireApplication: false },
          ),
        );
      }
    }

    violations.push(
      ...validateAndroidSourceSetResXml(srcDir, androidLibDir, `${label}:lib(<redacted-module>)`),
    );
  }

  return violations;
}

function validateIosPlistDocument(plistText, label, { allowLocalNetworking }) {
  const violations = [];
  const fileLabel = allowLocalNetworking ? 'Info.Debug.plist' : 'Info.plist';
  if (typeof plistText !== 'string' || plistText.trim().length === 0) {
    violations.push(`${label}: invalid or missing ${fileLabel}`);
    return violations;
  }

  if (plistText.includes(LEGACY_OPS_HOST)) {
    violations.push(`${label}: ${fileLabel} contains forbidden legacy OPS host`);
  }

  let xmlDoc;
  try {
    xmlDoc = parseXmlStrict(plistText, { allowApplePlistDoctype: true });
  } catch {
    violations.push(`${label}: invalid or malformed ${fileLabel}`);
    return violations;
  }

  const rootName = String(
    xmlDoc.documentElement.localName ?? xmlDoc.documentElement.tagName ?? '',
  ).toLowerCase();
  if (rootName !== 'plist') {
    violations.push(`${label}: ${fileLabel} root element must be <plist>`);
    return violations;
  }

  let parsed;
  try {
    parsed = plist.parse(plistText);
  } catch {
    violations.push(`${label}: invalid or unparseable ${fileLabel}`);
    return violations;
  }

  if (!isPlainObject(parsed)) {
    violations.push(`${label}: ${fileLabel} root element must be a dictionary`);
    return violations;
  }

  const ats = parsed['NSAppTransportSecurity'];
  if (!isPlainObject(ats)) {
    violations.push(`${label}: ${fileLabel} missing required NSAppTransportSecurity dictionary`);
  } else {
    if (ats['NSAllowsArbitraryLoads'] !== false) {
      violations.push(
        `${label}: ${fileLabel} must explicitly set NSAppTransportSecurity.NSAllowsArbitraryLoads to false`,
      );
    }

    if (ats['NSExceptionDomains'] !== undefined) {
      violations.push(`${label}: ${fileLabel} defines forbidden NSExceptionDomains`);
    }

    const checkedFlags = allowLocalNetworking
      ? FORBIDDEN_ATS_BOOL_KEYS.filter((flag) => flag !== 'NSAllowsLocalNetworking')
      : FORBIDDEN_ATS_BOOL_KEYS;

    for (const flag of checkedFlags) {
      if (ats[flag] !== undefined && ats[flag] !== false) {
        violations.push(`${label}: ${fileLabel} NSAppTransportSecurity.${flag} must not be enabled`);
      }
    }
  }

  const cleartextPaths = [];
  collectCleartextPaths(parsed, fileLabel, cleartextPaths);
  if (cleartextPaths.length > 0) {
    violations.push(`${label}: ${fileLabel} contains cleartext http:// URL or legacy OPS host`);
  }

  return violations;
}

export function validateIosInfoPlistXml(plistText, label) {
  return validateIosPlistDocument(plistText, label, { allowLocalNetworking: false });
}

export function validateIosDebugInfoPlistXml(plistText, label) {
  return validateIosPlistDocument(plistText, label, { allowLocalNetworking: true });
}

export function validateIosXcodeProjectPbxproj(pbxprojText, label, options = {}) {
  const violations = [];
  if (typeof pbxprojText !== 'string' || pbxprojText.length === 0) {
    violations.push(`${label}: missing or unreadable project.pbxproj`);
    return violations;
  }

  if (pbxprojText.includes(LEGACY_OPS_HOST)) {
    violations.push(`${label}: project.pbxproj contains forbidden legacy OPS host`);
  }

  const searchPaths = options.mobileDir
    ? [options.mobileDir, REPO_ROOT_FALLBACK]
    : [REPO_ROOT_FALLBACK];

  let xcode;
  let configPlugins;
  try {
    xcode = require(require.resolve('xcode', { paths: searchPaths }));
    configPlugins = require(require.resolve('expo/config-plugins', { paths: searchPaths }));
  } catch {
    throw new SafeHygieneError('Unable to resolve xcode or expo/config-plugins for pbxproj verification');
  }

  let proj;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aparcao-pbx-check-'));
  try {
    const tmpPbx = path.join(tmpDir, 'project.pbxproj');
    fs.writeFileSync(tmpPbx, pbxprojText, 'utf8');
    proj = xcode.project(tmpPbx);
    proj.parseSync();
  } catch {
    violations.push(`${label}: invalid or unparseable project.pbxproj`);
    return violations;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  const { unquote, getBuildConfigurationsForListId } = configPlugins.IOSConfig.XcodeUtils;
  const appTarget = proj.getTarget('com.apple.product-type.application') ?? proj.getFirstTarget();
  if (!appTarget?.target) {
    violations.push(`${label}: project.pbxproj missing application target`);
    return violations;
  }

  const buildConfigs = appTarget.target.buildConfigurationList
    ? getBuildConfigurationsForListId(proj, String(appTarget.target.buildConfigurationList))
    : [];
  let sawDebugConfig = false;
  let sawNonDebugConfig = false;
  for (const [, cfg] of buildConfigs) {
    const cfgName = unquote(String(cfg?.name ?? ''));
    const plistSetting = unquote(String(cfg?.buildSettings?.INFOPLIST_FILE ?? '')).replace(/\\/g, '/');
    if (cfgName === 'Debug') {
      sawDebugConfig = true;
      if (!plistSetting.endsWith('/Info.Debug.plist') && plistSetting !== 'Info.Debug.plist') {
        violations.push(`${label}: project.pbxproj Debug configuration must reference Info.Debug.plist`);
      }
    } else if (cfgName) {
      sawNonDebugConfig = true;
      if (
        (!plistSetting.endsWith('/Info.plist') && plistSetting !== 'Info.plist') ||
        plistSetting.endsWith('/Info.Debug.plist')
      ) {
        violations.push(
          `${label}: project.pbxproj ${formatSafeXcodeConfigLabel(cfgName)} configuration must strictly reference Info.plist`,
        );
      }
    }
  }
  if (!sawDebugConfig || !sawNonDebugConfig) {
    violations.push(`${label}: project.pbxproj must define both Debug and Release build configurations`);
  }

  const attachedPhaseIds = new Set(
    (appTarget.target.buildPhases ?? []).map((entry) => String(entry?.value ?? '')),
  );
  const allShellPhases = proj.hash?.project?.objects?.PBXShellScriptBuildPhase ?? {};
  const matchingPhase = Object.entries(allShellPhases).find(([key, value]) => {
    if (key.endsWith('_comment') || !value || typeof value !== 'object') {
      return false;
    }
    return (
      attachedPhaseIds.has(key) &&
      unquote(String(value.name ?? '')) === '[Aparcao] Verify Non-Debug ATS Policy'
    );
  });

  if (!matchingPhase) {
    violations.push(
      `${label}: project.pbxproj missing attached [Aparcao] Verify Non-Debug ATS Policy build phase`,
    );
  } else {
    const phaseObj = matchingPhase[1];
    const inputs = (phaseObj.inputPaths ?? []).map((item) => unquote(String(item)));
    const outputs = (phaseObj.outputPaths ?? []).map((item) => unquote(String(item)));
    if (inputs[0] !== '$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)') {
      violations.push(
        `${label}: project.pbxproj ATS verification phase must declare $(TARGET_BUILD_DIR)/$(INFOPLIST_PATH) at inputPaths[0]`,
      );
    }
    if (outputs[0] !== '$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp') {
      violations.push(
        `${label}: project.pbxproj ATS verification phase must declare $(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp at outputPaths[0]`,
      );
    }
    const shellPath = unquote(String(phaseObj.shellPath ?? ''));
    if (shellPath !== '/bin/sh') {
      violations.push(
        `${label}: project.pbxproj ATS verification phase shellPath must be /bin/sh`,
      );
    }
    const buildActionMask = unquote(String(phaseObj.buildActionMask ?? '')).trim();
    if (buildActionMask !== '2147483647') {
      violations.push(
        `${label}: project.pbxproj ATS verification phase buildActionMask must be 2147483647`,
      );
    }
    const runOnlyForDeploymentPostprocessing = unquote(
      String(phaseObj.runOnlyForDeploymentPostprocessing ?? ''),
    ).trim();
    if (runOnlyForDeploymentPostprocessing !== '0') {
      violations.push(
        `${label}: project.pbxproj ATS verification phase runOnlyForDeploymentPostprocessing must be 0`,
      );
    }
    const scriptBody = unquote(String(phaseObj.shellScript ?? ''));
    if (scriptBody !== encodeCanonicalIosPbxprojScript(CANONICAL_IOS_ATS_SHELL_SCRIPT_LINES)) {
      violations.push(
        `${label}: project.pbxproj ATS verification phase script does not match the canonical executable ATS guard`,
      );
    }
  }

  return violations;
}

export function validateRuntimeStoreEnv(env, label) {
  const violations = [];
  if (!isPlainObject(env)) {
    return violations;
  }

  for (const [key, rawValue] of Object.entries(env)) {
    if (typeof rawValue !== 'string' && typeof rawValue !== 'boolean' && typeof rawValue !== 'number') {
      continue;
    }
    const strValue = String(rawValue).trim();

    if (
      FORBIDDEN_PROD_ENV_KEY_PATTERN.test(key) &&
      TRUTHY_ENV_VALUES.has(strValue.toLowerCase())
    ) {
      violations.push(`${label}: forbidden store environment flag <redacted-key> is enabled`);
    }

    if (
      key.startsWith('EXPO_PUBLIC_') &&
      (strValue.toLowerCase().includes('http://') || strValue.includes(LEGACY_OPS_HOST))
    ) {
      violations.push(
        `${label}: forbidden cleartext HTTP URL or legacy OPS host in <redacted-key>`,
      );
    }
  }

  return violations;
}

function findIosInfoPlists(iosDir) {
  const results = [];
  if (!fs.existsSync(iosDir)) {
    return results;
  }

  for (const entry of fs.readdirSync(iosDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === 'Pods' || entry.name === 'build' || entry.name.endsWith('Tests')) {
      continue;
    }
    const candidate = path.join(iosDir, entry.name, 'Info.plist');
    if (fs.existsSync(candidate)) {
      results.push(candidate);
    }
  }
  return results;
}

function findIosXcodeProjectFiles(iosDir) {
  const results = [];
  if (!fs.existsSync(iosDir)) {
    return results;
  }

  for (const entry of fs.readdirSync(iosDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.xcodeproj')) {
      continue;
    }
    const candidate = path.join(iosDir, entry.name, 'project.pbxproj');
    if (fs.existsSync(candidate)) {
      results.push(candidate);
    }
  }
  return results;
}

export function validateGeneratedNativeDirs({
  mobileDir,
  platform,
  label,
  skipLibraryScan = false,
  gradleCommand,
}) {
  const violations = [];

  if (platform === 'android' || platform === 'all') {
    const androidDir = path.join(mobileDir, 'android');
    const srcDir = path.join(androidDir, 'app', 'src');
    const mainManifestPath = path.join(srcDir, 'main', 'AndroidManifest.xml');
    if (!fs.existsSync(mainManifestPath)) {
      violations.push(`${label}: missing generated AndroidManifest.xml`);
    } else {
      const availableSourceSets = fs
        .readdirSync(srcDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
      const effectiveSourceSets = resolveEffectiveAndroidSourceSets({
        availableSourceSets,
        gradleCommand,
      });

      for (const variantName of effectiveSourceSets) {
        const manifestPath = path.join(srcDir, variantName, 'AndroidManifest.xml');
        if (fs.existsSync(manifestPath)) {
          const xmlText = fs.readFileSync(manifestPath, 'utf8');
          violations.push(
            ...validateAndroidManifestXml(
              xmlText,
              `${label}(${formatSafeSourceSetLabel(variantName)})`,
              { requireApplication: variantName === 'main' },
            ),
          );
        }
      }
      violations.push(...validateAndroidResXmlFiles(androidDir, label, { gradleCommand }));
    }

    const appBuildGradlePath = path.join(androidDir, 'app', 'build.gradle');
    if (!fs.existsSync(appBuildGradlePath)) {
      violations.push(`${label}: missing generated android/app/build.gradle`);
    } else {
      const gradleText = fs.readFileSync(appBuildGradlePath, 'utf8');
      violations.push(...validateAndroidBuildGradle(gradleText, label));
    }

    if (!skipLibraryScan) {
      violations.push(...validateAutolinkedAndroidLibraries(mobileDir, label));
    }
  }

  if (platform === 'ios' || platform === 'all') {
    const iosDir = path.join(mobileDir, 'ios');
    const infoPlists = findIosInfoPlists(iosDir);
    if (infoPlists.length === 0) {
      violations.push(`${label}: missing generated iOS Info.plist`);
    } else {
      for (const plistPath of infoPlists) {
        const plistText = fs.readFileSync(plistPath, 'utf8');
        violations.push(...validateIosInfoPlistXml(plistText, label));

        const debugPlistPath = path.join(path.dirname(plistPath), 'Info.Debug.plist');
        if (!fs.existsSync(debugPlistPath)) {
          violations.push(`${label}: missing generated iOS Info.Debug.plist`);
        } else {
          const debugPlistText = fs.readFileSync(debugPlistPath, 'utf8');
          violations.push(...validateIosDebugInfoPlistXml(debugPlistText, label));
        }
      }
    }

    const pbxprojs = findIosXcodeProjectFiles(iosDir);
    if (pbxprojs.length === 0) {
      violations.push(`${label}: missing generated iOS project.pbxproj`);
    } else {
      for (const pbxprojPath of pbxprojs) {
        const pbxprojText = fs.readFileSync(pbxprojPath, 'utf8');
        violations.push(
          ...validateIosXcodeProjectPbxproj(pbxprojText, label, { mobileDir }),
        );
      }
    }
  }

  return violations;
}

function createIsolatedPrebuildWorkspace(repoRoot) {
  const realTmpBase = fs.realpathSync.native(os.tmpdir());
  const tmpRoot = fs.mkdtempSync(path.join(realTmpBase, 'aparcao-prebuild-'));
  const tmpRootModules = path.join(tmpRoot, 'node_modules');

  try {
    const tmpMobileDir = path.join(tmpRoot, 'apps', 'mobile');
    fs.mkdirSync(tmpMobileDir, { recursive: true });

    for (const rootFile of ['package.json', 'pnpm-workspace.yaml']) {
      const srcPath = path.join(repoRoot, rootFile);
      if (fs.existsSync(srcPath)) {
        fs.copyFileSync(srcPath, path.join(tmpRoot, rootFile));
      }
    }

    const realMobileDir = path.join(repoRoot, 'apps', 'mobile');
    for (const mobileFile of [
      'package.json',
      'app.json',
      'app.config.ts',
      'app.config.js',
      'app.config.json',
      'eas.json',
      'tsconfig.json',
    ]) {
      const srcPath = path.join(realMobileDir, mobileFile);
      if (fs.existsSync(srcPath)) {
        fs.copyFileSync(srcPath, path.join(tmpMobileDir, mobileFile));
      }
    }

    const assetsDir = path.join(realMobileDir, 'assets');
    if (fs.existsSync(assetsDir)) {
      fs.cpSync(assetsDir, path.join(tmpMobileDir, 'assets'), { recursive: true });
    }

    const realRootModules = path.join(repoRoot, 'node_modules');
    if (fs.existsSync(realRootModules)) {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(realRootModules, tmpRootModules, linkType);
    }

    return { tmpRoot, tmpMobileDir, tmpRootModules };
  } catch (error) {
    removeIsolatedPrebuildWorkspace({ tmpRoot, tmpRootModules });
    throw error;
  }
}

function removeIsolatedPrebuildWorkspace({ tmpRoot, tmpRootModules }) {
  try {
    if (fs.lstatSync(tmpRootModules).isSymbolicLink()) {
      fs.unlinkSync(tmpRootModules);
    }
  } catch {
    // Best-effort cleanup of temp symlink before recursive removal
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function runPrebuildCheck(repoRoot, options = {}) {
  const allowClean = options.allowClean ?? false;
  void allowClean;
  const execFn = options.execFn ?? runSanitizedExec;
  const platformOverride = options.platformOverride ?? process.platform;
  const skipLibraryScan = options.skipLibraryScan ?? false;

  const mobileDir = path.join(repoRoot, 'apps', 'mobile');
  const easJson = readJsonFile(path.join(mobileDir, 'eas.json'), 'apps/mobile/eas.json');
  const easEval = evaluateEasConfig(easJson);
  if (easEval.violations.length > 0) {
    throw new SafeHygieneError(
      `Cannot run prebuild check with invalid apps/mobile/eas.json (${easEval.violations.length} violation(s))`,
    );
  }

  if (easEval.releaseTargets.length === 0) {
    throw new SafeHygieneError('No release build targets found in apps/mobile/eas.json');
  }

  const expoCliPath = options.expoCliPath ?? resolveExpoCliPath(mobileDir);
  const violations = [];
  const checkedTargets = [];
  const skippedTargets = [];

  let workspace = null;

  try {
    workspace = createIsolatedPrebuildWorkspace(repoRoot);
    const isolatedAndroidDir = path.join(workspace.tmpMobileDir, 'android');
    const isolatedIosDir = path.join(workspace.tmpMobileDir, 'ios');

    for (const target of easEval.releaseTargets) {
      const targetEnv = {};
      for (const [k, v] of Object.entries(target.env ?? {})) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          targetEnv[k] = String(v);
        }
      }

      const prebuildEnv = {
        ...process.env,
        CI: '1',
        NODE_ENV: 'production',
        EAS_BUILD: 'true',
        EAS_BUILD_PROFILE: target.profileName,
        EAS_BUILD_PLATFORM: target.platform,
        ...targetEnv,
      };

      const safeProfile = formatSafeEasProfileLabel(target.profileName);
      const targetLabel = `prebuild(${safeProfile}.${target.platform})`;
      violations.push(...validateRuntimeStoreEnv(prebuildEnv, targetLabel));

      if (target.platform === 'ios' && platformOverride === 'win32') {
        skippedTargets.push(`${target.profileName}.ios`);
        continue;
      }

      fs.rmSync(isolatedAndroidDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(isolatedIosDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

      execFn(
        process.execPath,
        [expoCliPath, 'prebuild', '--clean', '--no-install', '--platform', target.platform],
        {
          cwd: workspace.tmpMobileDir,
          env: prebuildEnv,
          label: `Expo prebuild (${safeProfile}.${target.platform})`,
        },
      );

      violations.push(
        ...validateGeneratedNativeDirs({
          mobileDir: workspace.tmpMobileDir,
          platform: target.platform,
          label: targetLabel,
          skipLibraryScan: true,
          gradleCommand: target.gradleCommand,
        }),
      );
      if (target.platform === 'android' && !skipLibraryScan) {
        violations.push(...validateAutolinkedAndroidLibraries(mobileDir, targetLabel));
      }
      checkedTargets.push(`${target.profileName}.${target.platform}`);
    }
  } finally {
    if (workspace) {
      removeIsolatedPrebuildWorkspace(workspace);
    }
  }

  return {
    checkedTargets,
    skippedTargets,
    platformScope:
      platformOverride === 'win32'
        ? 'android (iOS prebuild skipped by Expo CLI on win32)'
        : 'android, ios',
    violations,
  };
}

function runEasHookCheck(repoRoot, { force }) {
  if (!force && process.env['EAS_BUILD'] !== 'true') {
    console.log('EAS post-install native release guard skipped outside EAS_BUILD.');
    return { violations: [] };
  }

  const mobileDir = path.join(repoRoot, 'apps', 'mobile');
  const easJson = readJsonFile(path.join(mobileDir, 'eas.json'), 'apps/mobile/eas.json');
  const easEval = evaluateEasConfig(easJson);
  const violations = [...easEval.violations];

  const profileName = process.env['EAS_BUILD_PROFILE'] || 'production';
  const platform =
    process.env['EAS_BUILD_PLATFORM'] === 'android' || process.env['EAS_BUILD_PLATFORM'] === 'ios'
      ? process.env['EAS_BUILD_PLATFORM']
      : 'all';

  const resolved = easEval.resolvedProfiles.get(profileName);
  if (!resolved) {
    violations.push('EAS build hook could not resolve EAS_BUILD_PROFILE in apps/mobile/eas.json');
    return { violations };
  }

  const releasePlatforms = easEval.releaseTargets
    .filter(target => target.profileName === profileName && (platform === 'all' || target.platform === platform))
    .map(target => target.platform);

  if (releasePlatforms.length === 0) {
    console.log('EAS post-install guard skipped debug build profile.');
    return { violations };
  }

  const safeProfile = formatSafeEasProfileLabel(profileName);
  const label = `eas-hook(${safeProfile}.${platform})`;
  violations.push(...validateRuntimeStoreEnv(process.env, label));
  for (const plat of releasePlatforms) {
    violations.push(
      ...validateGeneratedNativeDirs({
        mobileDir,
        platform: plat,
        label: `eas-hook(${safeProfile}.${plat})`,
        gradleCommand: plat === 'android' ? resolved.android?.gradleCommand : undefined,
      }),
    );
  }

  return { violations };
}

function main() {
  const args = process.argv.slice(2);
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const mobileDir = path.join(repoRoot, 'apps', 'mobile');

  if (args.includes('--public-config')) {
    const result = validateExpoPublicConfigCheck(mobileDir);
    if (result.violations.length > 0) {
      console.error(`Expo public config check failed with ${result.violations.length} violation(s):`);
      for (const v of result.violations) {
        console.error(`- ${v}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log('Expo public config check passed.');
    return;
  }

  if (args.includes('--prebuild')) {
    const allowClean = args.includes('--allow-clean');
    const result = runPrebuildCheck(repoRoot, { allowClean });
    if (result.violations.length > 0) {
      console.error(`Mobile native prebuild release check failed with ${result.violations.length} violation(s):`);
      for (const v of result.violations) {
        console.error(`- ${v}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(
      `Mobile native prebuild release check passed (${result.checkedTargets.length} target(s) verified; platforms: ${result.platformScope}).`,
    );
    return;
  }

  if (args.includes('--eas-hook')) {
    const force = args.includes('--force');
    const result = runEasHookCheck(repoRoot, { force });
    if (result.violations.length > 0) {
      console.error(`EAS native release hook failed with ${result.violations.length} violation(s):`);
      for (const v of result.violations) {
        console.error(`- ${v}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log('EAS native release hook passed.');
    return;
  }

  throw new SafeHygieneError('Usage: check-mobile-native-release.mjs [--public-config|--prebuild|--eas-hook]');
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  try {
    main();
  } catch (error) {
    const message =
      error instanceof SafeHygieneError
        ? error.message
        : 'Mobile native release check failed with an unexpected error.';
    console.error(message);
    process.exitCode = 1;
  }
}
