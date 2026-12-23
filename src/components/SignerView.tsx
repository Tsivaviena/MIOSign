import { useRef } from 'react';
import { Download, Play, ShieldAlert, Upload } from 'lucide-react';
import type { BootloopAuditReport, BootloopCheck } from '../lib/bootloopGuard';
import { parseKeyBundle, type KeyBundle } from '../lib/keyBundle';
import type { PipelineRunResult } from '../lib/pipelineRunner';
import type { ArtMode, KeystoreConfig, OutputProjectMode } from '../types/workspace';

export type SignerKeyChoice = 'import_key' | 'generate_new' | 'random';

interface SignerViewProps {
  mioProjectPath: string;
  keystore: KeystoreConfig;
  artMode: ArtMode;
  audit: BootloopAuditReport;
  keyChoice: SignerKeyChoice;
  activeBundle: KeyBundle | null;
  lastRun: PipelineRunResult | null;
  isRunning: boolean;
  onChangeKeyChoice: (choice: SignerKeyChoice) => void;
  onImportBundle: (bundle: KeyBundle, label: string) => void;
  onError: (msg: string) => void;
  onChangeKeystore: (patch: Partial<KeystoreConfig>) => void;
  onChangeArtMode: (mode: ArtMode) => void;
  onFixAll: () => void;
  onFixOne: (action: NonNullable<BootloopCheck['fixAction']>) => void;
  onRunPipeline: (dryRun: boolean) => void;
  onDownloadReport: () => void;
}

