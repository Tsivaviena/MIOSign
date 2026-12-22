import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateSafePartitionSize,
  escapeFileContextPath,
  parseFsConfig,
  synchronizeMioPartition,
} from './mioSync';
import { DEFAULT_WORKSPACE } from './sampleProject';

test('escapeFileContextPath escapes regex metacharacters cleanly', () => {
  const out = escapeFileContextPath('system/priv-app/App (v2)+test/App.apk');
  assert.equal(out, '/system/priv-app/App \\(v2\\)\\+test/App\\.apk');
});

test('parseFsConfig ignores comments and preserves extras', () => {
  const entries = parseFsConfig('# header\n/ 0 0 0755\nsystem/bin/su 0 2000 0750 capabilities=0x0');
  assert.equal(entries.length, 2);
  assert.equal(entries[1].extra, 'capabilities=0x0');
});

test('calculateSafePartitionSize aligns to 4 MiB with ext4 headroom', () => {
  const size = calculateSafePartitionSize(100 * 1024 * 1024, 'ext4', 0);
  assert.equal(size % (4 * 1024 * 1024), 0);
  assert.ok(size >= 112 * 1024 * 1024);
});

test('synchronizeMioPartition adds missing file_contexts and purges oat entries in purge_safe mode', () => {
  const systemPart = DEFAULT_WORKSPACE.partitions.find((p) => p.name === 'system')!;
  const res = synchronizeMioPartition(
    systemPart,
    DEFAULT_WORKSPACE.packages,
    DEFAULT_WORKSPACE.macSigners,
    'purge_safe',
    'arm64',
  );
  assert.ok(res.addedContextEntries.some((c) => c.includes('Settings\\.apk')));
  assert.ok(res.removedFsEntries.includes('system/priv-app/Settings/oat/arm64/Settings.odex'));
  assert.ok(!res.syncedFsConfig.includes('services.odex'));
});

test('synchronizeMioPartition flags bootloop risk when keeping stale ART cache', () => {
  const systemPart = DEFAULT_WORKSPACE.partitions.find((p) => p.name === 'system')!;
  const res = synchronizeMioPartition(
    systemPart,
    DEFAULT_WORKSPACE.packages,
    DEFAULT_WORKSPACE.macSigners,
    'keep_unchanged',
    'arm64',
  );
  assert.ok(res.issues.some((i) => i.severity === 'error' && i.category === 'oat'));
});
