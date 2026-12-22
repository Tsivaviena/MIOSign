import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDex2OatCommand,
  evaluateArtPlan,
  getAndroidLabel,
  scanProjectArtElements,
} from './artCache';
import { DEFAULT_WORKSPACE } from './sampleProject';

test('buildDex2OatCommand emits expected architecture, compiler filter, and Android 16/17 flags', () => {
  const cmd = buildDex2OatCommand(
    {
      ...DEFAULT_WORKSPACE.art,
      mode: 'rebuild_dex2oat',
      apiLevel: 36,
      instructionSet: 'arm64',
      compilerFilter: 'speed-profile',
      useProjectProfiles: true,
    },
    'system/priv-app/Settings/Settings.apk',
  );
  assert.ok(cmd.includes('dex2oat64'));
  assert.ok(cmd.includes('--compiler-filter=speed-profile'));
  assert.ok(cmd.includes('--oat-file=/system/priv-app/Settings/oat/arm64/Settings.odex'));
  assert.ok(cmd.includes('--updatable-bcp-packages-file='));
  assert.ok(cmd.includes('--profile-file='));
});

test('getAndroidLabel and scanProjectArtElements support Android 16 and 17', () => {
  assert.equal(getAndroidLabel(36), 'Android 16');
  assert.equal(getAndroidLabel(37), 'Android 17');

  const items = scanProjectArtElements(
    37,
    'arm64',
    DEFAULT_WORKSPACE.packages,
    '/opt/rom-resigner/art/api37-arm64',
  );
  assert.ok(items.some((i) => i.kind === 'classpath' && i.status === 'found'));
  assert.ok(items.some((i) => i.kind === 'apex_art' && i.status === 'found'));
  assert.ok(items.some((i) => i.kind === 'host_binary' && i.status === 'missing'));
});

test('evaluateArtPlan marks purge_safe as safe and keep_unchanged as high risk', () => {
  const safe = evaluateArtPlan({ ...DEFAULT_WORKSPACE.art, mode: 'purge_safe' }, DEFAULT_WORKSPACE.packages);
  assert.equal(safe.riskLevel, 'safe');
  assert.ok(safe.oatFilesDetected > 0);
  assert.ok(safe.discoveredFound > 0);

  const risky = evaluateArtPlan({ ...DEFAULT_WORKSPACE.art, mode: 'keep_unchanged' }, DEFAULT_WORKSPACE.packages);
  assert.equal(risky.riskLevel, 'high');
  assert.ok(risky.warnings.length > 0);

  const rebuild17 = evaluateArtPlan(
    { ...DEFAULT_WORKSPACE.art, mode: 'rebuild_dex2oat', apiLevel: 37 },
    DEFAULT_WORKSPACE.packages,
  );
  assert.ok(rebuild17.warnings.some((w) => w.includes('Android 17')));
});
