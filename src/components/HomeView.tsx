import { useRef, useState } from 'react';
import { FolderOpen, RefreshCw, ShieldCheck } from 'lucide-react';
import type { BootloopAuditReport } from '../lib/bootloopGuard';
import { formatBytes } from '../lib/mioSync';
import type { TrustGraphReport } from '../lib/trustGraph';
import type { PartitionMeta, PartitionName, RomPackage, SyncResult } from '../types/workspace';

export interface ScannedFolderSummary {
  folderName: string;
  partitions: Array<{
    name: PartitionName;
    apkCount: number;
    jarCount: number;
    apexCount: number;
    oatCount: number;
    totalBytes: number;
  }>;
  macFiles: string[];
  hasVbmeta: boolean;
}

interface HomeViewProps {
  projectName: string;
  mioProjectPath: string;
  partitions: PartitionMeta[];
  packages: RomPackage[];
  syncResults: SyncResult[];
  trustGraph: TrustGraphReport;
  audit: BootloopAuditReport;
  macSignersCount: number;
  verifiedAt: string | null;
  folderScan: ScannedFolderSummary | null;
  onChangeProjectPath: (path: string) => void;
  onPickFolder: (scan: ScannedFolderSummary) => void;
  onSyncAll: () => void;
  onVerify: () => void;
}

const KNOWN_PARTS: PartitionName[] = [
  'system',
  'system_ext',
  'product',
  'vendor',
  'odm',
  'system_dlkm',
  'vendor_dlkm',
];

function verdictLabel(verdict: string): string {
  if (verdict === 'clone_per_role') return 'Re-signer (clé du rôle)';
  if (verdict === 'preserve_origin') return 'Conservé intact (OEM/GMS)';
  if (verdict === 'protect_apex') return 'Protégé (APEX/CAPEX)';
  return 'Conflit détecté';
}

function scanBrowserFileList(files: FileList): ScannedFolderSummary {
  const partMap = new Map<
    PartitionName,
    { name: PartitionName; apkCount: number; jarCount: number; apexCount: number; oatCount: number; totalBytes: number }
  >();
  const macFiles: string[] = [];
  let folderName = 'projet_mio';
  let hasVbmeta = false;

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const segments = rel.split('/').filter(Boolean);
    if (segments.length > 1) {
      folderName = segments[0];
    }
    const lower = rel.toLowerCase();
    if (lower.endsWith('mac_permissions.xml')) {
      macFiles.push(segments.slice(1).join('/') || rel);
    }
    if (lower.includes('vbmeta') && lower.endsWith('.img')) {
      hasVbmeta = true;
    }

    const part = segments.length > 1 ? (segments[1] as PartitionName) : undefined;
    if (!part || !KNOWN_PARTS.includes(part)) continue;

    const entry = partMap.get(part) ?? {
      name: part,
      apkCount: 0,
      jarCount: 0,
      apexCount: 0,
      oatCount: 0,
      totalBytes: 0,
    };
    entry.totalBytes += file.size;
    if (lower.endsWith('.apk')) entry.apkCount += 1;
    else if (lower.endsWith('.jar')) entry.jarCount += 1;
    else if (lower.endsWith('.apex') || lower.endsWith('.capex')) entry.apexCount += 1;
    else if (
      lower.includes('/oat/') &&
      (lower.endsWith('.odex') || lower.endsWith('.vdex') || lower.endsWith('.art'))
    ) {
      entry.oatCount += 1;
    }
    partMap.set(part, entry);
  }

  return {
    folderName,
    partitions: KNOWN_PARTS.map((p) => partMap.get(p)).filter(
      (item): item is NonNullable<typeof item> => Boolean(item),
    ),
    macFiles: Array.from(new Set(macFiles)).sort(),
    hasVbmeta,
  };
}

