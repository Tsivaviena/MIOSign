import { useState } from 'react';
import { AlertTriangle, Check, Copy, Search } from 'lucide-react';
import type { ArtPlanSummary } from '../lib/artCache';
import type { ArtConfig, ArtMode, CompilerFilter, RomPackage } from '../types/workspace';

interface ArtCacheViewProps {
  art: ArtConfig;
  packages: RomPackage[];
  artPlan: ArtPlanSummary;
  onChangeArt: (patch: Partial<ArtConfig>) => void;
  onScanArt: () => void;
  onApplyArt: () => void;
}

const MODE_OPTIONS: { value: ArtMode; title: string; subtitle: string; badge: string }[] = [
  {
    value: 'purge_safe',
    title: 'Purge sûre (premier boot)',
    subtitle:
      'Supprime les fichiers .odex/.vdex/.art obsolètes des APK/JAR resignés et nettoie fs_config / file_contexts. Android régénère un cache propre au premier démarrage.',
    badge: 'Recommandé',
  },
  {
    value: 'rebuild_dex2oat',
    title: 'Régénération hors ligne (dex2oat)',
    subtitle:
      'Recompile de nouveaux .odex/.vdex (et .art optionnel) avec le binaire dex2oat hôte exact puis ré-indexe chaque fichier généré dans Mio-Kitchen. Repli auto en purge sûre si absent.',
    badge: 'Avancé',
  },
  {
    value: 'keep_unchanged',
    title: 'Conserver les anciens caches',
    subtitle:
      'Déconseillé dès qu’un paquet contenant un dossier oat/ est resigné : les checksums ART ne correspondent plus, ce qui provoque des crashs system_server ou bootloops.',
    badge: 'Risqué',
  },
];

