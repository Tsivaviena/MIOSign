import type {
  ArtMode,
  FileContextEntry,
  FsConfigEntry,
  MacSignerEntry,
  PartitionMeta,
  PartitionName,
  RomPackage,
  SyncIssue,
  SyncResult,
} from '../types/workspace';

export function escapeFileContextPath(rawPath: string): string {
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return normalized.replace(/[.+*?^$()[\]{}|\\]/g, '\\$&');
}

export function parseFsConfig(raw: string): FsConfigEntry[] {
  const entries: FsConfigEntry[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    entries.push({
      path: parts[0],
      uid: parts[1],
      gid: parts[2],
      mode: parts[3],
      extra: parts.slice(4).join(' '),
    });
  }
  return entries;
}

export function serializeFsConfig(entries: FsConfigEntry[]): string {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  return sorted
    .map((e) => (e.extra ? `${e.path} ${e.uid} ${e.gid} ${e.mode} ${e.extra}` : `${e.path} ${e.uid} ${e.gid} ${e.mode}`))
    .join('\n');
}

export function parseFileContexts(raw: string): FileContextEntry[] {
  const entries: FileContextEntry[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    entries.push({
      pattern: parts[0],
      context: parts.slice(1).join(' '),
    });
  }
  return entries;
}

export function serializeFileContexts(entries: FileContextEntry[]): string {
  const sorted = [...entries].sort((a, b) => a.pattern.localeCompare(b.pattern));
  return sorted.map((e) => `${e.pattern} ${e.context}`).join('\n');
}

export function inferContextForArtifact(partition: PartitionName, relativePath: string): string {
  if (relativePath.endsWith('.apex') || relativePath.endsWith('.capex')) {
    return 'u:object_r:system_file:s0';
  }
  if (relativePath.includes('/etc/selinux/') && relativePath.includes('mac_permissions')) {
    return partition === 'vendor' || partition === 'odm'
      ? 'u:object_r:vendor_configs_file:s0'
      : 'u:object_r:mac_perms_file:s0';
  }
  if (partition === 'vendor' || partition === 'odm' || partition === 'vendor_dlkm') {
    if (relativePath.includes('/overlay/')) return 'u:object_r:vendor_overlay_file:s0';
    if (relativePath.includes('/etc/')) return 'u:object_r:vendor_configs_file:s0';
    return 'u:object_r:vendor_file:s0';
  }
  if (relativePath.includes('/lib64/') || relativePath.includes('/lib/')) {
    return 'u:object_r:system_lib_file:s0';
  }
  return 'u:object_r:system_file:s0';
}

export function collectParentDirs(relativePath: string): string[] {
  const parts = relativePath.split('/').filter(Boolean);
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    dirs.push(parts.slice(0, i).join('/'));
  }
  return dirs;
}

export function calculateSafePartitionSize(
  baseSizeBytes: number,
  fsType: PartitionMeta['fsType'],
  deltaBytes: number,
): number {
  const rawTotal = Math.max(32 * 1024 * 1024, baseSizeBytes + deltaBytes);
  const headroomRatio = fsType === 'ext4' ? 1.12 : fsType === 'f2fs' ? 1.15 : 1.04;
  const alignedBlock = 4096 * 1024; // 4 MiB alignment for lpmake / super.img
  return Math.ceil((rawTotal * headroomRatio) / alignedBlock) * alignedBlock;
}

