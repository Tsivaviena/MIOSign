import type { PartitionName, RomPackage, TrustRole, WorkspaceState } from '../types/workspace';

export type ClusterVerdict = 'clone_per_role' | 'preserve_origin' | 'protect_apex' | 'conflict';

export interface TrustCluster {
  id: string;
  certTag: TrustRole | 'oem_custom';
  certHexSample: string;
  targetRole: TrustRole | null;
  verdict: ClusterVerdict;
  reason: string;
  packageCount: number;
  selectedCount: number;
  systemCriticalCount: number;
  sharedUserIds: string[];
  partitions: PartitionName[];
  macSeinfoMatched: boolean;
  v1OnlyCount: number;
  packages: RomPackage[];
}

export interface SharedUidGroup {
  sharedUserId: string;
  certTags: Array<TrustRole | 'oem_custom'>;
  packageCount: number;
  selectedCount: number;
  isSplit: boolean;
  packages: string[];
}

export interface TrustGraphReport {
  clusters: TrustCluster[];
  sharedUidGroups: SharedUidGroup[];
  cloneClusterCount: number;
  preservedClusterCount: number;
  conflictCount: number;
  totalPackages: number;
  avbReminderRequired: boolean;
  gmsDetected: boolean;
  readinessScore: number; // 0-100
}

const ROLE_ORDER: Array<TrustRole | 'oem_custom'> = [
  'platform',
  'shared',
  'media',
  'networkstack',
  'bluetooth',
  'nfc',
  'sdk_sandbox',
  'releasekey',
  'oem_custom',
];

const GMS_HINTS = ['com.google.android.gms', 'com.android.vending', 'com.google.android.gsf'];

function isGmsPackage(pkg: RomPackage): boolean {
  const lowerPkg = pkg.packageName.toLowerCase();
  const lowerPath = pkg.relativePath.toLowerCase();
  return (
    GMS_HINTS.some((h) => lowerPkg.includes(h)) ||
    lowerPath.includes('gmscore') ||
    lowerPath.includes('phonesky') ||
    lowerPath.includes('googleservicesframework')
  );
}

