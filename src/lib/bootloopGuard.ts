import type { SignatureScheme, WorkspaceState } from '../types/workspace';

export interface BootloopCheck {
  id: string;
  severity: 'blocker' | 'warning' | 'ok';
  code: string;
  title: string;
  detail: string;
  affectedPaths: string[];
  autoFixable: boolean;
  fixAction?:
    | 'align_shared_uid'
    | 'switch_art_purge'
    | 'enable_v2_v3'
    | 'enable_page_align'
    | 'enable_page_align_16k'
    | 'enable_per_role_keys'
    | 'protect_oem_apps'
    | 'switch_mirror_mode'
    | 'enable_backups'
    | 'deselect_apex'
    | 'sync_mac_perms'
    | 'switch_custom_keys';
}

export interface BootloopAuditReport {
  readyToFlash: boolean;
  blockerCount: number;
  warningCount: number;
  okCount: number;
  checks: BootloopCheck[];
}

export function auditBootloopRisks(workspace: WorkspaceState): BootloopAuditReport {
  const checks: BootloopCheck[] = [];
  const selected = workspace.packages.filter((p) => p.selected);

  // 1. sharedUserId consistency (critical cause of INSTALL_FAILED_SHARED_USER_INCOMPATIBLE / bootloop)
  const uidGroups = new Map<string, { selected: string[]; unselected: string[] }>();
  for (const pkg of workspace.packages) {
    if (!pkg.hasSharedUserId || !pkg.sharedUserId) continue;
    const entry = uidGroups.get(pkg.sharedUserId) ?? { selected: [], unselected: [] };
    if (pkg.selected) entry.selected.push(pkg.relativePath);
    else entry.unselected.push(pkg.relativePath);
    uidGroups.set(pkg.sharedUserId, entry);
  }
  const splitUids: string[] = [];
  for (const [uid, grp] of uidGroups.entries()) {
    if (grp.selected.length > 0 && grp.unselected.length > 0) {
      splitUids.push(`${uid} (${grp.selected.length} inclus / ${grp.unselected.length} exclu(s))`);
    }
  }
  if (splitUids.length > 0) {
    checks.push({
      id: 'shared-uid-split',
      severity: 'blocker',
      code: 'SHARED_UID_SPLIT',
      title: 'Conflit sharedUserId entre paquets resignés et exclus',
      detail: `Si deux APK partagent le même sharedUserId mais des certificats différents, PackageManager rejette le paquet et system_server peut bootlooper : ${splitUids.join(', ')}.`,
      affectedPaths: Array.from(uidGroups.values())
        .filter((g) => g.selected.length > 0 && g.unselected.length > 0)
        .flatMap((g) => g.unselected),
      autoFixable: true,
      fixAction: 'align_shared_uid',
    });
  } else {
    checks.push({
      id: 'shared-uid-ok',
      severity: 'ok',
      code: 'SHARED_UID_OK',
      title: 'Groupes sharedUserId cohérents',
      detail: 'Tous les APK partageant un même UID système seront signés avec la même clé.',
      affectedPaths: [],
      autoFixable: false,
    });
  }

  // 2. Stale ART cache (.odex/.vdex/.art)
  const selectedWithOat = selected.filter((p) => p.oatFiles.length > 0);
  if (workspace.art.mode === 'keep_unchanged' && selectedWithOat.length > 0) {
    checks.push({
      id: 'art-stale-blocker',
      severity: 'blocker',
      code: 'ART_STALE_CACHE',
      title: 'Ancien cache ART conservé sur des APK/JAR resignés',
      detail: `${selectedWithOat.length} paquet(s) disposent encore de fichiers .odex/.vdex/.art précompilés incompatibles avec les nouvelles signatures : risque très élevé de crash zygote / bootloop.`,
      affectedPaths: selectedWithOat.flatMap((p) => p.oatFiles),
      autoFixable: true,
      fixAction: 'switch_art_purge',
    });
  } else if (workspace.art.mode === 'rebuild_dex2oat') {
    checks.push({
      id: 'art-rebuild-warn',
      severity: 'warning',
      code: 'ART_HOST_BINARY_REQUIRED',
      title: 'Vérifier le pack binaire dex2oat hôte exact',
      detail: `La régénération hors ligne exige dex2oat API ${workspace.art.apiLevel} (${workspace.art.instructionSet}) et un boot-image concordant. En son absence, MioSign bascule automatiquement vers purge_safe.`,
      affectedPaths: selectedWithOat.map((p) => p.relativePath),
      autoFixable: true,
      fixAction: 'switch_art_purge',
    });
  } else {
    checks.push({
      id: 'art-safe-ok',
      severity: 'ok',
      code: 'ART_SAFE',
      title: 'Cache ART sécurisé (purge_safe)',
      detail:
        selectedWithOat.length > 0
          ? `${selectedWithOat.reduce((s, p) => s + p.oatFiles.length, 0)} fichier(s) oat/ obsolète(s) seront purgés et retirés de Mio-Kitchen.`
          : 'Aucun fichier .odex/.vdex/.art obsolète restant sur les paquets sélectionnés.',
      affectedPaths: [],
      autoFixable: false,
    });
  }

  // 3. APEX / CAPEX signed with apksigner causes apexd failure -> bootloop
  const selectedApex = selected.filter((p) => p.kind === 'apex' || p.kind === 'capex');
  if (selectedApex.length > 0) {
    checks.push({
      id: 'apex-blocker',
      severity: 'blocker',
      code: 'APEX_UNSAFE_SIGN',
      title: 'Modules APEX/CAPEX sélectionnés sans chaîne AVB/apexer',
      detail:
        'Resigner un .apex/.capex avec apksigner corrompt son payload ext4/AVB et empêche apexd de le monter au boot. Exclue-les tant que apexer + avbtool + vbmeta ne sont pas re-signés ensemble.',
      affectedPaths: selectedApex.map((p) => p.relativePath),
      autoFixable: true,
      fixAction: 'deselect_apex',
    });
  } else {
    checks.push({
      id: 'apex-ok',
      severity: 'ok',
      code: 'APEX_PROTECTED',
      title: 'Conteneurs APEX/CAPEX préservés',
      detail: 'Aucun module APEX/CAPEX ne sera altéré par apksigner.',
      affectedPaths: [],
      autoFixable: false,
    });
  }

  // 4. APK Signature Scheme v2/v3 (or v3.1) required on Android 11–17
  const hasV2 = workspace.keystore.schemes.includes('v2');
  const hasV3 =
    workspace.keystore.schemes.includes('v3') || workspace.keystore.schemes.includes('v3.1');
  if (workspace.apiLevel >= 30 && (!hasV2 || !hasV3)) {
    checks.push({
      id: 'scheme-v2v3-blocker',
      severity: 'blocker',
      code: 'MISSING_V2_V3',
      title: 'Schémas v2/v3 manquants pour Android 11–17',
      detail: `Sur API ${workspace.apiLevel}, Android exige au moins la signature v2 (et v3/v3.1 recommandé). Sans elle, PackageManager refuse les APK système au démarrage.`,
      affectedPaths: [],
      autoFixable: true,
      fixAction: 'enable_v2_v3',
    });
  } else {
    checks.push({
      id: 'scheme-ok',
      severity: 'ok',
      code: 'SCHEMES_OK',
      title: `Schémas ${workspace.keystore.schemes.join('/')} conformes`,
      detail: `Compatible avec Android API ${workspace.apiLevel}.`,
      affectedPaths: [],
      autoFixable: false,
    });
  }

  // 5. Trust chain separation (never collapse platform/shared/media/networkstack onto a single key)
  if (!workspace.keystore.preservePerRoleKeys) {
    checks.push({
      id: 'trust-chain-blocker',
      severity: 'blocker',
      code: 'TRUST_CHAIN_COLLAPSED',
      title: 'Chaîne de confiance écrasée sur une seule clé',
      detail:
        'Signer platform, shared, media, networkstack et releasekey avec une clé unique brise la séparation des privilèges SELinux / signature permissions sur Android 12–17.',
      affectedPaths: [],
      autoFixable: true,
      fixAction: 'enable_per_role_keys',
    });
  } else {
    checks.push({
      id: 'trust-chain-ok',
      severity: 'ok',
      code: 'TRUST_CHAIN_OK',
      title: 'Chaîne de confiance par rôle préservée',
      detail:
        'Chaque rôle (platform, shared, media, networkstack, bluetooth, nfc, sdk_sandbox, releasekey) conserve sa propre paire de clés et son entrée mac_permissions.xml.',
      affectedPaths: [],
      autoFixable: false,
    });
  }

  // 6. Protect OEM / third-party signed apps unless explicitly opted out
  const selectedOemNonApex = selected.filter(
    (p) => p.originalCertTag === 'oem_custom' && p.kind !== 'apex' && p.kind !== 'capex',
  );
  if (!workspace.keystore.keepOemUntouched && selectedOemNonApex.length > 0) {
    checks.push({
      id: 'oem-untouched-warn',
      severity: 'warning',
      code: 'OEM_APPS_RESIGNED',
      title: 'Applications OEM / tiers incluses dans la resignature',
      detail: `${selectedOemNonApex.length} paquet(s) tiers/OEM risquent de casser Google Play / mises à jour ou leurs permissions signature.`,
      affectedPaths: selectedOemNonApex.map((p) => p.relativePath),
      autoFixable: true,
      fixAction: 'protect_oem_apps',
    });
  }

  // 7. Multi-partition mac_permissions.xml mapping
  const missingMac: string[] = [];
  for (const pkg of selected) {
    if (pkg.kind !== 'apk' || pkg.originalCertTag === 'releasekey') continue;
    if (pkg.originalCertTag === 'oem_custom' && workspace.keystore.keepOemUntouched) continue;
    const matched = workspace.macSigners.some(
      (m) =>
        m.seinfo === pkg.originalCertTag ||
        (m.packageName && m.packageName === pkg.packageName),
    );
    if (!matched) {
      missingMac.push(`${pkg.relativePath} (${pkg.originalCertTag})`);
    }
  }
  if (missingMac.length > 0) {
    checks.push({
      id: 'mac-missing-blocker',
      severity: 'blocker',
      code: 'MAC_PERMS_MISSING',
      title: 'Entrées mac_permissions.xml manquantes (SELinux AVC denial)',
      detail:
        'Sans correspondance certificat → seinfo dans *_mac_permissions.xml de la partition, les apps système perdent leurs privilèges SELinux et crashent au démarrage.',
      affectedPaths: missingMac,
      autoFixable: true,
      fixAction: 'sync_mac_perms',
    });
  } else {
    checks.push({
      id: 'mac-ok',
      severity: 'ok',
      code: 'MAC_PERMS_OK',
      title: `mac_permissions.xml couvert (${workspace.macSigners.length} partitions)`,
      detail: 'Toutes les applications système sélectionnées disposent d’une règle SELinux.',
      affectedPaths: [],
      autoFixable: false,
    });
  }

  // 8. zipalign -p 4k / -P 16 (required on Android 15/16/17 16 KB page-size kernels)
  if (!workspace.keystore.pageAlign4k) {
    checks.push({
      id: 'zipalign-warn',
      severity: 'warning',
      code: 'ZIPALIGN_DISABLED',
      title: 'Alignement zipalign -p désactivé',
      detail:
        'Les bibliothèques natives (.so) non compressées et resources.arsc doivent être alignées sur 4 octets / page mémoire sur Android 11–17.',
      affectedPaths: [],
      autoFixable: true,
      fixAction: 'enable_page_align',
    });
  } else if (workspace.apiLevel >= 35 && !workspace.keystore.pageAlign16k) {
    checks.push({
      id: 'zipalign-16k-warn',
      severity: 'warning',
      code: 'PAGE_ALIGN_16K_RECOMMENDED',
      title: `Alignement 16 Ko (-P 16) recommandé sur Android API ${workspace.apiLevel}`,
      detail:
        'Android 15/16/17 prend en charge les noyaux à pages mémoire 16 Ko. Active zipalign -p -P 16 -f 4 (repli auto sur -p -f 4 si zipalign ancien).',
      affectedPaths: [],
      autoFixable: true,
      fixAction: 'enable_page_align_16k',
    });
  }

  // 9. Mirror mode recommendation vs in-place modification
  if (workspace.keystore.outputMode === 'in_place') {
    checks.push({
      id: 'in-place-warn',
      severity: 'warning',
      code: 'IN_PLACE_MODE',
      title: 'Mode sur place actif (le projet source sera modifié)',
      detail:
        'MioSign créera une sauvegarde de config/, mais le mode Projet miroir crée un clone complet compilable dans Mio-Kitchen sans jamais altérer la source.',
      affectedPaths: [workspace.mioProjectPath],
      autoFixable: true,
      fixAction: 'switch_mirror_mode',
    });
  }

  // 10. Backup & copy-mode safety
  if (!workspace.keystore.workOnCopy || !workspace.keystore.backupConfigBeforeSync) {
    checks.push({
      id: 'backup-warn',
      severity: 'warning',
      code: 'NO_BACKUP',
      title: 'Sauvegarde config/ ou mode copie désactivé',
      detail:
        'Sans copie ni sauvegarde horodatée, une interruption laisse le projet Mio-Kitchen partiellement modifié.',
      affectedPaths: [],
      autoFixable: true,
      fixAction: 'enable_backups',
    });
  }

  // 11. Public AOSP keys warning
  if (workspace.keystore.mode === 'aosp_public_warning') {
    checks.push({
      id: 'aosp-keys-warn',
      severity: 'warning',
      code: 'PUBLIC_AOSP_KEYS',
      title: 'Clés AOSP publiques utilisées',
      detail: 'Adapté aux tests locaux uniquement. Utilise un trousseau unique pour toute ROM distribuée.',
      affectedPaths: [],
      autoFixable: true,
      fixAction: 'switch_custom_keys',
    });
  }

  const blockerCount = checks.filter((c) => c.severity === 'blocker').length;
  const warningCount = checks.filter((c) => c.severity === 'warning').length;
  const okCount = checks.filter((c) => c.severity === 'ok').length;

  return {
    readyToFlash: blockerCount === 0,
    blockerCount,
    warningCount,
    okCount,
    checks,
  };
}

