import type { OutputProjectMode, TrustRole, WorkspaceState } from '../types/workspace';
import { auditBootloopRisks, type BootloopAuditReport } from './bootloopGuard';
import { formatBytes, synchronizeMioPartition } from './mioSync';

export type PipelineStepId =
  | 'preflight'
  | 'keystore'
  | 'resign'
  | 'mac_permissions'
  | 'art_cache'
  | 'mio_sync'
  | 'verify';

export type PipelineStepStatus = 'idle' | 'running' | 'done' | 'warning' | 'error';

export interface PipelineStepRecord {
  id: PipelineStepId;
  title: string;
  status: PipelineStepStatus;
  summary: string;
}

export interface PipelineRunResult {
  executedAt: string;
  dryRun: boolean;
  outputMode: OutputProjectMode;
  targetProjectPath: string;
  overallStatus: 'success' | 'warning' | 'blocked';
  newCertFingerprint: string;
  roleFingerprints: Partial<Record<TrustRole, string>>;
  signedCount: number;
  skippedApexCount: number;
  skippedOemCount: number;
  updatedMacFiles: number;
  purgedOatCount: number;
  rebuiltOatCount: number;
  syncedPartitions: number;
  steps: PipelineStepRecord[];
  logs: string[];
  auditAfter: BootloopAuditReport;
  updatedWorkspace: WorkspaceState;
}

const TRUST_ROLES: TrustRole[] = [
  'platform',
  'shared',
  'media',
  'networkstack',
  'bluetooth',
  'nfc',
  'sdk_sandbox',
  'releasekey',
];

