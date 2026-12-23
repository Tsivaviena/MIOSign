import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generateKeyBundle,
  parseKeyBundle,
  serializeKeyBundle,
  TRUST_ROLES,
} from './keyBundle';

test('generateKeyBundle creates passwordless EC-P256 role_set bundle with distinct roles', async () => {
  const bundle = await generateKeyBundle({
    name: 'tucana-test',
    mode: 'role_set',
    algorithm: 'EC-P256',
    validityDays: 3650,
  });
  assert.equal(bundle.format, 'miosign-key-bundle/v1');
  assert.equal(bundle.mode, 'role_set');
  assert.equal(Object.keys(bundle.keys).length, TRUST_ROLES.length);
  const uniqueFingerprints = new Set(TRUST_ROLES.map((r) => bundle.keys[r].sha256));
  assert.equal(uniqueFingerprints.size, TRUST_ROLES.length);
  assert.match(bundle.keys.platform.certPem, /^-----BEGIN CERTIFICATE-----/);

  const reparsed = parseKeyBundle(serializeKeyBundle(bundle));
  assert.equal(reparsed.name, 'tucana-test');
  assert.equal(reparsed.keys.releasekey.sha256, bundle.keys.releasekey.sha256);
});

test('generateKeyBundle creates single mode sharing one fingerprint across roles', async () => {
  const bundle = await generateKeyBundle({
    name: 'single-key',
    mode: 'single',
    algorithm: 'EC-P256',
  });
  const uniqueFingerprints = new Set(TRUST_ROLES.map((r) => bundle.keys[r].sha256));
  assert.equal(uniqueFingerprints.size, 1);
});

test('parseKeyBundle rejects invalid format', () => {
  assert.throws(() => parseKeyBundle('{"format":"wrong"}'), /Format \.key non reconnu/);
});