export function synchronizeMioPartition(
  partition: PartitionMeta,
  packages: RomPackage[],
  macSigners: MacSignerEntry[],
  artMode: ArtMode,
  instructionSet: 'arm64' | 'arm',
): SyncResult {
  const partPackages = packages.filter((p) => p.partition === partition.name);
  const fsEntries = parseFsConfig(partition.fsConfigRaw);
  const ctxEntries = parseFileContexts(partition.fileContextsRaw);

  const fsMap = new Map<string, FsConfigEntry>();
  for (const e of fsEntries) fsMap.set(e.path, e);

  const ctxMap = new Map<string, FileContextEntry>();
  for (const e of ctxEntries) ctxMap.set(e.pattern, e);

  const addedFsEntries: string[] = [];
  const removedFsEntries: string[] = [];
  const addedContextEntries: string[] = [];
  const removedContextEntries: string[] = [];
  const issues: SyncIssue[] = [];

  const desiredArtifacts = new Set<string>();
  const removedOatPaths = new Set<string>();
  let deltaBytes = 0;

  // Always preserve root & top partition folder entries
  fsMap.set('/', { path: '/', uid: '0', gid: '0', mode: '0755', extra: '' });
  if (!ctxMap.has('/')) {
    ctxMap.set('/', { pattern: '/', context: 'u:object_r:rootfs:s0' });
  }

  for (const pkg of partPackages) {
    const cleanRel = pkg.relativePath.replace(/^\/+/, '');
    desiredArtifacts.add(cleanRel);

    // Ensure package file exists in fs_config
    if (!fsMap.has(cleanRel)) {
      fsMap.set(cleanRel, { path: cleanRel, uid: '0', gid: '0', mode: '0644', extra: '' });
      addedFsEntries.push(cleanRel);
      issues.push({
        id: `fs-missing-${pkg.id}`,
        severity: 'warning',
        partition: partition.name,
        category: 'fs_config',
        path: cleanRel,
        message: 'Entrée absente de fs_config : ajoutée avec 0 0 0644 pour éviter un crash au repack.',
      });
    }

    // Ensure parent directories exist in fs_config
    for (const dir of collectParentDirs(cleanRel)) {
      if (!fsMap.has(dir)) {
        fsMap.set(dir, { path: dir, uid: '0', gid: '0', mode: '0755', extra: '' });
        addedFsEntries.push(dir);
      }
    }

    // Ensure file_contexts entry exists
    const escapedPattern = escapeFileContextPath(cleanRel);
    if (!ctxMap.has(escapedPattern)) {
      ctxMap.set(escapedPattern, {
        pattern: escapedPattern,
        context: inferContextForArtifact(partition.name, cleanRel),
      });
      addedContextEntries.push(escapedPattern);
      issues.push({
        id: `ctx-missing-${pkg.id}`,
        severity: 'warning',
        partition: partition.name,
        category: 'file_contexts',
        path: cleanRel,
        message: 'Contexte SELinux manquant : ajouté avec chemin échappé regex.',
      });
    }

    // Check mac_permissions.xml mapping for selected non-APEX system apps
    if (pkg.selected && pkg.kind === 'apk' && pkg.originalCertTag !== 'releasekey') {
      const hasMacMatch = macSigners.some(
        (m) =>
          m.seinfo === pkg.originalCertTag ||
          (m.packageName && m.packageName === pkg.packageName),
      );
      if (!hasMacMatch) {
        issues.push({
          id: `mac-miss-${pkg.id}`,
          severity: 'error',
          partition: partition.name,
          category: 'mac_permissions',
          path: cleanRel,
          message: `Aucune entrée mac_permissions.xml pour ${pkg.packageName} (${pkg.originalCertTag}) : risque d'AVC denial au boot.`,
        });
      }
    }

    // Check v2/v3 signing gap for selected modern Android APKs
    if (pkg.selected && pkg.kind === 'apk' && !pkg.schemes.includes('v2') && !pkg.schemes.includes('v3')) {
      issues.push({
        id: `scheme-old-${pkg.id}`,
        severity: 'warning',
        partition: partition.name,
        category: 'fs_config',
        path: cleanRel,
        message: 'APK signé uniquement en v1 (META-INF) : à re-signer en v2/v3 pour Android 10–15.',
      });
    }

    // Check OAT / ART files lifecycle
    if (pkg.selected && pkg.oatFiles.length > 0) {
      if (artMode === 'keep_unchanged') {
        issues.push({
          id: `oat-stale-${pkg.id}`,
          severity: 'error',
          partition: partition.name,
          category: 'oat',
          path: pkg.oatFiles[0],
          message: `Cache ART conservé alors que ${pkg.packageName} est re-signé : risque élevé de bootloop (checksum mismatch).`,
        });
      } else if (artMode === 'purge_safe') {
        for (const oat of pkg.oatFiles) {
          const oatClean = oat.replace(/^\/+/, '');
          removedOatPaths.add(oatClean);
          deltaBytes -= 2 * 1024 * 1024;
          if (fsMap.has(oatClean)) {
            fsMap.delete(oatClean);
            removedFsEntries.push(oatClean);
          }
          const oatEsc = escapeFileContextPath(oatClean);
          if (ctxMap.has(oatEsc)) {
            ctxMap.delete(oatEsc);
            removedContextEntries.push(oatEsc);
          }
        }
        issues.push({
          id: `oat-purge-${pkg.id}`,
          severity: 'info',
          partition: partition.name,
          category: 'oat',
          path: cleanRel,
          message: `${pkg.oatFiles.length} fichier(s) ART obsolète(s) purgé(s) et retiré(s) de fs_config/file_contexts.`,
        });
      } else if (artMode === 'rebuild_dex2oat') {
        const baseDir = cleanRel.substring(0, cleanRel.lastIndexOf('/'));
        const stem = cleanRel.substring(cleanRel.lastIndexOf('/') + 1).replace(/\.(apk|jar)$/i, '');
        const oatDir = `${baseDir}/oat/${instructionSet}`;
        const rebuiltFiles = [`${oatDir}/${stem}.odex`, `${oatDir}/${stem}.vdex`];

        // Remove stale old oat entries not matching target arch/stem
        for (const oat of pkg.oatFiles) {
          const oatClean = oat.replace(/^\/+/, '');
          if (!rebuiltFiles.includes(oatClean) && fsMap.has(oatClean)) {
            fsMap.delete(oatClean);
            removedFsEntries.push(oatClean);
          }
          const oatEsc = escapeFileContextPath(oatClean);
          if (!rebuiltFiles.includes(oatClean) && ctxMap.has(oatEsc)) {
            ctxMap.delete(oatEsc);
            removedContextEntries.push(oatEsc);
          }
        }

        // Register oat dirs and rebuilt files
        for (const dir of collectParentDirs(rebuiltFiles[0])) {
          if (!fsMap.has(dir)) {
            fsMap.set(dir, { path: dir, uid: '0', gid: '0', mode: '0755', extra: '' });
            addedFsEntries.push(dir);
          }
        }
        for (const rf of rebuiltFiles) {
          if (!fsMap.has(rf)) {
            fsMap.set(rf, { path: rf, uid: '0', gid: '0', mode: '0644', extra: '' });
            addedFsEntries.push(rf);
          }
          const rfEsc = escapeFileContextPath(rf);
          if (!ctxMap.has(rfEsc)) {
            ctxMap.set(rfEsc, { pattern: rfEsc, context: 'u:object_r:system_file:s0' });
            addedContextEntries.push(rfEsc);
          }
          deltaBytes += 1.5 * 1024 * 1024;
        }
      }
    }
  }

  // Detect orphan /oat/ entries left in fs_config that belong to purged packages
  for (const key of Array.from(fsMap.keys())) {
    if (removedOatPaths.has(key)) {
      fsMap.delete(key);
      if (!removedFsEntries.includes(key)) removedFsEntries.push(key);
    }
  }

  const newSizeBytes = calculateSafePartitionSize(partition.originalSizeBytes, partition.fsType, deltaBytes);
  if (newSizeBytes > partition.originalSizeBytes && partition.fsType === 'ext4') {
    issues.push({
      id: `size-grow-${partition.name}`,
      severity: 'info',
      partition: partition.name,
      category: 'size',
      path: `config/${partition.name}_size.txt`,
      message: `Taille recalculée avec marge de sécurité (+4 MiB aligné) pour éviter ENOSPC au repack ${partition.fsType}.`,
    });
  }

  return {
    partition: partition.name,
    syncedFsConfig: serializeFsConfig(Array.from(fsMap.values())),
    syncedFileContexts: serializeFileContexts(Array.from(ctxMap.values())),
    newSizeBytes,
    addedFsEntries,
    removedFsEntries,
    addedContextEntries,
    removedContextEntries,
    issues,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
}