export function applyBootloopAutoFix(
  workspace: WorkspaceState,
  action: NonNullable<BootloopCheck['fixAction']>,
): WorkspaceState {
  switch (action) {
    case 'align_shared_uid': {
      const activeUids = new Set(
        workspace.packages
          .filter((p) => p.selected && p.hasSharedUserId && p.sharedUserId)
          .map((p) => p.sharedUserId!),
      );
      return {
        ...workspace,
        packages: workspace.packages.map((p) =>
          p.hasSharedUserId && p.sharedUserId && activeUids.has(p.sharedUserId)
            ? { ...p, selected: true }
            : p,
        ),
      };
    }
    case 'switch_art_purge':
      return {
        ...workspace,
        art: { ...workspace.art, mode: 'purge_safe' },
      };
    case 'enable_v2_v3': {
      const nextSet = new Set<SignatureScheme>([...workspace.keystore.schemes, 'v2']);
      if (!nextSet.has('v3') && !nextSet.has('v3.1')) {
        nextSet.add('v3');
      }
      const order: SignatureScheme[] = ['v1', 'v2', 'v3', 'v3.1', 'v4'];
      const merged = order.filter((s) => nextSet.has(s));
      return {
        ...workspace,
        keystore: { ...workspace.keystore, schemes: merged },
      };
    }
    case 'enable_page_align':
      return {
        ...workspace,
        keystore: { ...workspace.keystore, pageAlign4k: true },
      };
    case 'enable_page_align_16k':
      return {
        ...workspace,
        keystore: { ...workspace.keystore, pageAlign4k: true, pageAlign16k: true },
      };
    case 'enable_per_role_keys':
      return {
        ...workspace,
        keystore: { ...workspace.keystore, preservePerRoleKeys: true },
      };
    case 'protect_oem_apps':
      return {
        ...workspace,
        keystore: { ...workspace.keystore, keepOemUntouched: true },
        packages: workspace.packages.map((p) =>
          p.originalCertTag === 'oem_custom' ? { ...p, selected: false } : p,
        ),
      };
    case 'switch_mirror_mode':
      return {
        ...workspace,
        keystore: { ...workspace.keystore, outputMode: 'mirror', workOnCopy: true },
      };
    case 'enable_backups':
      return {
        ...workspace,
        keystore: { ...workspace.keystore, workOnCopy: true, backupConfigBeforeSync: true },
      };
    case 'deselect_apex':
      return {
        ...workspace,
        packages: workspace.packages.map((p) =>
          p.kind === 'apex' || p.kind === 'capex' ? { ...p, selected: false } : p,
        ),
      };
    case 'sync_mac_perms': {
      const nextMacs = [...workspace.macSigners];
      for (const pkg of workspace.packages) {
        if (!pkg.selected || pkg.kind !== 'apk' || pkg.originalCertTag === 'releasekey') continue;
        if (pkg.originalCertTag === 'oem_custom' && workspace.keystore.keepOemUntouched) continue;
        const exists = nextMacs.some(
          (m) =>
            m.seinfo === pkg.originalCertTag ||
            (m.packageName && m.packageName === pkg.packageName),
        );
        if (!exists) {
          nextMacs.push({
            partition: pkg.partition,
            filePath: `${pkg.partition}/etc/selinux/${pkg.partition}_mac_permissions.xml`,
            certHex:
              pkg.originalCertHexPrefix.replace(/[^0-9a-f]/gi, '').slice(0, 24) ||
              '308204a80000000000000001',
            seinfo: pkg.originalCertTag,
            packageName: pkg.packageName,
          });
        }
      }
      return { ...workspace, macSigners: nextMacs };
    }
    case 'switch_custom_keys':
      return {
        ...workspace,
        keystore: { ...workspace.keystore, mode: 'custom_generated' },
      };
  }
}

export function applyAllBootloopAutoFixes(workspace: WorkspaceState): WorkspaceState {
  let current = workspace;
  const report = auditBootloopRisks(current);
  for (const check of report.checks) {
    if (check.severity !== 'ok' && check.autoFixable && check.fixAction) {
      current = applyBootloopAutoFix(current, check.fixAction);
    }
  }
  return current;
}
