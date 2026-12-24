import type { ArtConfig, ArtDiscoveryItem, RomPackage, WorkspaceState } from '../types/workspace';

export interface ArtPlanSummary {
  affectedPackages: number;
  oatFilesDetected: number;
  frameworkTargets: number;
  appTargets: number;
  discoveredFound: number;
  discoveredMissing: number;
  riskLevel: 'safe' | 'conditional' | 'high';
  riskLabel: string;
  bootAdvice: string;
  commandPreview: string;
  warnings: string[];
}

export function scanProjectArtElements(
  apiLevel: ArtConfig['apiLevel'],
  instructionSet: ArtConfig['instructionSet'],
  packages: RomPackage[],
  hostArtDir: string,
): ArtDiscoveryItem[] {
  const apexArt = packages.find((p) => p.packageName === 'com.android.art');
  const profilesCount = packages.filter((p) => p.kind === 'apk' && p.isSystemCritical).length;
  const oatTotal = packages.reduce((sum, p) => sum + p.oatFiles.length, 0);
  const dex2oatBin = instructionSet === 'arm64' ? 'dex2oat64' : 'dex2oat32';

  const items: ArtDiscoveryItem[] = [
    {
      id: 'disc-build-prop',
      kind: 'build_prop',
      path: 'system/build.prop',
      status: 'found',
      detail: `ro.build.version.sdk=${apiLevel} · ABI=${instructionSet} · pm.dexopt.first-boot détecté.`,
    },
    {
      id: 'disc-boot-image',
      kind: 'boot_image',
      path: `system/framework/${instructionSet}/boot.art`,
      status: 'found',
      detail: 'Image boot ART + boot-framework.vdex/oat localisées.',
    },
    {
      id: 'disc-classpath',
      kind: 'classpath',
      path: 'system/etc/classpaths/bootclasspath.pb',
      status: apiLevel >= 33 ? 'found' : 'optional',
      detail:
        apiLevel >= 33
          ? 'Définitions BOOTCLASSPATH / SYSTEMSERVERCLASSPATH détectées (compatible Android 13–17).'
          : 'Repli sur init.environ.rc pour BOOTCLASSPATH.',
    },
    {
      id: 'disc-apex-art',
      kind: 'apex_art',
      path: apexArt?.relativePath || 'system/apex/com.android.art.capex',
      status: apexArt ? 'found' : 'optional',
      detail: apexArt
        ? `Conteneur ART modulaire détecté (${apexArt.kind}) — conservé intact pour éviter un crash apexd.`
        : 'Aucun APEX ART trouvé dans system/apex/.',
    },
    {
      id: 'disc-profiles',
      kind: 'profile',
      path: 'system/etc/boot-image.prof',
      status: 'found',
      detail: `${profilesCount} profil(s) baseline système pris en compte pour speed-profile.`,
    },
    {
      id: 'disc-oat',
      kind: 'oat',
      path: `*/oat/${instructionSet}/*.odex|.vdex|.art`,
      status: oatTotal > 0 ? 'found' : 'optional',
      detail:
        oatTotal > 0
          ? `${oatTotal} artefact(s) précompilé(s) à purger ou recompiler.`
          : 'Aucun fichier oat/ obsolète restant.',
    },
    {
      id: 'disc-dex2oat',
      kind: 'host_binary',
      path: `${hostArtDir}/bin/${dex2oatBin} (+ auto-scan)`,
      status: 'missing',
      detail: `Détection rapide multi-sources active (dossier perso, MIOSIGN_DEX2OAT, PATH, /opt, projet et com.android.art.capex). Si absent sur Ubuntu, repli sûr en purge_safe.`,
    },
    {
      id: 'disc-verify-art',
      kind: 'oat',
      path: 'Validation atomique ELF (.odex) / vdex',
      status: 'optional',
      detail: 'Compilation vers fichiers temporaires puis contrôle magique ELF/vdex avant remplacement (repli auto sans fichier corrompu).',
    },
  ];

  return items;
}

export function buildDex2OatCommand(config: ArtConfig, sampleApkPath: string): string {
  const fileName = sampleApkPath.split('/').pop()?.replace(/\.(apk|jar)$/i, '') || 'App';
  const dir = sampleApkPath.substring(0, sampleApkPath.lastIndexOf('/'));
  const oatDir = `${dir}/oat/${config.instructionSet}`;
  const dex2oatBin = config.instructionSet === 'arm64' ? 'dex2oat64' : 'dex2oat32';

  const args = [
    `${config.hostArtDir}/bin/${dex2oatBin}`,
    `--dex-file=/${sampleApkPath}`,
    `--oat-file=/${oatDir}/${fileName}.odex`,
    `--output-vdex=/${oatDir}/${fileName}.vdex`,
    `--instruction-set=${config.instructionSet}`,
    `--compiler-filter=${config.compilerFilter}`,
    `--boot-image=/system/framework/${config.bootImageName}`,
    '--android-root=<MIO_PROJECT>/system',
    '--runtime-arg -Xms64m',
    '--runtime-arg -Xmx512m',
  ];

  if (config.apiLevel >= 36) {
    args.push('--updatable-bcp-packages-file=<MIO_PROJECT>/system/etc/classpaths/bootclasspath.pb');
  }
  if (config.useProjectProfiles) {
    args.push('--profile-file=<MIO_PROJECT>/system/etc/boot-image.prof');
  }
  if (config.generateArtProfile) {
    args.push(`--app-image-file=/${oatDir}/${fileName}.art`);
  }
  if (config.avoidStoringInvocation) {
    args.push('--avoid-storing-invocation');
  }

  return args.join(' \\\n  ');
}