export function HomeView({
  projectName,
  mioProjectPath,
  partitions,
  packages,
  syncResults,
  trustGraph,
  audit,
  macSignersCount,
  verifiedAt,
  folderScan,
  onChangeProjectPath,
  onPickFolder,
  onSyncAll,
  onVerify,
}: HomeViewProps) {
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  const handleFolderSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    const summary = scanBrowserFileList(files);
    onPickFolder(summary);
    event.target.value = '';
  };

  const handleSyncClick = () => {
    setIsSyncing(true);
    onSyncAll();
    window.setTimeout(() => setIsSyncing(false), 180);
  };

  const displayPartitions = folderScan
    ? folderScan.partitions.map((fp) => ({
        name: fp.name,
        fsType: partitions.find((p) => p.name === fp.name)?.fsType ?? 'erofs',
        sizeBytes: fp.totalBytes,
        apkCount: fp.apkCount,
        jarCount: fp.jarCount,
        apexCount: fp.apexCount,
        oatCount: fp.oatCount,
        deltaLabel: 'Détecté (local)',
      }))
    : partitions.map((part) => {
        const partPkgs = packages.filter((p) => p.partition === part.name);
        const sync = syncResults.find((s) => s.partition === part.name);
        const added = sync ? sync.addedFsEntries.length + sync.addedContextEntries.length : 0;
        const removed = sync ? sync.removedFsEntries.length + sync.removedContextEntries.length : 0;
        return {
          name: part.name,
          fsType: part.fsType,
          sizeBytes: part.estimatedSizeBytes,
          apkCount: partPkgs.filter((p) => p.kind === 'apk').length,
          jarCount: partPkgs.filter((p) => p.kind === 'jar').length,
          apexCount: partPkgs.filter((p) => p.kind === 'apex' || p.kind === 'capex').length,
          oatCount: partPkgs.reduce((acc, p) => acc + p.oatFiles.length, 0),
          deltaLabel: added || removed ? `+${added} / -${removed}` : 'Synchronisé',
        };
      });

  const macCount = folderScan ? folderScan.macFiles.length : macSignersCount;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Accueil</h1>
        <p className="mt-1 text-sm text-slate-600">
          Sélectionne un projet Mio-Kitchen unpacké pour synchroniser ses partitions et vérifier sa chaîne de confiance.
        </p>
      </div>

      {/* Single project selector card */}
      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <label htmlFor="mio-project-input" className="block text-sm font-semibold text-slate-900">
          Projet Mio-Kitchen
        </label>
        <div className="mt-3 flex flex-col sm:flex-row gap-2.5">
          <input
            id="mio-project-input"
            type="text"
            value={mioProjectPath}
            onChange={(e) => onChangeProjectPath(e.target.value)}
            placeholder="/home/user/mio-kitchen/mon_projet"
            className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
          />
          <input
            ref={folderInputRef}
            type="file"
            className="hidden"
            onChange={handleFolderSelected}
            {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
          />
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <FolderOpen className="h-4 w-4 text-slate-500" aria-hidden="true" />
              Parcourir…
            </button>
            <button
              type="button"
              onClick={handleSyncClick}
              disabled={isSyncing}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-4 w-4 text-slate-500 ${isSyncing ? 'animate-spin' : ''}`} aria-hidden="true" />
              Synchroniser
            </button>
            <button
              type="button"
              onClick={onVerify}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 whitespace-nowrap shrink-0"
            >
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              VERIFY
            </button>
          </div>
        </div>
        <p className="mt-2.5 text-xs text-slate-500">
          Actif : <span className="font-mono text-slate-700">{folderScan ? folderScan.folderName : projectName}</span>
          {' · '}
          {folderScan ? `${folderScan.partitions.length} partition(s) détectée(s)` : `${partitions.length} partitions (démo préchargée)`}
          {' · '}
          vbmeta : non modifié
        </p>
      </section>

      {/* Unpacked partitions table */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-slate-900">Partitions unpackées détectées</h2>
          <span className="text-xs text-slate-500 font-mono tabular-nums">
            {displayPartitions.length} partition(s)
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium text-slate-500 border-b border-slate-200">
              <tr>
                <th className="px-5 py-2.5">Partition</th>
                <th className="px-4 py-2.5">FS</th>
                <th className="px-4 py-2.5 text-right">Taille</th>
                <th className="px-4 py-2.5 text-right">APK</th>
                <th className="px-4 py-2.5 text-right">JAR</th>
                <th className="px-4 py-2.5 text-right">APEX</th>
                <th className="px-4 py-2.5 text-right">oat/</th>
                <th className="px-5 py-2.5 text-right">État</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {displayPartitions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-5 py-8 text-center text-sm text-slate-500">
                    Aucune partition Android standard détectée dans ce dossier.
                  </td>
                </tr>
              ) : (
                displayPartitions.map((row) => (
                  <tr key={row.name} className="hover:bg-slate-50/70">
                    <td className="px-5 py-3 font-mono font-medium text-slate-900">{row.name}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">{row.fsType}</td>
                    <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums">
                      {formatBytes(row.sizeBytes)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums">{row.apkCount}</td>
                    <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums">{row.jarCount}</td>
                    <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums">{row.apexCount}</td>
                    <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums">{row.oatCount}</td>
                    <td className="px-5 py-3 text-right text-xs text-slate-600 whitespace-nowrap">{row.deltaLabel}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* VERIFY output */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">
            Vérification des clés &amp; chaîne de confiance
          </h2>
          <span className="text-xs text-slate-500 font-mono">
            {verifiedAt
              ? `Vérifié à ${verifiedAt} · ${trustGraph.clusters.length} groupe(s) · ${audit.blockerCount} bloquant(s)`
              : 'Clique sur VERIFY pour analyser'}
          </span>
        </div>

        {!verifiedAt ? (
          <div className="px-5 py-8 text-sm text-slate-500">
            Le contrôle VERIFY regroupe les certificats par rôle (platform, shared, media, networkstack, bluetooth, nfc, sdk_sandbox, releasekey), liste les liaisons <span className="font-mono text-slate-700">sharedUserId</span> et signale les conflits sans modifier <span className="font-mono text-slate-700">vbmeta</span>.
          </div>
        ) : (
          <div className="divide-y divide-slate-200">
            <div className="px-5 py-3 text-xs text-slate-600 bg-slate-50/60">
              {trustGraph.cloneClusterCount} rôle(s) à re-signer · {trustGraph.preservedClusterCount} groupe(s) conservé(s) intact ·{' '}
              {trustGraph.sharedUidGroups.length} groupe(s) sharedUserId · {macCount} mac_permissions détecté(s)
              {audit.blockerCount > 0 ? (
                <span className="text-red-700 font-medium"> · {audit.blockerCount} conflit(s) critique(s)</span>
              ) : (
                <span className="text-emerald-700 font-medium"> · Aucun conflit critique</span>
              )}
              {folderScan?.hasVbmeta && (
                <span> · vbmeta.img détecté (laissé intact)</span>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-white text-left text-xs font-medium text-slate-500 border-b border-slate-100">
                  <tr>
                    <th className="px-5 py-2.5">Groupe / Rôle</th>
                    <th className="px-4 py-2.5">Empreinte cert</th>
                    <th className="px-4 py-2.5">Décision</th>
                    <th className="px-4 py-2.5 text-right">Paquets</th>
                    <th className="px-5 py-2.5">sharedUserId / Logique</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {trustGraph.clusters.map((cluster) => (
                    <tr key={cluster.id} className="hover:bg-slate-50/70">
                      <td className="px-5 py-3 font-mono font-medium text-slate-900 whitespace-nowrap">
                        {cluster.certTag}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-600">
                        {cluster.certHexSample.slice(0, 14)}…
                      </td>
                      <td
                        className={`px-4 py-3 text-xs font-medium whitespace-nowrap ${
                          cluster.verdict === 'conflict'
                            ? 'text-red-700'
                            : cluster.verdict === 'clone_per_role'
                            ? 'text-blue-700'
                            : 'text-slate-600'
                        }`}
                      >
                        {verdictLabel(cluster.verdict)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums">
                        {cluster.packageCount}
                      </td>
                      <td className="px-5 py-3 text-xs text-slate-600">
                        {cluster.sharedUserIds.length > 0
                          ? cluster.sharedUserIds.join(', ')
                          : cluster.reason}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {trustGraph.sharedUidGroups.length > 0 && (
              <div className="px-5 py-3.5 text-xs text-slate-600 space-y-1.5">
                <p className="font-semibold text-slate-900">Groupes sharedUserId liés</p>
                {trustGraph.sharedUidGroups.map((grp) => (
                  <p key={grp.sharedUserId} className="font-mono">
                    <span className={grp.isSplit ? 'text-red-700 font-semibold' : 'text-slate-800'}>
                      {grp.sharedUserId}
                    </span>
                    {' · '}
                    {grp.selectedCount}/{grp.packageCount} sélectionné(s)
                    {' · '}
                    rôles : {grp.certTags.join(', ')}
                    {grp.isSplit ? ' · CONFLIT : garder la même clé' : ''}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
