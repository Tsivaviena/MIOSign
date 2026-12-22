import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAllBootloopAutoFixes, auditBootloopRisks } from './bootloopGuard';
import { executeResignPipeline } from './pipelineRunner';
import { DEFAULT_WORKSPACE } from './sampleProject';

test('auditBootloopRisks catches missing mac_permissions and stale ART cache', () => {
  const broken = {
    ...DEFAULT_WORKSPACE,
    art: { ...DEFAULT_WORKSPACE.art, mode: 'keep_unchanged' as const },
    macSigners: [],
    packages: DEFAULT_WORKSPACE.packages.map((p) =>
      p.id === 'pkg-art-capex' ? { ...p, selected: true } : p,
    ),
  };
  const report = auditBootloopRisks(broken);
  assert.equal(report.readyToFlash, false);
  assert.ok(report.checks.some((c) => c.code === 'ART_STALE_CACHE'));
  assert.ok(report.checks.some((c) => c.code === 'APEX_UNSAFE_SIGN'));
  assert.ok(report.checks.some((c) => c.code === 'MAC_PERMS_MISSING'));
});

test('auditBootloopRisks detects split sharedUserId groups', () => {
  const split = {
    ...DEFAULT_WORKSPACE,
    packages: DEFAULT_WORKSPACE.packages.map((p) =>
      p.id === 'pkg-vendor-cacert' ? { ...p, selected: false } : p,
    ),
  };
  const report = auditBootloopRisks(split);
  assert.ok(report.checks.some((c) => c.code === 'SHARED_UID_SPLIT' && c.severity === 'blocker'));

  const fixed = applyAllBootloopAutoFixes(split);
  const after = auditBootloopRisks(fixed);
  assert.equal(after.blockerCount, 0);
  assert.equal(after.readyToFlash, true);
});

test('executeResignPipeline preserves distinct per-role macSigners, purges oat files, and targets mirror project', () => {
  const cleanWs = applyAllBootloopAutoFixes(DEFAULT_WORKSPACE);
  const result = executeResignPipeline(cleanWs, { dryRun: false });
  assert.equal(result.overallStatus, 'success');
  assert.equal(result.outputMode, 'mirror');
  assert.equal(result.targetProjectPath, DEFAULT_WORKSPACE.keystore.mirrorOutputPath);
  assert.ok(result.signedCount > 0);
  assert.ok(result.purgedOatCount > 0);
  assert.equal(result.syncedPartitions, 5);

  const platSigner = result.updatedWorkspace.macSigners.find((m) => m.seinfo === 'platform')!;
  const sharedSigner = result.updatedWorkspace.macSigners.find((m) => m.seinfo === 'shared')!;
  const releaseSigner = result.updatedWorkspace.macSigners.find((m) => m.seinfo === 'releasekey')!;
  assert.equal(platSigner.certHex, result.roleFingerprints.platform);
  assert.equal(sharedSigner.certHex, result.roleFingerprints.shared);
  assert.equal(releaseSigner.certHex, result.roleFingerprints.releasekey);
  assert.notEqual(platSigner.certHex, sharedSigner.certHex);
  assert.notEqual(platSigner.certHex, releaseSigner.certHex);

  assert.ok(
    result.updatedWorkspace.packages
      .filter((p) => p.selected && p.kind !== 'apex' && p.kind !== 'capex')
      .every((p) => p.oatFiles.length === 0),
  );
  const sysAfter = result.updatedWorkspace.partitions.find((p) => p.name === 'system')!;
  assert.ok(!sysAfter.fsConfigRaw.includes('services.odex'));
  assert.ok(!sysAfter.fsConfigRaw.includes('Settings.odex'));
  assert.ok(!sysAfter.fileContextsRaw.includes('Settings\\.odex'));
});

test('auditBootloopRisks catches collapsed trust chain, missing 16KB page align on API 36, and in-place mode', () => {
  const risky = {
    ...DEFAULT_WORKSPACE,
    apiLevel: 36 as const,
    keystore: {
      ...DEFAULT_WORKSPACE.keystore,
      outputMode: 'in_place' as const,
      pageAlign16k: false,
      preservePerRoleKeys: false,
      keepOemUntouched: false,
    },
    packages: DEFAULT_WORKSPACE.packages.map((p) =>
      p.id === 'pkg-wellbeing' ? { ...p, selected: true } : p,
    ),
  };
  const report = auditBootloopRisks(risky);
  assert.ok(report.checks.some((c) => c.code === 'TRUST_CHAIN_COLLAPSED' && c.severity === 'blocker'));
  assert.ok(report.checks.some((c) => c.code === 'PAGE_ALIGN_16K_RECOMMENDED' && c.severity === 'warning'));
  assert.ok(report.checks.some((c) => c.code === 'IN_PLACE_MODE' && c.severity === 'warning'));
  assert.ok(report.checks.some((c) => c.code === 'OEM_APPS_RESIGNED' && c.severity === 'warning'));

  const fixed = applyAllBootloopAutoFixes(risky);
  assert.equal(fixed.keystore.outputMode, 'mirror');
  assert.equal(fixed.keystore.pageAlign16k, true);
  assert.equal(fixed.keystore.preservePerRoleKeys, true);
  assert.equal(fixed.keystore.keepOemUntouched, true);
  assert.equal(fixed.packages.find((p) => p.id === 'pkg-wellbeing')?.selected, false);
});

test('executeResignPipeline blocks execution when critical bootloop risks remain', () => {
  const risky = {
    ...DEFAULT_WORKSPACE,
    art: { ...DEFAULT_WORKSPACE.art, mode: 'keep_unchanged' as const },
  };
  const result = executeResignPipeline(risky, { dryRun: false });
  assert.equal(result.overallStatus, 'blocked');
  assert.equal(result.signedCount, 0);
});