export function SignerView({
  mioProjectPath,
  keystore,
  artMode,
  audit,
  keyChoice,
  activeBundle,
  lastRun,
  isRunning,
  onChangeKeyChoice,
  onImportBundle,
  onError,
  onChangeKeystore,
  onChangeArtMode,
  onFixAll,
  onFixOne,
  onRunPipeline,
  onDownloadReport,
}: SignerViewProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const parsed = parseKeyBundle(await file.text());
      onImportBundle(parsed, file.name);
      onChangeKeyChoice('import_key');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Fichier .key invalide.');
    } finally {
      event.target.value = '';
    }
  };

  const mirrorPath = keystore.mirrorOutputPath.trim() || `${mioProjectPath}_miosign`;
  const blockers = audit.checks.filter((c) => c.severity === 'blocker');

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Signer</h1>
        <p className="mt-1 text-sm text-slate-600">
          Re-signe les APK du projet en respectant la chaîne de confiance par rôle, <span className="font-mono text-slate-800">mac_permissions.xml</span>, <span className="font-mono text-slate-800">otacerts.zip</span>, le cache ART et la synchronisation Mio-Kitchen.
        </p>
      </div>

      {/* Blockers banner */}
      {blockers.length > 0 && (
        <section className="rounded-xl border border-red-200 bg-red-50 p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm font-semibold text-red-900 flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              {blockers.length} risque(s) bloquant(s) détecté(s) avant signature
            </p>
            <button
              type="button"
              onClick={onFixAll}
              className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-800 whitespace-nowrap shrink-0"
            >
              Corriger automatiquement
            </button>
          </div>
          <div className="space-y-1.5">
            {blockers.map((chk) => (
              <div key={chk.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-red-800">
                <span>{chk.title}</span>
                {chk.fixAction && (
                  <button
                    type="button"
                    onClick={() => onFixOne(chk.fixAction!)}
                    className="underline hover:text-red-950 font-medium whitespace-nowrap"
                  >
                    Corriger
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Main signing form */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-5">
        <div className="text-xs text-slate-500">
          Projet source : <span className="font-mono text-slate-800">{mioProjectPath}</span>
          {' · '}
          Cible : <span className="font-mono text-slate-800">{keystore.outputMode === 'mirror' ? mirrorPath : mioProjectPath}</span>
          {' · '}
          vbmeta : non modifié
        </div>

        {/* Key source selection */}
        <div className="space-y-2">
          <span className="block text-sm font-semibold text-slate-900">Source des clés</span>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {(
              [
                {
                  id: 'import_key',
                  title: 'Importer un .key',
                  desc: activeBundle
                    ? `${activeBundle.name}.key (${activeBundle.algorithm})`
                    : 'Sans mot de passe',
                },
                {
                  id: 'generate_new',
                  title: 'Nouveau trousseau .key',
                  desc: '8 clés distinctes par rôle',
                },
                {
                  id: 'random',
                  title: 'Clés aléatoires',
                  desc: 'Éphémères (non sauvegardées)',
                },
              ] as const
            ).map((opt) => {
              const selected = keyChoice === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onChangeKeyChoice(opt.id)}
                  className={`rounded-lg border p-3.5 text-left transition-colors ${
                    selected
                      ? 'border-blue-600 bg-blue-50/70'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <p className={`text-sm font-semibold ${selected ? 'text-blue-900' : 'text-slate-900'}`}>
                    {opt.title}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 truncate">{opt.desc}</p>
                </button>
              );
            })}
          </div>

          {keyChoice === 'import_key' && (
            <div className="pt-2 flex flex-wrap items-center gap-3">
              <input
                ref={fileInputRef}
                type="file"
                accept=".key,.json"
                className="hidden"
                onChange={handleFileChange}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Upload className="h-4 w-4 text-slate-500" aria-hidden="true" />
                {activeBundle ? 'Changer le fichier .key…' : 'Choisir un fichier .key…'}
              </button>
              <span className="text-xs text-slate-600 font-mono">
                {activeBundle
                  ? `${activeBundle.name}.key · ${activeBundle.mode} · prêt sans MDP`
                  : 'Aucun fichier .key importé (un trousseau temporaire sera créé si tu lances).'}
              </span>
            </div>
          )}
        </div>

        {/* Output & ART */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-1 border-t border-slate-100">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Mode de sortie</span>
            <select
              value={keystore.outputMode}
              onChange={(e) => onChangeKeystore({ outputMode: e.target.value as OutputProjectMode })}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            >
              <option value="mirror">Projet miroir (recommandé)</option>
              <option value="in_place">Sur place (backup config/)</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Cache ART après signature</span>
            <select
              value={artMode}
              onChange={(e) => onChangeArtMode(e.target.value as ArtMode)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            >
              <option value="purge_safe">purge_safe (sûr recommandé)</option>
              <option value="rebuild_dex2oat">rebuild_dex2oat (avancé)</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Workers parallèles</span>
            <input
              type="number"
              min={1}
              max={16}
              value={keystore.workers}
              onChange={(e) => onChangeKeystore({ workers: Math.max(1, Math.min(16, Number(e.target.value) || 4)) })}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-6 text-sm text-slate-700">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={keystore.keepOemUntouched}
              onChange={(e) => onChangeKeystore({ keepOemUntouched: e.target.checked })}
              className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            Protéger OEM / GMS
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={keystore.pageAlign16k}
              onChange={(e) => onChangeKeystore({ pageAlign16k: e.target.checked })}
              className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            Alignement 16 Ko (Android 15–17)
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={keystore.preservePerRoleKeys}
              onChange={(e) => onChangeKeystore({ preservePerRoleKeys: e.target.checked })}
              className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            Clés distinctes par rôle
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pt-2">
          <button
            type="button"
            disabled={isRunning}
            onClick={() => onRunPipeline(true)}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            Simulation (Dry-Run)
          </button>
          <button
            type="button"
            disabled={isRunning}
            onClick={() => onRunPipeline(false)}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            {isRunning ? 'Signature…' : 'Signer le projet'}
          </button>
          {lastRun && (
            <button
              type="button"
              onClick={onDownloadReport}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0 ml-auto"
            >
              <Download className="h-4 w-4 text-slate-500" aria-hidden="true" />
              Rapport JSON
            </button>
          )}
        </div>
      </section>

      {/* Run summary & logs */}
      {lastRun && (
        <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-slate-900">
              {lastRun.dryRun ? 'Résultat simulation' : 'Résultat de signature'}
            </h2>
            <span className="text-xs font-mono text-slate-600 tabular-nums">
              {lastRun.signedCount} signés · {lastRun.updatedMacFiles} mac · {lastRun.purgedOatCount} oat purgés · {lastRun.syncedPartitions} partitions sync
            </span>
          </div>
          <div className="bg-slate-950 text-slate-200 p-4 font-mono text-xs leading-relaxed max-h-64 overflow-y-auto space-y-1">
            {lastRun.logs.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