export function buildTrustGraph(workspace: WorkspaceState): TrustGraphReport {
  const clusterMap = new Map<string, RomPackage[]>();
  const uidMap = new Map<string, RomPackage[]>();
  let gmsDetected = false;
  let avbReminderRequired = false;

  for (const pkg of workspace.packages) {
    if (isGmsPackage(pkg)) gmsDetected = true;
    if (pkg.kind === 'apex' || pkg.kind === 'capex') avbReminderRequired = true;

    const key =
      pkg.kind === 'apex' || pkg.kind === 'capex'
        ? `apex:${pkg.originalCertTag}`
        : pkg.originalCertTag;
    const list = clusterMap.get(key) ?? [];
    list.push(pkg);
    clusterMap.set(key, list);

    if (pkg.hasSharedUserId && pkg.sharedUserId) {
      const ulist = uidMap.get(pkg.sharedUserId) ?? [];
      ulist.push(pkg);
      uidMap.set(pkg.sharedUserId, ulist);
    }
  }

  const sharedUidGroups: SharedUidGroup[] = [];
  const splitUidSet = new Set<string>();
  for (const [uid, pkgs] of uidMap.entries()) {
    const certTags = Array.from(new Set(pkgs.map((p) => p.originalCertTag)));
    const selectedCount = pkgs.filter((p) => p.selected).length;
    const selectionSplit = selectedCount > 0 && selectedCount < pkgs.length;
    const certSplit = certTags.length > 1;
    const isSplit = selectionSplit || certSplit;
    if (isSplit) splitUidSet.add(uid);

    sharedUidGroups.push({
      sharedUserId: uid,
      certTags,
      packageCount: pkgs.length,
      selectedCount,
      isSplit,
      packages: pkgs.map((p) => p.relativePath),
    });
  }
  sharedUidGroups.sort((a, b) => Number(b.isSplit) - Number(a.isSplit) || a.sharedUserId.localeCompare(b.sharedUserId));

  const clusters: TrustCluster[] = [];
  for (const [id, pkgs] of clusterMap.entries()) {
    const first = pkgs[0];
    const isApexCluster = id.startsWith('apex:');
    const certTag = first.originalCertTag;
    const selectedCount = pkgs.filter((p) => p.selected).length;
    const systemCriticalCount = pkgs.filter((p) => p.isSystemCritical).length;
    const sharedUserIds = Array.from(
      new Set(pkgs.map((p) => p.sharedUserId).filter((u): u is string => Boolean(u))),
    );
    const partitions = Array.from(new Set(pkgs.map((p) => p.partition)));
    const v1OnlyCount = pkgs.filter(
      (p) => p.kind === 'apk' && p.schemes.includes('v1') && !p.schemes.includes('v2') && !p.schemes.includes('v3'),
    ).length;

    const macSeinfoMatched =
      isApexCluster ||
      certTag === 'releasekey' ||
      certTag === 'oem_custom' ||
      workspace.macSigners.some((m) => m.seinfo === certTag);

    const hasSplitUid = sharedUserIds.some((u) => splitUidSet.has(u));

    let verdict: ClusterVerdict;
    let targetRole: TrustRole | null;
    let reason: string;

    if (isApexCluster) {
      if (selectedCount > 0) {
        verdict = 'conflict';
        targetRole = null;
        reason = 'Conteneur APEX/CAPEX sélectionné : apexd refusera le montage sans apexer + avbtool.';
      } else {
        verdict = 'protect_apex';
        targetRole = null;
        reason = 'Protégé automatiquement (signature AVB/apexer conservée intacte).';
      }
    } else if (certTag === 'oem_custom' && workspace.keystore.keepOemUntouched) {
      verdict = selectedCount > 0 ? 'conflict' : 'preserve_origin';
      targetRole = null;
      reason =
        selectedCount > 0
          ? 'Clé OEM/tiers sélectionnée alors que la protection OEM est active.'
          : 'Clé OEM/tiers préservée (évite de casser GMS / apps autonomes).';
    } else if (hasSplitUid || !macSeinfoMatched) {
      verdict = 'conflict';
      targetRole = certTag === 'oem_custom' ? 'releasekey' : certTag;
      reason = hasSplitUid
        ? 'Un groupe sharedUserId est divisé entre paquets inclus/exclus ou rôles différents.'
        : `Aucune entrée seinfo="${certTag}" trouvée dans mac_permissions.xml.`;
    } else {
      verdict = 'clone_per_role';
      targetRole = certTag === 'oem_custom' ? 'releasekey' : certTag;
      reason = workspace.keystore.preservePerRoleKeys
        ? `Clonage 1-à-1 vers la nouvelle clé dédiée "${targetRole}".`
        : 'Attention : toutes les clés sont fusionnées sur un seul certificat.';
    }

    clusters.push({
      id,
      certTag,
      certHexSample: first.originalCertHexPrefix,
      targetRole,
      verdict,
      reason,
      packageCount: pkgs.length,
      selectedCount,
      systemCriticalCount,
      sharedUserIds,
      partitions,
      macSeinfoMatched,
      v1OnlyCount,
      packages: pkgs,
    });
  }

  clusters.sort((a, b) => {
    const score = (v: ClusterVerdict) =>
      v === 'conflict' ? 0 : v === 'clone_per_role' ? 1 : v === 'protect_apex' ? 2 : 3;
    const diff = score(a.verdict) - score(b.verdict);
    if (diff !== 0) return diff;
    return ROLE_ORDER.indexOf(a.certTag) - ROLE_ORDER.indexOf(b.certTag);
  });

  const cloneClusterCount = clusters.filter((c) => c.verdict === 'clone_per_role').length;
  const preservedClusterCount = clusters.filter(
    (c) => c.verdict === 'preserve_origin' || c.verdict === 'protect_apex',
  ).length;
  const conflictCount = clusters.filter((c) => c.verdict === 'conflict').length;

  let readinessScore = 100;
  readinessScore -= conflictCount * 22;
  if (!workspace.keystore.preservePerRoleKeys) readinessScore -= 25;
  if (workspace.keystore.outputMode === 'in_place') readinessScore -= 10;
  if (workspace.art.mode === 'keep_unchanged') readinessScore -= 20;
  if (!workspace.keystore.schemes.includes('v2')) readinessScore -= 15;
  if (workspace.apiLevel >= 35 && !workspace.keystore.pageAlign16k) readinessScore -= 5;
  readinessScore = Math.max(0, Math.min(100, readinessScore));

  return {
    clusters,
    sharedUidGroups,
    cloneClusterCount,
    preservedClusterCount,
    conflictCount,
    totalPackages: workspace.packages.length,
    avbReminderRequired,
    gmsDetected,
    readinessScore,
  };
}
