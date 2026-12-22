import { useMemo, useState } from 'react';
import { AlertTriangle, RefreshCw, Search } from 'lucide-react';
import { formatBytes } from '../lib/mioSync';
import type { TrustGraphReport } from '../lib/trustGraph';
import type {
  KeySourceMode,
  KeystoreConfig,
  OutputProjectMode,
  PartitionName,
  RomPackage,
  SignatureScheme,
} from '../types/workspace';

interface SigningViewProps {
  keystore: KeystoreConfig;
  packages: RomPackage[];
  trustGraph: TrustGraphReport;
  onChangeKeystore: (patch: Partial<KeystoreConfig>) => void;
  onTogglePackage: (id: string) => void;
  onToggleAllVisible: (ids: string[], selected: boolean) => void;
  onLaunchPipeline: () => void;
}

const ALL_SCHEMES: SignatureScheme[] = ['v1', 'v2', 'v3', 'v3.1', 'v4'];

const VERDICT_META = {
  clone_per_role: { label: 'Cloner 1-à-1', cls: 'text-blue-700 font-medium' },
  preserve_origin: { label: 'Préserver OEM', cls: 'text-emerald-700 font-medium' },
  protect_apex: { label: 'Protégé AVB', cls: 'text-emerald-700 font-medium' },
  conflict: { label: 'Conflit', cls: 'text-red-700 font-semibold' },
} as const;