export function ArtCacheView({
  art,
  packages,
  artPlan,
  onChangeArt,
  onScanArt,
  onApplyArt,
}: ArtCacheViewProps) {
  const [copied, setCopied] = useState(false);

  const oatPackages = packages.filter((p) => p.oatFiles.length > 0);

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(artPlan.commandPreview);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Cache ART &amp; régénération dex2oat
          </h1>
          <p className="text-sm text-slate-600 mt-1 max-w-3xl">
            Compatible Android 12–17 (API 31–37). Scanne automatiquement{' '}
            <span className="font-mono text-slate-800">build.prop</span>,{' '}
            <span className="font-mono text-slate-800">boot.art</span>,{' '}
            <span className="font-mono text-slate-800">bootclasspath.pb</span> et les profils baseline du projet avant de purger ou recompiler.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onScanArt}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Search className="h-4 w-4 text-slate-600" aria-hidden="true" />
            Scanner le projet ART
          </button>
          <button
            type="button"
            onClick={onApplyArt}
            disabled={art.mode === 'keep_unchanged'}
            className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            {art.mode === 'purge_safe'
              ? 'Purger les oat/ maintenant'
              : art.mode === 'rebuild_dex2oat'
              ? 'Générer le cache ART'
              : 'Traitement désactivé'}
          </button>
        </div>
      </div>

      <section aria-label="Stratégies de gestion ART" className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {MODE_OPTIONS.map((opt) => {
          const active = art.mode === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => onChangeArt({ mode: opt.value })}
              className={`text-left rounded-lg border p-5 transition-colors flex flex-col justify-between gap-3 ${
                active
                  ? 'border-blue-700 bg-blue-50/40'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span
                    className={
                      opt.value === 'keep_unchanged'
                        ? 'font-medium text-red-700'
                        : opt.value === 'rebuild_dex2oat'
                        ? 'font-medium text-amber-700'
                        : 'font-medium text-emerald-700'
                    }
                  >
                    {opt.badge}
                  </span>
                  <span className="text-slate-500">{active ? 'Sélectionné' : ''}</span>
                </div>
                <p className="mt-2 text-sm font-semibold text-slate-900">{opt.title}</p>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600">{opt.subtitle}</p>
              </div>
            </button>
          );
        })}
      </section>

      {artPlan.warnings.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 space-y-1.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-amber-900">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            Points techniques importants
          </div>
          <ul className="list-disc pl-5 text-xs text-amber-900 space-y-1">
            {artPlan.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-6">
        <section className="xl:col-span-2 rounded-lg border border-slate-200 bg-white p-5 space-y-4">
          <h2 className="text-base font-semibold text-slate-900">Paramètres ART / dex2oat</h2>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="art-api" className="block text-xs font-medium text-slate-600 mb-1">
                API Android
              </label>
              <select
                id="art-api"
                value={art.apiLevel}
                onChange={(e) => onChangeArt({ apiLevel: Number(e.target.value) as ArtConfig['apiLevel'] })}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value={31}>API 31 (Android 12)</option>
                <option value={32}>API 32 (Android 12L)</option>
                <option value={33}>API 33 (Android 13)</option>
                <option value={34}>API 34 (Android 14)</option>
                <option value={35}>API 35 (Android 15)</option>
                <option value={36}>API 36 (Android 16)</option>
                <option value={37}>API 37 (Android 17)</option>
              </select>
            </div>

            <div>
              <label htmlFor="art-arch" className="block text-xs font-medium text-slate-600 mb-1">
                Architecture
              </label>
              <select
                id="art-arch"
                value={art.instructionSet}
                onChange={(e) => onChangeArt({ instructionSet: e.target.value as ArtConfig['instructionSet'] })}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value="arm64">arm64 (64 bits)</option>
                <option value="arm">arm (32 bits)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="art-filter" className="block text-xs font-medium text-slate-600 mb-1">
                Filtre compilateur
              </label>
              <select
                id="art-filter"
                value={art.compilerFilter}
                onChange={(e) => onChangeArt({ compilerFilter: e.target.value as CompilerFilter })}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value="verify">verify</option>
                <option value="quicken">quicken</option>
                <option value="speed-profile">speed-profile</option>
                <option value="speed">speed</option>
              </select>
            </div>

            <div>
              <label htmlFor="art-boot" className="block text-xs font-medium text-slate-600 mb-1">
                Image boot
              </label>
              <input
                id="art-boot"
                type="text"
                value={art.bootImageName}
                onChange={(e) => onChangeArt({ bootImageName: e.target.value })}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900"
              />
            </div>
          </div>

          <div>
            <label htmlFor="art-dir" className="block text-xs font-medium text-slate-600 mb-1">
              Dossier du pack ART hôte (optionnel)
            </label>
            <input
              id="art-dir"
              type="text"
              value={art.hostArtDir}
              onChange={(e) => onChangeArt({ hostArtDir: e.target.value })}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900"
            />
          </div>

          <div className="space-y-3 pt-2 border-t border-slate-100 text-sm text-slate-700">
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={art.includeFrameworkJars}
                onChange={(e) => onChangeArt({ includeFrameworkJars: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>Inclure les JAR framework (services.jar, etc.)</span>
            </label>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={art.generateArtProfile}
                onChange={(e) => onChangeArt({ generateArtProfile: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>
                Générer également l’image <span className="font-mono text-xs">.art</span> (cold start plus rapide)
              </span>
            </label>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={art.useProjectProfiles}
                onChange={(e) => onChangeArt({ useProjectProfiles: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>
                Utiliser les profils baseline du projet (<span className="font-mono text-xs">*.prof</span>)
              </span>
            </label>
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={art.avoidStoringInvocation}
                onChange={(e) => onChangeArt({ avoidStoringInvocation: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700"
              />
              <span>
                Masquer la ligne de commande hôte (<span className="font-mono text-xs">--avoid-storing-invocation</span>)
              </span>
            </label>
          </div>
        </section>

        <section className="xl:col-span-3 space-y-4">
          <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
              <span className="text-xs font-medium text-slate-700">Aperçu de l’action générée</span>
              <button
                type="button"
                onClick={copyCommand}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-slate-900"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                {copied ? 'Copié' : 'Copier'}
              </button>
            </div>
            <pre className="overflow-x-auto bg-slate-900 p-4 font-mono text-xs leading-6 text-slate-100">
              {artPlan.commandPreview}
            </pre>
            <div className="border-t border-slate-200 px-5 py-3 text-xs text-slate-600">
              {artPlan.bootAdvice}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Artefacts oat/ détectés dans le projet</h2>
              <span className="text-xs text-slate-500 tabular-nums">
                {artPlan.oatFilesDetected} fichier(s) sur {oatPackages.length} paquet(s)
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-5 py-2.5 font-medium">Paquet</th>
                    <th className="px-4 py-2.5 font-medium">Partition</th>
                    <th className="px-4 py-2.5 font-medium text-right">Fichiers oat/</th>
                    <th className="px-5 py-2.5 font-medium">Traitement prévu</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {oatPackages.map((pkg) => (
                    <tr key={pkg.id} className="hover:bg-slate-50/70">
                      <td className="px-5 py-2.5">
                        <p className="font-medium text-slate-900">{pkg.packageName}</p>
                        <p className="font-mono text-slate-500">{pkg.relativePath}</p>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-700">{pkg.partition}</td>
                      <td className="px-4 py-2.5 font-mono text-right tabular-nums text-slate-700">
                        {pkg.oatFiles.length}
                      </td>
                      <td className="px-5 py-2.5 whitespace-nowrap">
                        {!pkg.selected ? (
                          <span className="text-slate-500">Ignoré (non sélectionné)</span>
                        ) : art.mode === 'purge_safe' ? (
                          <span className="text-emerald-700 font-medium">Purge + désindexation</span>
                        ) : art.mode === 'rebuild_dex2oat' ? (
                          <span className="text-blue-700 font-medium">Recompilation dex2oat + sync</span>
                        ) : (
                          <span className="text-red-700 font-medium">Conservé (désynchronisé)</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3 flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Éléments ART détectés dans le projet
              </h2>
              <span className="text-xs text-slate-500 tabular-nums whitespace-nowrap">
                {artPlan.discoveredFound} trouvé(s) · {artPlan.discoveredMissing} manquant(s)
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full table-fixed text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-5 py-2.5 font-medium w-[14%]">État</th>
                    <th className="px-3 py-2.5 font-medium w-[40%]">Élément / chemin</th>
                    <th className="px-5 py-2.5 font-medium w-[46%]">Analyse</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {art.discoveredItems.map((item) => (
                    <tr key={item.id} className="hover:bg-slate-50/70 align-top">
                      <td className="px-5 py-2.5 whitespace-nowrap font-medium">
                        <span
                          className={
                            item.status === 'found'
                              ? 'text-emerald-700'
                              : item.status === 'missing'
                              ? 'text-amber-700'
                              : 'text-slate-500'
                          }
                        >
                          {item.status === 'found'
                            ? 'Trouvé'
                            : item.status === 'missing'
                            ? 'Absent'
                            : 'Optionnel'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-800 break-all">
                        {item.path}
                      </td>
                      <td className="px-5 py-2.5 text-slate-600 leading-relaxed">{item.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
