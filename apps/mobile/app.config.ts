import type { ConfigContext, ExpoConfig } from 'expo/config';
import {
  AndroidConfig,
  IOSConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withFinalizedMod,
  withInfoPlist,
  withXcodeProject,
} from 'expo/config-plugins';

type NodeFsLike = {
  readFileSync(filePath: string, encoding: 'utf8'): string;
  writeFileSync(filePath: string, content: string, encoding: 'utf8'): void;
};

type NodePathLike = {
  join(...segments: readonly string[]): string;
};

type NodeProcessLike = {
  getBuiltinModule?(specifier: string): unknown;
};

function getNodeModule<T>(specifier: string): T {
  const proc = (globalThis as { process?: NodeProcessLike }).process;
  const mod = proc?.getBuiltinModule?.(specifier);
  if (!mod) {
    throw new Error(`Unable to load Node built-in module ${specifier}`);
  }
  return mod as T;
}

const LEGACY_OPS_HOST_PARTS = ['81', '47', '179', '119'] as const;
const ANDROID_GUARD_START = '// APARCAO_RELEASE_TRANSPORT_GUARD_START';
const ANDROID_GUARD_END = '// APARCAO_RELEASE_TRANSPORT_GUARD_END';
const IOS_ATS_PHASE_NAME = '[Aparcao] Verify Non-Debug ATS Policy';

const ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK = [
  ANDROID_GUARD_START,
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
  ANDROID_GUARD_END,
].join('\n');

