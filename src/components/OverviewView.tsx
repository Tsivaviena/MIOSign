import { ArrowRight, CheckCircle2, ShieldAlert } from 'lucide-react';
import { formatBytes } from '../lib/mioSync';
import { ROM_RESIGNER_FLAWS } from '../lib/sampleProject';
import type { ArtPlanSummary } from '../lib/artCache';
import type { SyncResult, WorkspaceState } from '../types/workspace';

interface OverviewViewProps {
  workspace: WorkspaceState;
  syncResults: SyncResult[];
  artPlan: ArtPlanSummary;
  onNavigate: (tab: 'pipeline' | 'mio' | 'art' | 'signing' | 'repo') => void;
}

export function OverviewView({ workspace, syncResults, artPlan, onNavigate }: OverviewViewProps) {
  const selectedPackages = workspace.packages.filter((p) => p.selected);
  const totalAddedFs = syncResults.reduce((s, r) => s + r.addedFsEntries.length, 0);
  const totalRemovedFs = syncResults.reduce((s, r) => s + r.removedFsEntries.length, 0);
  const totalAddedCtx = syncResults.reduce((s, r) => s + r.addedContextEntries.length, 0);
  const errorCount = syncResults.reduce(
    (s, r) => s + r.issues.filter((i) => i.severity === 'error').length,
    0,
  );
  const warningCount = syncResults.reduce(
    (s, r) => s + r.issues.filter((i) => i.severity === 'warning').length,
    0,
  );
  const totalSize = syncResults.reduce((s, r) => s + r.newSizeBytes, 0);

  return (
    <div className="space-y-8">
      <section className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between border-b border-slate-200 pb-6">
        <div className="max-w-2xl space-y-2">
          <p className="text-xs font-medium text-slate-500">
            {workspace.androidVersion} · API {workspace.apiLevel} · {workspace.deviceArch} ·{' '}
            {workspace.keystore.outputMode === 'mirror'
              ? 'Sortie miroir Mio-Kitchen (source intacte)'
              : 'Sortie sur place avec backup'}
          </p>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 [text-wrap:balance]">
            Resignature Android 12–17, chaîne de confiance respectée et cache ART maîtrisé
          </h1>
          <p className="text-sm leading-relaxed text-slate-600">
            Crée un <strong>projet miroir complet</strong> prêt à être repacké dans Mio-Kitchen, préserve chaque rôle de signature{' '}
            (<span className="font-mono text-slate-800">platform</span>, <span className="font-mono text-slate-800">shared</span>,{' '}
            <span className="font-mono text-slate-800">releasekey</span>) et scanne les éléments ART avant d’exporter le dépôt Linux <span className="font-mono text-slate-800">.deb</span> hors ligne.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('pipeline')}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0"
          >
            Lancer les actions
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onNavigate('mio')}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            Sync Mio-Kitchen
          </button>
        </div>
      </section>

      <section aria-label="Indicateurs du projet" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <p className="text-xs font-medium text-slate-500">Paquets à re-signer</p>
          <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
            {selectedPackages.length}{' '}
            <span className="text-sm font-normal text-slate-500">/ {workspace.packages.length}</span>
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            {workspace.partitions.length} partitions · {formatBytes(totalSize)}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <p className="text-xs font-medium text-slate-500">Corrections Mio-Kitchen prêtes</p>
          <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
            +{totalAddedFs + totalAddedCtx}{' '}
            <span className="text-sm font-normal text-slate-500">/ -{totalRemovedFs}</span>
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            fs_config &amp; file_contexts synchronisés
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <p className="text-xs font-medium text-slate-500">Stratégie cache ART</p>
          <p className="mt-2 text-lg font-semibold text-slate-900 truncate">
            {workspace.art.mode === 'purge_safe'
              ? 'Purge sûre'
              : workspace.art.mode === 'rebuild_dex2oat'
              ? 'dex2oat hors ligne'
              : 'Conservé (risqué)'}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            {artPlan.oatFilesDetected} fichier(s) oat/ · {artPlan.riskLabel}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <p className="text-xs font-medium text-slate-500">Points de vigilance</p>
          <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
            {errorCount}{' '}
            <span className="text-sm font-normal text-slate-500">critique(s) · {warningCount} alerte(s)</span>
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {workspace.keystore.mode === 'aosp_public_warning'
              ? 'Clés AOSP publiques sélectionnées'
              : `Trousseau ${workspace.keystore.keyAlgorithm}`}
          </p>
        </div>
      </section>

      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Audit des failles de ROM_resigner corrigées
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Basé sur l’analyse du dépôt erfanoabdi/ROM_resigner et des contraintes de repack Mio-Kitchen
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('repo')}
              className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
            >
              Voir le code corrigé
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                  <th className="px-5 py-2.5">Gravité</th>
                  <th className="px-4 py-2.5">Faille identifiée</th>
                  <th className="px-5 py-2.5">Correctif MioSign</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {ROM_RESIGNER_FLAWS.map((flaw) => (
                  <tr key={flaw.id} className="hover:bg-slate-50/70 align-top">
                    <td className="px-5 py-3 whitespace-nowrap text-xs font-medium">
                      <span
                        className={
                          flaw.severity === 'Critique'
                            ? 'text-red-700'
                            : flaw.severity === 'Élevé'
                            ? 'text-amber-700'
                            : 'text-slate-600'
                        }
                      >
                        {flaw.severity}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-medium text-slate-900">{flaw.title}</p>
                      <p className="text-xs font-mono text-slate-500 mt-0.5">{flaw.location}</p>
                      <p className="text-xs text-slate-600 mt-1 leading-relaxed">{flaw.detail}</p>
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-700 leading-relaxed max-w-xs">
                      {flaw.fix}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <aside className="rounded-lg border border-slate-200 bg-white p-5 space-y-5 h-fit">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Garanties avant repack</h2>
            <p className="text-xs text-slate-500 mt-1">
              Contrôles exécutés automatiquement par MioSign avant de rendre la main à Mio-Kitchen
            </p>
          </div>
          <ul className="space-y-3 text-sm text-slate-700">
            <li className="flex items-start gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden="true" />
              <span>Sauvegarde horodatée de <span className="font-mono text-xs">config/</span> avant toute écriture.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden="true" />
              <span>Aucun suivi de liens symboliques (<span className="font-mono text-xs">followlinks=False</span>).</span>
            </li>
            <li className="flex items-start gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden="true" />
              <span>Échappement regex complet des chemins dans <span className="font-mono text-xs">*_file_contexts</span>.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden="true" />
              <span>Recalcul de <span className="font-mono text-xs">*_size.txt</span> aligné sur 4 MiB avec marge ext4/erofs.</span>
            </li>
            <li className="flex items-start gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden="true" />
              <span>Paquet <span className="font-mono text-xs">.deb</span> autonome installé dans <span className="font-mono text-xs">/opt/rom-resigner/</span> sans Internet.</span>
            </li>
            <li className="flex items-start gap-2.5">
              {errorCount > 0 ? (
                <ShieldAlert className="h-4 w-4 text-red-700 mt-0.5 shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden="true" />
              )}
              <span>
                {errorCount > 0
                  ? `${errorCount} blocage(s) détecté(s) : vérifie les onglets Sync Mio-Kitchen et Cache ART.`
                  : 'Aucun blocage critique détecté dans la configuration actuelle.'}
              </span>
            </li>
          </ul>
          <div className="pt-3 border-t border-slate-100 flex flex-col gap-2">
            <button
              type="button"
              onClick={() => onNavigate('art')}
              className="w-full rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 transition-colors"
            >
              Configurer le cache ART
            </button>
            <button
              type="button"
              onClick={() => onNavigate('signing')}
              className="w-full rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 transition-colors"
            >
              Gérer les clés &amp; APK
            </button>
          </div>
        </aside>
      </section>
    </div>
  );
}