export function SigningView({
  keystore,
  packages,
  trustGraph,
  onChangeKeystore,
  onTogglePackage,
  onToggleAllVisible,
  onLaunchPipeline,
}: SigningViewProps) {
  const [search, setSearch] = useState('');
  const [partitionFilter, setPartitionFilter] = useState<'all' | PartitionName>('all');

  const filteredPackages = useMemo(() => {
    const q = search.trim().toLowerCase();
    return packages.filter((p) => {
      if (partitionFilter !== 'all' && p.partition !== partitionFilter) return false;
      if (!q) return true;
      return (
        p.packageName.toLowerCase().includes(q) ||
        p.relativePath.toLowerCase().includes(q) ||
        p.originalCertTag.toLowerCase().includes(q)
      );
    });
  }, [packages, partitionFilter, search]);

  const toggleScheme = (scheme: SignatureScheme) => {
    const exists = keystore.schemes.includes(scheme);
    const next = exists
      ? keystore.schemes.filter((s) => s !== scheme)
      : [...keystore.schemes, scheme].sort();
    if (next.length > 0) {
      onChangeKeystore({ schemes: next });
    }
  };

  const regenerateProfileName = () => {
    const rand = Math.random().toString(36).slice(2, 7);
    onChangeKeystore({ profileName: `miosign-keys-${rand}` });
  };

  const allFilteredSelected =
    filteredPackages.length > 0 && filteredPackages.every((p) => p.selected);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Clés de signature &amp; graphe de confiance
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Configure ton trousseau <span className="font-mono text-slate-800">.pk8 / .x509.pem</span>, les schémas{' '}
            <span className="font-mono text-slate-800">v1–v4</span> et la topologie clonée pour chaque îlot de confiance.
          </p>
        </div>
        <button
          type="button"
          onClick={onLaunchPipeline}
          className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0"
        >
          Exécuter sur la sélection
        </button>
      </div>

      {keystore.mode === 'aosp_public_warning' && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 flex items-start gap-3">
          <AlertTriangle className="h-4 w-4 text-red-700 mt-0.5 shrink-0" aria-hidden="true" />
          <p className="text-xs text-red-900 leading-relaxed">
            Les clés <span className="font-mono font-medium">AOSP_security</span> publiques sont connues de tous. Ne les utilise
            que pour des tests locaux en laboratoire ; génère un trousseau unique pour toute ROM distribuée.
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4 h-fit">
          <h2 className="text-base font-semibold text-slate-900">Paramètres du trousseau</h2>

          <div>
            <label htmlFor="output-mode" className="block text-xs font-medium text-slate-600 mb-1">
              Mode de sortie du projet
            </label>
            <select
              id="output-mode"
              value={keystore.outputMode}
              onChange={(e) => {
                const outputMode = e.target.value as OutputProjectMode;
                onChangeKeystore({ outputMode, workOnCopy: outputMode === 'mirror' });
              }}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            >
              <option value="mirror">Projet miroir (recommandé)</option>
              <option value="in_place">Sur place (backup config/)</option>
            </select>
            <p className="mt-1 text-[11px] text-slate-500">
              {keystore.outputMode === 'mirror'
                ? 'Crée un clone complet compilable dans Mio-Kitchen sans modifier la source (100 % symlinks préservés).'
                : 'Modifie directement le dossier source après sauvegarde horodatée de config/.'}
            </p>
          </div>

          {keystore.outputMode === 'mirror' && (
            <div>
              <label htmlFor="mirror-path" className="block text-xs font-medium text-slate-600 mb-1">
                Chemin du projet miroir
              </label>
              <input
                id="mirror-path"
                type="text"
                value={keystore.mirrorOutputPath}
                onChange={(e) => onChangeKeystore({ mirrorOutputPath: e.target.value })}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900"
              />
            </div>
          )}

          <div>
            <label htmlFor="key-mode" className="block text-xs font-medium text-slate-600 mb-1">
              Source des clés
            </label>
            <select
              id="key-mode"
              value={keystore.mode}
              onChange={(e) => onChangeKeystore({ mode: e.target.value as KeySourceMode })}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            >
              <option value="custom_generated">Trousseau unique généré</option>
              <option value="user_imported">Importer (.pk8 / .pem)</option>
              <option value="aosp_public_warning">Clés AOSP publiques (test)</option>
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="key-profile" className="text-xs font-medium text-slate-600">
                Nom du profil
              </label>
              <button
                type="button"
                onClick={regenerateProfileName}
                className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline"
              >
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                Nouvel ID
              </button>
            </div>
            <input
              id="key-profile"
              type="text"
              value={keystore.profileName}
              onChange={(e) => onChangeKeystore({ profileName: e.target.value })}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="key-algo" className="block text-xs font-medium text-slate-600 mb-1">
                Algorithme
              </label>
              <select
                id="key-algo"
                value={keystore.keyAlgorithm}
                onChange={(e) =>
                  onChangeKeystore({ keyAlgorithm: e.target.value as KeystoreConfig['keyAlgorithm'] })
                }
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value="RSA-4096">RSA-4096</option>
                <option value="RSA-2048">RSA-2048</option>
                <option value="EC-P256">EC-P256</option>
              </select>
            </div>
            <div>
              <label htmlFor="jvm-heap" className="block text-xs font-medium text-slate-600 mb-1">
                Heap JVM (Mo)
              </label>
              <input
                id="jvm-heap"
                type="number"
                min={256}
                max={4096}
                step={128}
                value={keystore.jvmHeapMb}
                onChange={(e) => onChangeKeystore({ jvmHeapMb: Number(e.target.value) || 512 })}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono tabular-nums text-slate-900"
              />
            </div>
          </div>

          <div>
            <p className="text-xs font-medium text-slate-600 mb-2">Schémas APK Signature</p>
            <div className="grid grid-cols-5 gap-1.5">
              {ALL_SCHEMES.map((scheme) => {
                const active = keystore.schemes.includes(scheme);
                return (
                  <button
                    key={scheme}
                    type="button"
                    onClick={() => toggleScheme(scheme)}
                    className={`rounded-md border px-1.5 py-1.5 text-xs font-mono font-medium transition-colors ${
                      active
                        ? 'border-blue-700 bg-blue-700 text-white'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {scheme}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3 pt-2 border-t border-slate-100 text-sm text-slate-700">
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={keystore.pageAlign4k}
                onChange={(e) => onChangeKeystore({ pageAlign4k: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>
                Exécuter <span className="font-mono text-xs">zipalign -p -f 4</span> avant signature
              </span>
            </label>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={keystore.pageAlign16k}
                onChange={(e) => onChangeKeystore({ pageAlign16k: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>
                Alignement pages 16 Ko (<span className="font-mono text-xs">-P 16</span>, Android 15–17)
              </span>
            </label>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={keystore.preservePerRoleKeys}
                onChange={(e) => onChangeKeystore({ preservePerRoleKeys: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>Conserver une clé distincte par rôle (zéro repli silencieux)</span>
            </label>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={keystore.keepOemUntouched}
                onChange={(e) => onChangeKeystore({ keepOemUntouched: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>Préserver les apps OEM / GMS intactes</span>
            </label>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={keystore.backupConfigBeforeSync}
                onChange={(e) => onChangeKeystore({ backupConfigBeforeSync: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>
                Sauvegarder <span className="font-mono text-xs">config/</span> avant synchronisation
              </span>
            </label>
          </div>
        </section>

        <div className="xl:col-span-2 space-y-6">
          <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Graphe de chaîne de confiance</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {trustGraph.cloneClusterCount} îlot(s) cloné(s) · {trustGraph.preservedClusterCount} préservé(s) ·{' '}
                  {trustGraph.sharedUidGroups.length} groupe(s) sharedUserId
                </p>
              </div>
              <span
                className={`text-xs font-mono font-semibold tabular-nums whitespace-nowrap ${
                  trustGraph.conflictCount > 0
                    ? 'text-red-700'
                    : trustGraph.readinessScore >= 90
                    ? 'text-emerald-700'
                    : 'text-amber-700'
                }`}
              >
                Intégrité {trustGraph.readinessScore}/100
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full table-fixed text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-5 py-2 font-medium w-[22%]">Îlot / Rôle</th>
                    <th className="px-3 py-2 font-medium w-[44%]">Décision &amp; contraintes</th>
                    <th className="px-3 py-2 font-medium text-right w-[12%]">Paquets</th>
                    <th className="px-5 py-2 font-medium text-right w-[22%]">Verdict</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {trustGraph.clusters.map((cluster) => {
                    const meta = VERDICT_META[cluster.verdict];
                    return (
                      <tr key={cluster.id} className="hover:bg-slate-50/70">
                        <td className="px-5 py-2 font-mono text-[11px] font-medium text-slate-900 truncate" title={cluster.id}>
                          {cluster.id}
                        </td>
                        <td className="px-3 py-2 text-slate-600 truncate" title={cluster.reason}>
                          {cluster.reason}
                        </td>
                        <td className="px-3 py-2 font-mono text-right tabular-nums text-slate-700">
                          {cluster.packageCount}
                        </td>
                        <td className="px-5 py-2 text-right whitespace-nowrap">
                          <span className={meta.cls}>{meta.label}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {trustGraph.avbReminderRequired && (
              <div className="border-t border-slate-100 bg-slate-50 px-5 py-2.5 text-[11px] text-slate-600">
                AVB / <span className="font-mono">vbmeta</span> : les conteneurs APEX/CAPEX sont protégés. Sur un appareil avec{' '}
                <span className="font-mono">dm-verity</span> actif, pense à adapter ou désactiver la vérification{' '}
                <span className="font-mono">vbmeta</span> lors du flash.
              </div>
            )}
          </section>

          <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1 max-w-sm">
              <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <input
                type="search"
                aria-label="Rechercher un paquet"
                placeholder="Filtrer APK, JAR, certificat…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-1.5 text-sm text-slate-900"
              />
            </div>

            <div className="flex items-center gap-2">
              <select
                aria-label="Filtrer par partition"
                value={partitionFilter}
                onChange={(e) => setPartitionFilter(e.target.value as 'all' | PartitionName)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800"
              >
                <option value="all">Toutes partitions</option>
                <option value="system">system</option>
                <option value="system_ext">system_ext</option>
                <option value="product">product</option>
                <option value="vendor">vendor</option>
                <option value="odm">odm</option>
              </select>
              <button
                type="button"
                onClick={() =>
                  onToggleAllVisible(
                    filteredPackages.map((p) => p.id),
                    !allFilteredSelected,
                  )
                }
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                {allFilteredSelected ? 'Tout décocher' : 'Tout cocher'}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full table-fixed text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-3 py-2.5 w-10">
                    <span className="sr-only">Inclure</span>
                  </th>
                  <th className="px-2 py-2.5 font-medium w-[42%]">Paquet</th>
                  <th className="px-2 py-2.5 font-medium w-[24%]">Clé / Schémas</th>
                  <th className="px-2 py-2.5 font-medium w-[20%]">sharedUserId</th>
                  <th className="px-3 py-2.5 font-medium text-right w-[14%]">Taille</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredPackages.map((pkg) => (
                  <tr key={pkg.id} className="hover:bg-slate-50/70">
                    <td className="px-3 py-2.5 align-top">
                      <input
                        type="checkbox"
                        aria-label={`Inclure ${pkg.packageName}`}
                        checked={pkg.selected}
                        onChange={() => onTogglePackage(pkg.id)}
                        className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700"
                      />
                    </td>
                    <td className="px-2 py-2.5 min-w-0">
                      <p className="font-medium text-slate-900 truncate" title={pkg.packageName}>
                        {pkg.packageName}
                      </p>
                      <p className="font-mono text-[11px] text-slate-500 truncate" title={pkg.relativePath}>
                        {pkg.kind} · {pkg.relativePath}
                      </p>
                    </td>
                    <td className="px-2 py-2.5 font-mono text-[11px] text-slate-700 truncate">
                      <span>{pkg.originalCertTag}</span>
                      <span className="text-slate-400"> · </span>
                      <span>{pkg.schemes.join('/')}</span>
                    </td>
                    <td className="px-2 py-2.5 font-mono text-[11px] text-slate-600 truncate">
                      {pkg.hasSharedUserId ? pkg.sharedUserId : '—'}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-right tabular-nums text-slate-700 whitespace-nowrap">
                      {formatBytes(pkg.sizeBytes)}
                    </td>
                  </tr>
                ))}
                {filteredPackages.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-5 py-8 text-center text-sm text-slate-500">
                      Aucun paquet ne correspond à ce filtre.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          </section>
        </div>
      </div>
    </div>
  );
}
