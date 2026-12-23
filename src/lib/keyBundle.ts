import type { TrustRole } from '../types/workspace';

export const TRUST_ROLES: TrustRole[] = [
  'platform',
  'shared',
  'media',
  'networkstack',
  'bluetooth',
  'nfc',
  'sdk_sandbox',
  'releasekey',
];

export type KeyAlgorithm = 'RSA-2048' | 'RSA-4096' | 'EC-P256';
export type KeyBundleMode = 'role_set' | 'single';

export interface KeyBundleEntry {
  certPem: string;
  keyPk8B64: string;
  certDerHex: string;
  sha256: string;
}

export interface KeyBundle {
  format: 'miosign-key-bundle/v1';
  name: string;
  mode: KeyBundleMode;
  algorithm: KeyAlgorithm;
  subjectCn: string;
  validityDays: number;
  createdAt: string;
  keys: Record<TrustRole, KeyBundleEntry>;
}

// ---------- Minimal ASN.1 DER helpers for self-signed X.509 v3 certificates ----------

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function derLen(len: number): Uint8Array {
  if (len < 0x80) return new Uint8Array([len]);
  const bytes: number[] = [];
  let tmp = len;
  while (tmp > 0) {
    bytes.unshift(tmp & 0xff);
    tmp >>>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes([new Uint8Array([tag]), derLen(content.length), content]);
}

function derSeq(items: Uint8Array[]): Uint8Array {
  return derTag(0x30, concatBytes(items));
}

function derSet(items: Uint8Array[]): Uint8Array {
  return derTag(0x31, concatBytes(items));
}

function derInt(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && (bytes[start + 1] & 0x80) === 0) {
    start += 1;
  }
  const sliced = bytes.slice(start);
  if ((sliced[0] & 0x80) !== 0) {
    return derTag(0x02, concatBytes([new Uint8Array([0]), sliced]));
  }
  return derTag(0x02, sliced);
}

function derOid(oid: number[]): Uint8Array {
  const out: number[] = [oid[0] * 40 + oid[1]];
  for (let i = 2; i < oid.length; i += 1) {
    let v = oid[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < enc.length - 1; j += 1) {
      enc[j] |= 0x80;
    }
    out.push(...enc);
  }
  return derTag(0x06, new Uint8Array(out));
}

function derUtf8(value: string): Uint8Array {
  return derTag(0x0c, new TextEncoder().encode(value));
}

function derBitString(bytes: Uint8Array): Uint8Array {
  return derTag(0x03, concatBytes([new Uint8Array([0]), bytes]));
}

function derNull(): Uint8Array {
  return new Uint8Array([0x05, 0x00]);
}