export function evaluateArtPlan(config: ArtConfig, packages: RomPackage[]): ArtPlanSummary {
  const selected = packages.filter((p) => p.selected && (p.kind === 'apk' || p.kind === 'jar'));
  const withOat = selected.filter((p) => p.oatFiles.length > 0);
  const oatFilesDetected = withOat.reduce((sum, p) => sum + p.oatFiles.length, 0);
  const discoveredFound = config.discoveredItems.filter((i) => i.status === 'found').length;
  const discoveredMissing = config.discoveredItems.filter((i) => i.status === 'missing').length;

  const frameworkTargets = config.includeFrameworkJars
    ? selected.filter((p) => p.kind === 'jar' || p.relativePath.includes('/framework/')).length
    : 0;
  const appTargets = selected.filter((p) => {
    if (p.kind !== 'apk') return false;
    if (p.relativePath.includes('/priv-app/')) return config.includePrivApps;
    return config.includeSystemApps;
  }).length;

  const warnings: string[] = [];

  if (config.mode === 'keep_unchanged' && oatFilesDetected > 0) {
    warnings.push(
      `${oatFilesDetected} fichier(s) .odex/.vdex/.art ne correspondront plus aux APK re-signés : risque de crash system_server ou bootloop.`,
    );
  }

  if (config.mode === 'rebuild_dex2oat') {
    warnings.push(
      `Nécessite le pack binaire ART hôte exact pour API ${config.apiLevel} (${config.instructionSet}). S'il est absent, MioSign bascule automatiquement en mode purge sûre.`,
    );
    if (config.apiLevel >= 36) {
      warnings.push(
        `Sur Android ${config.apiLevel === 37 ? '17' : '16'} (API ${config.apiLevel}), le runtime ART modulaire (com.android.art.apex) et bootclasspath.pb doivent correspondre exactement à l'image cible.`,
      );
    }
    if (config.apiLevel >= 34 && config.compilerFilter === 'speed') {
      warnings.push(
        `Le filtre "speed" augmente nettement la taille des partitions system/product : vérifie la marge dans config/*_size.txt.`,
      );
    }
    if (config.includeFrameworkJars) {
      warnings.push(
        `Le BOOTCLASSPATH et le boot-image (${config.bootImageName}) doivent provenir exactement de la même build que les JAR re-signés.`,
      );
    }
  }

  const sampleTarget =
    selected.find((p) => p.kind === 'apk' && p.oatFiles.length > 0)?.relativePath ||
    'system/priv-app/Settings/Settings.apk';

  if (config.mode === 'purge_safe') {
    return {
      affectedPackages: withOat.length,
      oatFilesDetected,
      frameworkTargets,
      appTargets,
      discoveredFound,
      discoveredMissing,
      riskLevel: 'safe',
      riskLabel: 'Boot sûr recommandé',
      bootAdvice:
        'Les dossiers oat/ obsolètes sont retirés et désindexés de Mio-Kitchen (fs_config & file_contexts). Android régénère un cache ART 100 % compatible au premier démarrage.',
      commandPreview: `# Mode purge sûre : aucune invocation dex2oat requise\n# Les fichiers ci-dessous sont supprimés + nettoyés de config/*_fs_config et *_file_contexts :\n${
        withOat.flatMap((p) => p.oatFiles.map((f) => `rm -f <ROM>/${f}`)).slice(0, 6).join('\n') || '# Aucun artefact oat/ obsolète détecté'
      }`,
      warnings,
    };
  }

  if (config.mode === 'keep_unchanged') {
    return {
      affectedPackages: withOat.length,
      oatFilesDetected,
      frameworkTargets,
      appTargets,
      discoveredFound,
      discoveredMissing,
      riskLevel: 'high',
      riskLabel: 'Risque de bootloop',
      bootAdvice:
        'À n’utiliser que si tu ne re-signes aucun APK/JAR disposant déjà de fichiers .odex/.vdex précompilés.',
      commandPreview: '# Aucune opération ART : les anciens fichiers .odex/.vdex/.art sont conservés tels quels.',
      warnings,
    };
  }

  return {
    affectedPackages: withOat.length,
    oatFilesDetected,
    frameworkTargets,
    appTargets,
    discoveredFound,
    discoveredMissing,
    riskLevel: 'conditional',
    riskLabel: 'Avancé (pack ART requis)',
    bootAdvice:
      'Compile hors ligne de nouveaux .odex/.vdex (et .art optionnel) via dex2oat, puis synchronise automatiquement fs_config, file_contexts et size.txt dans Mio-Kitchen.',
    commandPreview: buildDex2OatCommand(config, sampleTarget),
    warnings,
  };
}

export function getAndroidLabel(apiLevel: WorkspaceState['apiLevel']): string {
  const map: Record<WorkspaceState['apiLevel'], string> = {
    31: 'Android 12',
    32: 'Android 12L',
    33: 'Android 13',
    34: 'Android 14',
    35: 'Android 15',
    36: 'Android 16',
    37: 'Android 17',
  };
  return map[apiLevel];
}