const IOS_ATS_SHELL_SCRIPT_LINES = [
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

function encodeShellScriptForPbxproj(lines: readonly string[]): string {
  return lines.map((line) => line.replace(/\\/g, '\\\\')).join('\\n');
}

function buildDebugInfoPlistContent(strictPlistText: string): string {
  const atsKeyMatch = /<key>\s*NSAppTransportSecurity\s*<\/key>/i.exec(strictPlistText);
  if (!atsKeyMatch) {
    throw new Error('Cannot derive Info.Debug.plist: missing NSAppTransportSecurity key');
  }

  const afterKeyIdx = atsKeyMatch.index + atsKeyMatch[0].length;
  const startMatch = /^(?:\s|<!--[\s\S]*?-->)*(<dict(?:\b[^>]*\/>|\b[^>]*>))/i.exec(
    strictPlistText.slice(afterKeyIdx),
  );
  if (!startMatch || !startMatch[1]) {
    throw new Error('Cannot derive Info.Debug.plist: missing NSAppTransportSecurity <dict>');
  }

  const dictStart = afterKeyIdx + startMatch[0].length - startMatch[1].length;
  let dictEnd = -1;
  if (startMatch[1].endsWith('/>')) {
    dictEnd = dictStart + startMatch[1].length;
  } else {
    const tagRegex = /<\/?dict\b[^>]*>/gi;
    tagRegex.lastIndex = dictStart;
    let depth = 0;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = tagRegex.exec(strictPlistText)) !== null) {
      if (tagMatch[0].startsWith('</')) {
        depth -= 1;
        if (depth === 0) {
          dictEnd = tagRegex.lastIndex;
          break;
        }
      } else {
        depth += 1;
      }
    }
  }

  if (dictEnd === -1) {
    throw new Error('Cannot derive Info.Debug.plist: unbalanced NSAppTransportSecurity <dict>');
  }

  const debugAtsDict = [
    '<dict>',
    '\t\t<key>NSAllowsArbitraryLoads</key>',
    '\t\t<false/>',
    '\t\t<key>NSAllowsLocalNetworking</key>',
    '\t\t<true/>',
    '\t</dict>',
  ].join('\n');

  return `${strictPlistText.slice(0, dictStart)}${debugAtsDict}${strictPlistText.slice(dictEnd)}`;
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const baseConfig: ExpoConfig = {
    ...config,
    name: config.name ?? 'Aparcao',
    slug: config.slug ?? 'aparcao',
    ios: {
      ...config.ios,
      infoPlist: {
        ...config.ios?.infoPlist,
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: false,
        },
      },
    },
  };

  const withStrictPlist = withInfoPlist(baseConfig, (modConfig) => {
    modConfig.modResults['NSAppTransportSecurity'] = {
      NSAllowsArbitraryLoads: false,
    };
    return modConfig;
  });

  const withStrictAndroidManifest = withAndroidManifest(withStrictPlist, (modConfig) => {
    const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(modConfig.modResults);
    mainApplication.$['android:usesCleartextTraffic'] = 'false';
    return modConfig;
  });

  const withDebugPlist = withFinalizedMod(withStrictAndroidManifest, [
    'ios',
    (modConfig) => {
      const nodeFs = getNodeModule<NodeFsLike>('node:fs');
      const nodePath = getNodeModule<NodePathLike>('node:path');
      const projectName = modConfig.modRequest.projectName ?? 'Aparcao';
      const iosTargetDir = nodePath.join(modConfig.modRequest.platformProjectRoot, projectName);
      const strictPlistPath = nodePath.join(iosTargetDir, 'Info.plist');
      const strictPlistText = nodeFs.readFileSync(strictPlistPath, 'utf8');
      const debugPlistText = buildDebugInfoPlistContent(strictPlistText);
      nodeFs.writeFileSync(nodePath.join(iosTargetDir, 'Info.Debug.plist'), debugPlistText, 'utf8');
      return modConfig;
    },
  ]);

  const withAndroidGuard = withAppBuildGradle(withDebugPlist, (modConfig) => {
    const normalized = modConfig.modResults.contents.replace(/\r\n/g, '\n');
    if (!normalized.includes(ANDROID_GUARD_START)) {
      const trimmed = normalized.replace(/^\n+/, '');
      modConfig.modResults.contents = `${ANDROID_RELEASE_TRANSPORT_GUARD_BLOCK}\n\n${trimmed}`;
    }
    return modConfig;
  });

  return withXcodeProject(withAndroidGuard, (modConfig) => {
    const xcodeProject = modConfig.modResults;
    const appTarget =
      xcodeProject.getTarget('com.apple.product-type.application') ??
      xcodeProject.getFirstTarget();
    const projectName =
      modConfig.modRequest.projectName ??
      IOSConfig.XcodeUtils.unquote(String(appTarget?.target?.name ?? 'Aparcao'));

    if (appTarget?.target?.buildConfigurationList) {
      const configEntries = IOSConfig.XcodeUtils.getBuildConfigurationsForListId(
        xcodeProject,
        String(appTarget.target.buildConfigurationList),
      );
      for (const [, buildConfig] of configEntries) {
        const configName = IOSConfig.XcodeUtils.unquote(String(buildConfig.name ?? ''));
        buildConfig.buildSettings = buildConfig.buildSettings ?? {};
        buildConfig.buildSettings['INFOPLIST_FILE'] =
          configName === 'Debug'
            ? `"${projectName}/Info.Debug.plist"`
            : `"${projectName}/Info.plist"`;
      }
    }

    const objects = xcodeProject.hash?.project?.objects as
      | { PBXShellScriptBuildPhase?: Record<string, { name?: string }> }
      | undefined;
    const phases = objects?.PBXShellScriptBuildPhase;
    const alreadyConfigured = Object.entries(phases ?? {}).some(([key, value]) => {
      if (key.endsWith('_comment') || !value || typeof value !== 'object') {
        return false;
      }
      return String(value.name ?? '').replace(/^"|"$/g, '') === IOS_ATS_PHASE_NAME;
    });

    if (!alreadyConfigured) {
      xcodeProject.addBuildPhase(
        [],
        'PBXShellScriptBuildPhase',
        IOS_ATS_PHASE_NAME,
        appTarget?.uuid,
        {
          shellPath: '/bin/sh',
          shellScript: encodeShellScriptForPbxproj(IOS_ATS_SHELL_SCRIPT_LINES),
          inputPaths: ['"$(TARGET_BUILD_DIR)/$(INFOPLIST_PATH)"'],
          outputPaths: ['"$(DERIVED_FILE_DIR)/aparcao-ats-verified.stamp"'],
        },
      );
    }

    return modConfig;
  });
};
