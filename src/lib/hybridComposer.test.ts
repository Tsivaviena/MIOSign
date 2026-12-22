import test from 'node:test';
import assert from 'node:assert/strict';
import { buildComposeCommand, summarizeHybridSources } from './hybridComposer';
import { DEFAULT_WORKSPACE } from './sampleProject';

test('buildComposeCommand quotes spaces safely and includes Davinci + Tucana partitions', () => {
  const cmd = buildComposeCommand({
    enabled: true,
    outputProjectPath: '/home/dev/MIO Projects/Tucana Davinci',
    baseProjectPath: '/home/dev/MIO/tucana_base',
    partitionSources: {
      system: '/home/dev/MIO/davinci/system',
      system_ext: '/home/dev/MIO/davinci/system_ext',
      product: '/home/dev/MIO/davinci/product',
      vendor: '/home/dev/MIO/tucana_base/vendor',
    },
  });

  assert.match(cmd, /^rom-resigner compose /);
  assert.ok(cmd.includes("--out '/home/dev/MIO Projects/Tucana Davinci'"));
  assert.ok(cmd.includes('--base /home/dev/MIO/tucana_base'));
  assert.ok(cmd.includes('--system /home/dev/MIO/davinci/system'));
  assert.ok(cmd.includes('--system-ext /home/dev/MIO/davinci/system_ext'));
  assert.ok(cmd.includes('--product /home/dev/MIO/davinci/product'));
  assert.ok(cmd.includes('--vendor /home/dev/MIO/tucana_base/vendor'));
});

test('summarizeHybridSources detects complete Davinci + Tucana preset', () => {
  const summary = summarizeHybridSources(DEFAULT_WORKSPACE.hybridMix);
  assert.equal(summary.hasSystem, true);
  assert.equal(summary.hasVendor, true);
  assert.equal(summary.missingRecommended.length, 0);
  assert.ok(summary.configuredCount >= 4);
});
