import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WORKSPACE } from './sampleProject';
import { buildTrustGraph } from './trustGraph';

test('trust graph separates role clusters cleanly and protects APEX/OEM by default', () => {
  const ws = structuredClone(DEFAULT_WORKSPACE);
  const report = buildTrustGraph(ws);

  assert.ok(report.cloneClusterCount >= 3);
  assert.ok(report.preservedClusterCount >= 1);
  assert.equal(report.conflictCount, 0);
  assert.ok(report.readinessScore >= 90);
  assert.equal(report.avbReminderRequired, true);
});

test('trust graph flags split sharedUserId as conflict', () => {
  const ws = structuredClone(DEFAULT_WORKSPACE);
  const sharedPkg = ws.packages.find((p) => p.hasSharedUserId && p.sharedUserId);
  assert.ok(sharedPkg);
  const mutated = {
    ...ws,
    packages: ws.packages.map((p) => (p.id === sharedPkg.id ? { ...p, selected: !p.selected } : p)),
  };
  const report = buildTrustGraph(mutated);
  assert.ok(report.conflictCount > 0);
  assert.ok(report.sharedUidGroups.some((g) => g.isSplit));
  assert.ok(report.readinessScore < 90);
});

test('trust graph flags APEX selected for signing as conflict', () => {
  const ws = structuredClone(DEFAULT_WORKSPACE);
  const mutated = {
    ...ws,
    packages: ws.packages.map((p) =>
      p.kind === 'apex' || p.kind === 'capex' ? { ...p, selected: true } : p,
    ),
  };
  const report = buildTrustGraph(mutated);
  assert.ok(report.clusters.some((c) => c.id.startsWith('apex:') && c.verdict === 'conflict'));
});