function derGeneralizedTime(date: Date): Uint8Array {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const str =
    pad(date.getUTCFullYear(), 4) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x18, new TextEncoder().encode(str));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function derToPem(der: Uint8Array, label: string): string {
  const b64 = bytesToBase64(der);
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// Convert Web Crypto IEEE P1363 ECDSA signature (r || s) to ASN.1 DER SEQUENCE { r, s }
function ecdsaP1363ToDer(sig: Uint8Array): Uint8Array {
  const half = sig.length / 2;
  return derSeq([derInt(sig.slice(0, half)), derInt(sig.slice(half))]);
}

function buildName(cn: string, org: string): Uint8Array {
  return derSeq([
    derSet([derSeq([derOid([2, 5, 4, 3]), derUtf8(cn)])]),
    derSet([derSeq([derOid([2, 5, 4, 10]), derUtf8(org)])]),
  ]);
}

async function generateSingleEntry(
  algorithm: KeyAlgorithm,
  commonName: string,
  validityDays: number,
): Promise<KeyBundleEntry> {
  const subtle = globalThis.crypto.subtle;
  const isEc = algorithm === 'EC-P256';

  const keyPair = isEc
    ? await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    : await subtle.generateKey(
        {
          name: 'RSASSA-PKCS1-v1_5',
          modulusLength: algorithm === 'RSA-4096' ? 4096 : 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
        true,
        ['sign', 'verify'],
      );

  const spki = new Uint8Array(await subtle.exportKey('spki', keyPair.publicKey));
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', keyPair.privateKey));

  const sigAlg = isEc
    ? derSeq([derOid([1, 2, 840, 10045, 4, 3, 2])]) // ecdsa-with-SHA256
    : derSeq([derOid([1, 2, 840, 113549, 1, 1, 11]), derNull()]); // sha256WithRSAEncryption

  const serial = new Uint8Array(16);
  globalThis.crypto.getRandomValues(serial);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + validityDays * 86_400_000);
  const name = buildName(commonName, 'MioSign Custom Build');

  const tbs = derSeq([
    derTag(0xa0, derInt(new Uint8Array([2]))), // X.509 v3
    derInt(serial),
    sigAlg,
    name,
    derSeq([derGeneralizedTime(notBefore), derGeneralizedTime(notAfter)]),
    name,
    spki,
  ]);

  const rawSig = new Uint8Array(
    await subtle.sign(
      isEc ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' },
      keyPair.privateKey,
      tbs as BufferSource,
    ),
  );
  const sigDer = isEc ? ecdsaP1363ToDer(rawSig) : rawSig;
  const certDer = derSeq([tbs, sigAlg, derBitString(sigDer)]);
  const hashBuf = await subtle.digest('SHA-256', certDer as BufferSource);

  return {
    certPem: derToPem(certDer, 'CERTIFICATE'),
    keyPk8B64: bytesToBase64(pkcs8),
    certDerHex: bytesToHex(certDer),
    sha256: bytesToHex(new Uint8Array(hashBuf)),
  };
}

export async function generateKeyBundle(options: {
  name: string;
  mode: KeyBundleMode;
  algorithm: KeyAlgorithm;
  subjectCn?: string;
  validityDays?: number;
}): Promise<KeyBundle> {
  const cleanName = options.name.trim() || 'miosign-key';
  const subjectCn = options.subjectCn?.trim() || 'MioSign Custom ROM Build';
  const validityDays = Math.max(365, Math.min(20000, options.validityDays ?? 10000));

  const keys = {} as Record<TrustRole, KeyBundleEntry>;
  if (options.mode === 'single') {
    const sharedEntry = await generateSingleEntry(options.algorithm, subjectCn, validityDays);
    for (const role of TRUST_ROLES) {
      keys[role] = sharedEntry;
    }
  } else {
    for (const role of TRUST_ROLES) {
      keys[role] = await generateSingleEntry(options.algorithm, `${subjectCn} (${role})`, validityDays);
    }
  }

  return {
    format: 'miosign-key-bundle/v1',
    name: cleanName,
    mode: options.mode,
    algorithm: options.algorithm,
    subjectCn,
    validityDays,
    createdAt: new Date().toISOString(),
    keys,
  };
}

export function serializeKeyBundle(bundle: KeyBundle): string {
  return JSON.stringify(bundle, null, 2) + '\n';
}

export function parseKeyBundle(rawText: string): KeyBundle {
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error('Fichier .key invalide : JSON illisible.');
  }
  if (!data || typeof data !== 'object') {
    throw new Error('Fichier .key invalide : structure inattendue.');
  }
  const obj = data as Partial<KeyBundle>;
  if (obj.format !== 'miosign-key-bundle/v1') {
    throw new Error('Format .key non reconnu (attendu : miosign-key-bundle/v1).');
  }
  if (!obj.keys || typeof obj.keys !== 'object') {
    throw new Error('Fichier .key incomplet : section keys manquante.');
  }
  for (const role of TRUST_ROLES) {
    const entry = obj.keys[role];
    if (!entry || !entry.certPem || !entry.keyPk8B64 || !entry.certDerHex || !entry.sha256) {
      throw new Error(`Fichier .key incomplet : rôle manquant (${role}).`);
    }
  }
  return obj as KeyBundle;
}

export function downloadKeyBundle(bundle: KeyBundle): string {
  const safeBase = bundle.name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || 'miosign';
  const fileName = safeBase.endsWith('.key') ? safeBase : `${safeBase}.key`;
  const blob = new Blob([serializeKeyBundle(bundle)], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return fileName;
}