export function deterministicCertHex(profileName: string, algorithm: string): string {
  const seed = `${profileName}:${algorithm}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i++) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  const part = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  return `308204a8${part}`.slice(0, 24);
}

export function executeResignPipeline(
  workspace: WorkspaceState,
  options: { dryRun: boolean; forceDespiteWarnings?: boolean },
): PipelineRunResult {
  const executedAt = new Date().toISOString();
  const logs: string[] = [];
  const auditBefore = auditBootloopRisks(workspace);
  const outputMode = workspace.keystore.outputMode;
  const targetProjectPath =
    outputMode === 'mirror'
      ? workspace.keystore.mirrorOutputPath.trim() || `${workspace.mioProjectPath}_miosign`
      : workspace.mioProjectPath;

  logs.push(
    `[${executedAt}] Démarrage pipeline MioSign (${options.dryRun ? 'DRY-RUN simulation' : 'EXÉCUTION'}) · API ${workspace.apiLevel} · Mode ${outputMode === 'mirror' ? 'MIROIR' : 'SUR PLACE'}`,
  );
  logs.push(
    outputMode === 'mirror'
      ? `[SORTIE] Projet miroir complet Mio-Kitchen : ${targetProjectPath} (source intacte, symlinks préservés)`
      : `[SORTIE] Modification sur place de ${targetProjectPath} (sauvegarde config/.backup_miosign_<ts>/)`,
  );

  if (!options.dryRun && auditBefore.blockerCount > 0 && !options.forceDespiteWarnings) {
    logs.push(
      `[BLOCAGE] ${auditBefore.blockerCount} risque(s) critique(s) de bootloop détecté(s). Exécute les correctifs automatiques avant de lancer la resignature.`,
    );
    return {
      executedAt,
      dryRun: false,
      outputMode,
      targetProjectPath,
      overallStatus: 'blocked',
      newCertFingerprint: '',
      roleFingerprints: {},
      signedCount: 0,
      skippedApexCount: 0,
      skippedOemCount: 0,
      updatedMacFiles: 0,
      purgedOatCount: 0,
      rebuiltOatCount: 0,
      syncedPartitions: 0,
      steps: [
        {
          id: 'preflight',
          title: 'Contrôle anti-bootloop',
          status: 'error',
          summary: `${auditBefore.blockerCount} blocage(s) critique(s) détecté(s) — exécution stoppée pour protéger la ROM.`,
        },
        { id: 'keystore', title: 'Clés par rôle (.pk8 / .x509.pem)', status: 'idle', summary: 'En attente' },
        { id: 'resign', title: 'Signature APK / JAR', status: 'idle', summary: 'En attente' },
        { id: 'mac_permissions', title: 'mac_permissions.xml', status: 'idle', summary: 'En attente' },
        { id: 'art_cache', title: 'Cache ART / dex2oat', status: 'idle', summary: 'En attente' },
        { id: 'mio_sync', title: 'Sync Mio-Kitchen', status: 'idle', summary: 'En attente' },
        { id: 'verify', title: 'Vérification finale', status: 'idle', summary: 'En attente' },
      ],
      logs,
      auditAfter: auditBefore,
      updatedWorkspace: workspace,
    };
  }

  const singleCertHex = deterministicCertHex(
    workspace.keystore.profileName,
    workspace.keystore.keyAlgorithm,
  );
  const roleFingerprints: Partial<Record<TrustRole, string>> = {};
  for (const role of TRUST_ROLES) {
    roleFingerprints[role] = workspace.keystore.preservePerRoleKeys
      ? deterministicCertHex(`${workspace.keystore.profileName}:${role}`, workspace.keystore.keyAlgorithm)
      : singleCertHex;
  }
  const primaryCertHex = roleFingerprints.platform ?? singleCertHex;
  logs.push(
    workspace.keystore.preservePerRoleKeys
      ? `[CLÉS] Chaîne de confiance séparée (${TRUST_ROLES.length} rôles) · platform=${primaryCertHex} · shared=${roleFingerprints.shared} · releasekey=${roleFingerprints.releasekey}`
      : `[CLÉS] Clé unique "${workspace.keystore.profileName}" (${workspace.keystore.keyAlgorithm}) · empreinte ${primaryCertHex}`,
  );

  const alignLabel = workspace.keystore.pageAlign4k
    ? workspace.apiLevel >= 35 && workspace.keystore.pageAlign16k
      ? 'zipalign -p -P 16 -f 4 + '
      : 'zipalign -p -f 4 + '
    : '';

  // Clone workspace cleanly for mutation
  const nextPackages = workspace.packages.map((p) => ({ ...p, oatFiles: [...p.oatFiles] }));
  let signedCount = 0;
  let skippedApexCount = 0;
  let skippedOemCount = 0;

  for (const pkg of nextPackages) {
    if (!pkg.selected) continue;
    if (pkg.kind === 'apex' || pkg.kind === 'capex') {
      skippedApexCount++;
      logs.push(`[APEX] Ignoré (protection AVB) : ${pkg.relativePath}`);
      continue;
    }
    if (pkg.originalCertTag === 'oem_custom' && workspace.keystore.keepOemUntouched) {
      skippedOemCount++;
      logs.push(`[OEM] Préservé (signature tiers intacte) : ${pkg.relativePath}`);
      continue;
    }

    const roleKey: TrustRole =
      pkg.originalCertTag === 'oem_custom' ? 'releasekey' : pkg.originalCertTag;
    const roleHex = roleFingerprints[roleKey] ?? primaryCertHex;

    signedCount++;
    if (!options.dryRun) {
      pkg.originalCertHexPrefix = `${roleHex}...`;
      pkg.schemes = [...workspace.keystore.schemes];
    }
    logs.push(
      `[SIGN:${roleKey}] ${options.dryRun ? '(dry-run) ' : ''}${pkg.relativePath} · ${pkg.kind === 'apk' ? alignLabel : ''}${workspace.keystore.schemes.join('/')}`,
    );
  }

  // Update mac_permissions.xml 1-to-1 per seinfo role (never collapse all roles onto platform)
  const nextMacSigners = workspace.macSigners.map((m) => {
    const matchedRole = TRUST_ROLES.find((r) => r === m.seinfo);
    const nextHex = matchedRole ? roleFingerprints[matchedRole] ?? primaryCertHex : m.certHex;
    return {
      ...m,
      certHex: options.dryRun ? m.certHex : nextHex,
    };
  });
  logs.push(
    `[SELINUX] ${nextMacSigners.length} fichier(s) *_mac_permissions.xml ${options.dryRun ? 'à mettre à jour' : 'mis à jour'} (mapping 1-à-1 par rôle).`,
  );

  // Process ART cache
  let purgedOatCount = 0;
  let rebuiltOatCount = 0;
  let artStatus: PipelineStepStatus = 'done';
  let artSummary = '';

  if (workspace.art.mode === 'purge_safe') {
    for (const pkg of nextPackages) {
      if (!pkg.selected || pkg.kind === 'apex' || pkg.kind === 'capex') continue;
      if (pkg.originalCertTag === 'oem_custom' && workspace.keystore.keepOemUntouched) continue;
      if (pkg.oatFiles.length > 0) {
        purgedOatCount += pkg.oatFiles.length;
        logs.push(
          `[ART] ${options.dryRun ? '(dry-run) Purge prévue' : 'Purgé'} : ${pkg.oatFiles.length} fichier(s) oat/ de ${pkg.packageName}`,
        );
        if (!options.dryRun) {
          pkg.oatFiles = [];
        }
      }
    }
    artSummary = `${purgedOatCount} fichier(s) oat/ obsolète(s) purgé(s) (régénération propre au 1er boot).`;
  } else if (workspace.art.mode === 'rebuild_dex2oat') {
    for (const pkg of nextPackages) {
      if (!pkg.selected || pkg.kind === 'apex' || pkg.kind === 'capex') continue;
      if (pkg.originalCertTag === 'oem_custom' && workspace.keystore.keepOemUntouched) continue;
      if (pkg.oatFiles.length > 0) {
        const dir = pkg.relativePath.substring(0, pkg.relativePath.lastIndexOf('/'));
        const stem = pkg.relativePath
          .substring(pkg.relativePath.lastIndexOf('/') + 1)
          .replace(/\.(apk|jar)$/i, '');
        const oatBase = `${dir}/oat/${workspace.art.instructionSet}/${stem}`;
        const generated = [`${oatBase}.odex`, `${oatBase}.vdex`];
        if (workspace.art.generateArtProfile) generated.push(`${oatBase}.art`);
        rebuiltOatCount += generated.length;
        logs.push(
          `[ART] ${options.dryRun ? '(dry-run) Compilation dex2oat prévue' : 'Recompilé (dex2oat)'} : ${generated.join(', ')}${workspace.apiLevel >= 36 ? ' (bootclasspath.pb)' : ''}`,
        );
        if (!options.dryRun) {
          pkg.oatFiles = generated;
        }
      }
    }
    artStatus = 'warning';
    artSummary = `${rebuiltOatCount} artefact(s) planifié(s) via dex2oat API ${workspace.art.apiLevel} (${workspace.art.instructionSet}).`;
  } else {
    artStatus = 'warning';
    artSummary = 'Cache ART conservé inchangé — risque de bootloop signalé.';
    logs.push('[ART] AVERTISSEMENT : mode keep_unchanged actif.');
  }

  // Synchronize ALL Mio-Kitchen partitions using pre-purge oatFiles metadata
  const prePurgePackages = workspace.packages.map((p) => ({
    ...p,
    oatFiles: [...p.oatFiles],
  }));
  const nextPartitions = workspace.partitions.map((part) => {
    const res = synchronizeMioPartition(
      part,
      workspace.art.mode === 'purge_safe' ? prePurgePackages : nextPackages,
      nextMacSigners,
      workspace.art.mode,
      workspace.art.instructionSet,
    );
    logs.push(
      `[MIO] ${part.name} : +${res.addedFsEntries.length}/-${res.removedFsEntries.length} fs_config · +${res.addedContextEntries.length}/-${res.removedContextEntries.length} contexts · size=${formatBytes(res.newSizeBytes)}`,
    );
    if (options.dryRun) return part;
    return {
      ...part,
      fsConfigRaw: res.syncedFsConfig,
      fileContextsRaw: res.syncedFileContexts,
      estimatedSizeBytes: res.newSizeBytes,
    };
  });

  const updatedWorkspace: WorkspaceState = options.dryRun
    ? workspace
    : {
        ...workspace,
        partitions: nextPartitions,
        packages: nextPackages,
        macSigners: nextMacSigners,
      };

  const auditAfter = auditBootloopRisks(updatedWorkspace);
  const hasWarnings =
    auditAfter.warningCount > 0 || skippedApexCount > 0 || auditAfter.blockerCount > 0;

  logs.push(
    `[VERIFY] Terminé (${outputMode === 'mirror' ? `miroir → ${targetProjectPath}` : 'sur place'}) · blocages restants=${auditAfter.blockerCount} · alertes=${auditAfter.warningCount} · prêt pour repack Mio-Kitchen=${auditAfter.readyToFlash ? 'OUI' : 'NON'}`,
  );

  const steps: PipelineStepRecord[] = [
    {
      id: 'preflight',
      title: 'Contrôle anti-bootloop',
      status: auditBefore.blockerCount > 0 ? 'warning' : 'done',
      summary: `${auditBefore.blockerCount} blocage(s) · ${auditBefore.warningCount} alerte(s) avant lancement.`,
    },
    {
      id: 'keystore',
      title: 'Clés par rôle (.pk8 / .x509.pem)',
      status:
        workspace.keystore.mode === 'aosp_public_warning' ||
        !workspace.keystore.preservePerRoleKeys
          ? 'warning'
          : 'done',
      summary: workspace.keystore.preservePerRoleKeys
        ? `${TRUST_ROLES.length} rôles distincts · platform ${primaryCertHex.slice(0, 12)}…`
        : `Clé unique ${primaryCertHex.slice(0, 12)}… (${workspace.keystore.keyAlgorithm})`,
    },
    {
      id: 'resign',
      title: 'Signature APK / JAR',
      status: skippedApexCount > 0 ? 'warning' : 'done',
      summary: `${signedCount} paquet(s) ${options.dryRun ? 'prêt(s)' : 'signé(s)'}${skippedApexCount > 0 ? `, ${skippedApexCount} APEX protégé(s)` : ''}${skippedOemCount > 0 ? `, ${skippedOemCount} OEM préservé(s)` : ''}.`,
    },
    {
      id: 'mac_permissions',
      title: 'mac_permissions.xml',
      status: 'done',
      summary: `${nextMacSigners.length} fichier(s) SELinux ${options.dryRun ? 'vérifié(s)' : 'mappés 1-à-1 par rôle'}.`,
    },
    {
      id: 'art_cache',
      title: 'Cache ART / dex2oat',
      status: artStatus,
      summary: artSummary,
    },
    {
      id: 'mio_sync',
      title: outputMode === 'mirror' ? 'Miroir & sync Mio-Kitchen' : 'Sync Mio-Kitchen',
      status: 'done',
      summary: `${nextPartitions.length} partition(s) synchronisée(s) (${outputMode === 'mirror' ? `clone → ${targetProjectPath}` : 'sur place avec backup'}).`,
    },
    {
      id: 'verify',
      title: 'Vérification finale',
      status: auditAfter.blockerCount > 0 ? 'error' : hasWarnings ? 'warning' : 'done',
      summary: auditAfter.readyToFlash
        ? 'Prêt pour le repack Mio-Kitchen sans erreur.'
        : `${auditAfter.blockerCount} blocage(s) encore présent(s).`,
    },
  ];

  return {
    executedAt,
    dryRun: options.dryRun,
    outputMode,
    targetProjectPath,
    overallStatus: auditAfter.blockerCount > 0 ? 'blocked' : hasWarnings ? 'warning' : 'success',
    newCertFingerprint: primaryCertHex,
    roleFingerprints,
    signedCount,
    skippedApexCount,
    skippedOemCount,
    updatedMacFiles: nextMacSigners.length,
    purgedOatCount,
    rebuiltOatCount,
    syncedPartitions: nextPartitions.length,
    steps,
    logs,
    auditAfter,
    updatedWorkspace,
  };
}
