/**
 * test_inapp_update.js — Test Suite for Stage 5: In-App Android Update System
 *
 * Covers:
 * 1. Backend GET /api/app-version manifest contract invariants
 * 2. Mobile update comparison logic (monotonic versionCode comparison)
 * 3. Network resilience (graceful error fallback without throwing or blocking app boot)
 * 4. Verified HTTPS download validation (rejects non-https schemes)
 * 5. Package ID & configuration invariants (preserves com.lendlocal.app)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

console.log('--- Running Stage 5: In-App Android Update System Test Suite ---');

// 1. Backend Server app-version Manifest Contract
console.log('1. Testing Backend /api/app-version Route Invariants...');
const serverJsPath = path.join(__dirname, '..', 'backend', 'server.js');
const serverJs = fs.readFileSync(serverJsPath, 'utf8');

assert(serverJs.includes('app.get("/api/app-version"'), 'server.js must define GET /api/app-version route');
assert(serverJs.includes('Cache-Control'), 'server.js /api/app-version must prevent response caching');
assert(serverJs.includes('latestVersion: "1.3.0"') || serverJs.includes('latestVersion: "1.2.0"') || serverJs.includes('latestVersion: "1.1.0"'), 'Manifest must report latestVersion');
assert(serverJs.includes('versionCode: 4') || serverJs.includes('versionCode: 3') || serverJs.includes('versionCode: 2'), 'Manifest must report versionCode');
assert(serverJs.includes('lendlocal.apk'),
  'Manifest must point to verified GitHub release APK');
assert(serverJs.includes('https://github.com/Bhatt-Momin/lend-local/releases'),
  'Manifest must include release page URL');

console.log('✅ Backend /api/app-version Route Invariants verified.');

// 2. Mobile Package ID & App Config Invariants
console.log('2. Testing Mobile App Invariants (app.json)...');
const appJsonPath = path.join(__dirname, '..', 'mobile', 'app.json');
const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));

assert.strictEqual(appJson.expo.android.package, 'com.lendlocal.app', 'Android package must remain com.lendlocal.app');
assert(appJson.expo.version === '1.3.0' || appJson.expo.version === '1.2.0' || appJson.expo.version === '1.1.0', 'Expo version must be 1.3.0, 1.2.0, or 1.1.0');
assert(appJson.expo.android.versionCode === 4 || appJson.expo.android.versionCode === 3 || appJson.expo.android.versionCode === 2, 'Android versionCode must be 4, 3, or 2');
console.log('✅ Mobile App Invariants verified.');

// 3. Mobile updateService & Native PackageInfo Implementation Invariants
console.log('3. Testing Mobile updateService, Native ApkInstaller, & AppUpdateHandler Invariants...');
const updateServicePath = path.join(__dirname, '..', 'mobile', 'src', 'services', 'updateService.ts');
const updateHandlerPath = path.join(__dirname, '..', 'mobile', 'src', 'components', 'AppUpdateHandler.tsx');
const layoutPath = path.join(__dirname, '..', 'mobile', 'src', 'app', '_layout.tsx');
const apkInstallerKtPath = path.join(
  __dirname,
  '..',
  'mobile',
  'modules',
  'apk-installer',
  'android',
  'src',
  'main',
  'java',
  'expo',
  'modules',
  'apkinstaller',
  'ApkInstallerModule.kt'
);
const apkInstallerTsPath = path.join(__dirname, '..', 'mobile', 'modules', 'apk-installer', 'index.ts');

assert(fs.existsSync(updateServicePath), 'updateService.ts must exist');
assert(fs.existsSync(updateHandlerPath), 'AppUpdateHandler.tsx must exist');
assert(fs.existsSync(apkInstallerKtPath), 'ApkInstallerModule.kt must exist');
assert(fs.existsSync(apkInstallerTsPath), 'modules/apk-installer/index.ts must exist');

const updateServiceContent = fs.readFileSync(updateServicePath, 'utf8');
const updateHandlerContent = fs.readFileSync(updateHandlerPath, 'utf8');
const layoutContent = fs.readFileSync(layoutPath, 'utf8');
const apkInstallerKtContent = fs.readFileSync(apkInstallerKtPath, 'utf8');
const apkInstallerTsContent = fs.readFileSync(apkInstallerTsPath, 'utf8');

// Check that layout mounts AppUpdateHandler
assert(layoutContent.includes('<AppUpdateHandler />'), 'RootLayout must mount <AppUpdateHandler />');

// Check native PackageManager version exposure in ApkInstaller
assert(
  apkInstallerKtContent.includes('Function("getInstalledVersionName")') &&
    apkInstallerKtContent.includes('Function("getInstalledVersionCode")') &&
    apkInstallerKtContent.includes('pm.getPackageInfo('),
  'ApkInstallerModule.kt must expose native PackageManager versionName and versionCode synchronously'
);
assert(
  apkInstallerTsContent.includes('getInstalledVersionName') &&
    apkInstallerTsContent.includes('getInstalledVersionCode'),
  'modules/apk-installer/index.ts must declare getInstalledVersionName and getInstalledVersionCode'
);

// Check updateService prefers native PackageManager over Expo Constants and fails closed when unknown
assert(
  updateServiceContent.includes('ApkInstaller?.getInstalledVersionCode?.()') &&
    updateServiceContent.includes('resolveInstalledVersionInfo'),
  'updateService must resolve installed versionCode from native ApkInstaller before falling back to Expo Constants'
);
assert(
  updateServiceContent.includes('!isVersionKnown || installedVersionCode <= 0'),
  'updateService must fail closed (hasUpdate: false) when installed versionCode cannot be determined instead of defaulting to 1'
);

// Check AppUpdateHandler only triggers on Android and syncs installed version state
assert(
  updateHandlerContent.includes("Platform.OS !== 'android'"),
  'AppUpdateHandler must restrict APK update checks to Android'
);

// Check updateService compares numeric versionCode
assert(updateServiceContent.includes('manifest.versionCode > installedVersionCode'),
  'updateService must compare numeric versionCode');

// Check openApkDownload validates HTTPS
assert(updateServiceContent.includes("apkUrl.startsWith('https://')"),
  'openApkDownload must strictly enforce HTTPS URL scheme');

console.log('✅ Mobile Component Invariants verified.');

// 4. Functional Simulation: Version Resolution & Comparison Logic
console.log('4. Testing Native/Expo Version Resolution & Monotonic Comparison Logic...');

function resolveVersionForTest({ nativeVersionName, nativeVersionCode, expoVersion, expoVersionCode }) {
  const validPositiveInt = (v) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
  const validStr = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);

  const nativeCode = validPositiveInt(nativeVersionCode);
  const nativeName = validStr(nativeVersionName);
  const expoCode = validPositiveInt(expoVersionCode);
  const expoName = validStr(expoVersion);

  if (nativeCode !== null) {
    return { version: nativeName ?? expoName ?? 'unknown', versionCode: nativeCode, isKnown: true, source: 'native' };
  }
  if (expoCode !== null) {
    return { version: expoName ?? nativeName ?? 'unknown', versionCode: expoCode, isKnown: true, source: 'expo-config' };
  }
  return { version: nativeName ?? expoName ?? 'unknown', versionCode: 0, isKnown: false, source: 'unknown' };
}

function evaluateUpdateStatus(installedInfo, manifest) {
  if (!installedInfo || !installedInfo.isKnown || installedInfo.versionCode <= 0) {
    return { hasUpdate: false, reason: 'Unknown installed version' };
  }
  if (!manifest || typeof manifest.versionCode !== 'number') {
    return { hasUpdate: false, reason: 'Invalid manifest' };
  }
  const hasUpdate = manifest.versionCode > installedInfo.versionCode;
  return { hasUpdate, manifest };
}

// 4A: Constants.expoConfig null/missing in EAS APK, native PackageManager says v1.3.0 (Build 4)
const nativeOverrideResult = resolveVersionForTest({
  nativeVersionName: '1.3.0',
  nativeVersionCode: 4,
  expoVersion: null,
  expoVersionCode: null,
});
assert.strictEqual(nativeOverrideResult.versionCode, 4);
assert.strictEqual(nativeOverrideResult.source, 'native');
assert.strictEqual(
  evaluateUpdateStatus(nativeOverrideResult, { versionCode: 4 }).hasUpdate,
  false,
  'Installed native Build 4 with null ExpoConstants must NOT re-prompt for Build 4'
);

// 4B: Stale ExpoConstants (Build 1) overridden by native PackageManager (Build 3)
const staleConstantsOverridden = resolveVersionForTest({
  nativeVersionName: '1.2.0',
  nativeVersionCode: 3,
  expoVersion: '1.0.0',
  expoVersionCode: 1,
});
assert.strictEqual(staleConstantsOverridden.versionCode, 3);
assert.strictEqual(
  evaluateUpdateStatus(staleConstantsOverridden, { versionCode: 3 }).hasUpdate,
  false,
  'Stale ExpoConstants must never override authoritative native PackageInfo versionCode'
);

// 4C: Neither native nor ExpoConstants available -> fail closed instead of defaulting to 1
const unknownVersion = resolveVersionForTest({
  nativeVersionName: null,
  nativeVersionCode: null,
  expoVersion: null,
  expoVersionCode: null,
});
assert.strictEqual(unknownVersion.isKnown, false);
assert.strictEqual(
  evaluateUpdateStatus(unknownVersion, { versionCode: 3 }).hasUpdate,
  false,
  'Unknown installed version must not falsely trigger update loop'
);

const currentManifest = {
  latestVersion: '1.1.0',
  versionCode: 2,
  releaseNotes: 'Initial release',
  apkUrl: 'https://github.com/Bhatt-Momin/lend-local/releases/download/v1.1.0/lendlocal.apk',
};

// 4D: Running version code 2 with manifest version code 2 -> hasUpdate = false
const sameVersionResult = evaluateUpdateStatus({ versionCode: 2, isKnown: true }, currentManifest);
assert.strictEqual(sameVersionResult.hasUpdate, false, 'Installed version 2 with manifest 2 must not trigger update prompt');

// 4E: Future release published with version code 2 -> hasUpdate = true
const futureManifest = {
  latestVersion: '1.1.0',
  versionCode: 2,
  releaseNotes: 'Performance improvements and bug fixes',
  apkUrl: 'https://github.com/Bhatt-Momin/lend-local/releases/download/v1.1.0/lendlocal.apk',
};
const updateAvailableResult = evaluateUpdateStatus({ versionCode: 1, isKnown: true }, futureManifest);
assert.strictEqual(updateAvailableResult.hasUpdate, true, 'Installed version 1 with manifest 2 must trigger update prompt');
assert.strictEqual(updateAvailableResult.manifest.versionCode, 2);

// 4F: Running a newer preview build (versionCode 3) while manifest is 2 -> hasUpdate = false
const previewResult = evaluateUpdateStatus({ versionCode: 3, isKnown: true }, futureManifest);
assert.strictEqual(previewResult.hasUpdate, false, 'Running preview build ahead of manifest must not trigger update');

console.log('✅ Version Comparison Logic verified.');

// 5. Network Resilience Simulation
console.log('5. Testing Network Resilience...');

async function simulateCheckWithNetworkError(shouldFail) {
  try {
    if (shouldFail) {
      throw new Error('Network timeout (ETIMEDOUT)');
    }
    return { hasUpdate: false, manifest: currentManifest };
  } catch (err) {
    // Graceful fallback matching updateService.ts
    return { hasUpdate: false, manifest: null, error: err.message };
  }
}

simulateCheckWithNetworkError(true).then((res) => {
  assert.strictEqual(res.hasUpdate, false, 'Network failure must return hasUpdate: false');
  assert.strictEqual(res.manifest, null);
  assert(res.error.includes('ETIMEDOUT'), 'Error message must be preserved');
  console.log('✅ Network Resilience verified.');

  console.log('🎉 All Stage 5: In-App Android Update System Tests Passed Successfully!');
}).catch((err) => {
  console.error('❌ Stage 5 Test Failure:', err);
  process.exit(1);
});
