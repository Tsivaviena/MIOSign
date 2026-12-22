import { AlertTriangle, CheckCircle2, Download, Play, RotateCcw, ShieldCheck, Wrench } from 'lucide-react';
import type { BootloopAuditReport, BootloopCheck } from '../lib/bootloopGuard';
import type { PipelineRunResult } from '../lib/pipelineRunner';
import type { OutputProjectMode } from '../types/workspace';

interface PipelineViewProps {
  audit: BootloopAuditReport;
  lastRun: PipelineRunResult | null;
  outputMode: OutputProjectMode;
  targetProjectPath: string;
  isRunning: boolean;
  onRunDry: () => void;
  onRunExecute: () => void;
  onFixOne: (action: NonNullable<BootloopCheck['fixAction']>) => void;
  onFixAll: () => void;
  onResetWorkspace: () => void;
  onDownloadReport: () => void;
}

export function PipelineView({
  audit,
  lastRun,
  outputMode,
  targetProjectPath,
  isRunning,
  onRunDry,
  onRunExecute,
  onFixOne,
  onFixAll,
  onResetWorkspace,
  onDownloadReport,
}: PipelineViewProps) {
  const fixableCount = audit.checks.filter((c) => c.severity !== 'ok' && c.autoFixable).length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between border-b border-slate-200 pb-5">
        <div className="max-w-2xl">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Exécution &amp; contrôle anti-bootloop
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Lance la simulation ou l’exécution complète (garde-fou anti-bootloop, clés, signature v1–v4,{' '}
            <span className="font-mono text-slate-800">mac_permissions.xml</span>, cache ART et synchronisation Mio-Kitchen).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onRunDry}
            disabled={isRunning}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <ShieldCheck className="h-4 w-4 text-slate-600" aria-hidden="true" />
            Simulation (Dry-Run)
          </button>
          <button
            type="button"
            onClick={onRunExecute}
            disabled={isRunning}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            {isRunning ? 'Exécution…' : 'Lancer la resignature'}
          </button>
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <span>
          Sortie active :{' '}
          <strong className="text-slate-900">
            {outputMode === 'mirror' ? 'Projet miroir complet (source intacte)' : 'Sur place (backup config/)'}
          </strong>{' '}
          → <span className="font-mono text-slate-800 break-all">{targetProjectPath}</span>.
          Exécute ici la validation complète sur les métadonnées chargées ; pour signer des binaires APK/JAR réels, exporte le dépôt <span className="font-mono text-slate-800">.deb</span>.
        </span>
        <button
          type="button"
          onClick={onResetWorkspace}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-slate-900 whitespace-nowrap shrink-0"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          Réinitialiser l’exemple
        </button>
      </div>

      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Diagnostic anti-bootloop ({audit.blockerCount} blocage(s) · {audit.warningCount} alerte(s))
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Vérifie les causes principales de crash au boot : sharedUserId, mac_permissions.xml, APEX/CAPEX, schémas v2/v3, cache ART et zipalign.
            </p>
          </div>
          {fixableCount > 0 && (
            <button
              type="button"
              onClick={onFixAll}
              className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 transition-colors whitespace-nowrap shrink-0"
            >
              <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
              Corriger automatiquement ({fixableCount})
            </button>
          )}
        </div>

        <ul className="divide-y divide-slate-100">
          {audit.checks.map((check) => (
            <li key={check.id} className="px-5 py-3.5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-3 min-w-0">
                {check.severity === 'blocker' ? (
                  <AlertTriangle className="h-4 w-4 text-red-700 mt-0.5 shrink-0" aria-hidden="true" />
                ) : check.severity === 'warning' ? (
                  <AlertTriangle className="h-4 w-4 text-amber-700 mt-0.5 shrink-0" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-900">
                    <span
                      className={
                        check.severity === 'blocker'
                          ? 'text-red-700 mr-2 text-xs font-semibold'
                          : check.severity === 'warning'
                          ? 'text-amber-700 mr-2 text-xs font-semibold'
                          : 'text-emerald-700 mr-2 text-xs font-semibold'
                      }
                    >
                      {check.severity === 'blocker'
                        ? 'Blocage'
                        : check.severity === 'warning'
                        ? 'Alerte'
                        : 'OK'}
                    </span>
                    {check.title}
                  </p>
                  <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">{check.detail}</p>
                  {check.affectedPaths.length > 0 && (
                    <p className="mt-1 font-mono text-[11px] text-slate-500 break-all">
                      {check.affectedPaths.slice(0, 4).join(' · ')}
                      {check.affectedPaths.length > 4 ? ` (+${check.affectedPaths.length - 4})` : ''}
                    </p>
                  )}
                </div>
              </div>
              {check.severity !== 'ok' && check.autoFixable && check.fixAction && (
                <button
                  type="button"
                  onClick={() => onFixOne(check.fixAction!)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  Corriger
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <section className="xl:col-span-5 rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-3.5 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Étapes du pipeline</h2>
            {lastRun && (
              <span
                className={`text-xs font-medium ${
                  lastRun.overallStatus === 'success'
                    ? 'text-emerald-700'
                    : lastRun.overallStatus === 'blocked'
                    ? 'text-red-700'
                    : 'text-amber-700'
                }`}
              >
                {lastRun.overallStatus === 'success'
                  ? lastRun.dryRun
                    ? 'Dry-Run OK'
                    : 'Terminé sans erreur'
                  : lastRun.overallStatus === 'blocked'
                  ? 'Bloqué'
                  : 'Terminé avec alertes'}
              </span>
            )}
          </div>
          {!lastRun ? (
            <div className="px-5 py-8 text-sm text-slate-500">
              Clique sur <strong>Simulation (Dry-Run)</strong> ou <strong>Lancer la resignature</strong> pour exécuter les 7 étapes et vérifier la compatibilité de repack Mio-Kitchen.
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {lastRun.steps.map((step, idx) => (
                <li key={step.id} className="px-5 py-3 flex items-start gap-3">
                  <span className="font-mono text-xs text-slate-400 mt-0.5 tabular-nums w-5 shrink-0">
                    {idx + 1}.
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-medium text-slate-900">{step.title}</p>
                      <span
                        className={`text-xs font-medium whitespace-nowrap ${
                          step.status === 'done'
                            ? 'text-emerald-700'
                            : step.status === 'error'
                            ? 'text-red-700'
                            : step.status === 'warning'
                            ? 'text-amber-700'
                            : 'text-slate-400'
                        }`}
                      >
                        {step.status === 'done'
                          ? 'OK'
                          : step.status === 'error'
                          ? 'Bloqué'
                          : step.status === 'warning'
                          ? 'Alerte'
                          : 'En attente'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 mt-0.5">{step.summary}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="xl:col-span-7 rounded-lg border border-slate-200 bg-white overflow-hidden flex flex-col">
          <div className="border-b border-slate-200 px-5 py-3.5 flex items-center justify-between gap-4">
            <h2 className="text-sm font-semibold text-slate-900">Journal d’exécution</h2>
            {lastRun && (
              <button
                type="button"
                onClick={onDownloadReport}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Télécharger rapport JSON
              </button>
            )}
          </div>
          <pre className="flex-1 min-h-[260px] max-h-[420px] overflow-auto bg-slate-900 p-4 font-mono text-xs leading-6 text-slate-100">
            {lastRun
              ? lastRun.logs.join('\n')
              : 'En attente d’exécution. Aucun journal généré pour le moment.'}
          </pre>
        </section>
      </div>
    </div>
  );
}
