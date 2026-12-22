import { useRef, useState, type ChangeEvent } from 'react';
import { Check, Copy, Download, FolderOpen, Upload } from 'lucide-react';
import {
  buildComposeCommand,
  HYBRID_PARTITIONS,
  summarizeHybridSources,
} from '../lib/hybridComposer';
import { formatBytes } from '../lib/mioSync';
import type { HybridMixConfig, PartitionMeta, PartitionName, SyncResult } from '../types/workspace';

interface MioKitchenViewProps {
  partitions: PartitionMeta[];
  syncResults: SyncResult[];
  mioProjectPath: string;
  hybridMix: HybridMixConfig;
  onUpdateProjectPath: (path: string) => void;
  onChangeHybridMix: (patch: Partial<HybridMixConfig>) => void;
  onUpdateHybridPartition: (name: PartitionName, value: string) => void;
  onApplyHybridOutput: () => void;
  onUpdatePartitionRaw: (name: PartitionName, field: 'fsConfigRaw' | 'fileContextsRaw', value: string) => void;
  onApplySyncedConfig: (name: PartitionName) => void;
  onApplyAllSynced: () => void;
}

function FolderPickerButton({
  label,
  onPickFolder,
}: {
  label: string;
  onPickFolder: (folderName: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  const attachDirAttrs = (el: HTMLInputElement | null) => {
    inputRef.current = el;
    if (el) {
      el.setAttribute('webkitdirectory', '');
      el.setAttribute('directory', '');
    }
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const first = event.target.files?.[0];
    if (first) {
      const rel = (first as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
      const folderName = rel.split('/').filter(Boolean)[0] || first.name;
      if (folderName) {
        onPickFolder(folderName);
      }
    }
    event.target.value = '';
  };

  return (
    <>
      <input
        ref={attachDirAttrs}
        type="file"
        multiple
        onChange={handleChange}
        className="sr-only"
        aria-label={`Choisir un dossier pour ${label}`}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
      >
        <FolderOpen className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
        Parcourir…
      </button>
    </>
  );
}

export function MioKitchenView({
  partitions,
  syncResults,
  mioProjectPath,
  hybridMix,
  onUpdateProjectPath,
  onChangeHybridMix,
  onUpdateHybridPartition,
  onApplyHybridOutput,
  onUpdatePartitionRaw,
  onApplySyncedConfig,
  onApplyAllSynced,
}: MioKitchenViewProps) {
  const [activePartition, setActivePartition] = useState<PartitionName>('system');
  const [activeFile, setActiveFile] = useState<'fs_config' | 'file_contexts'>('fs_config');
  const [copied, setCopied] = useState(false);
  const [copiedCompose, setCopiedCompose] = useState(false);
  const [pickedHint, setPickedHint] = useState<string | null>(null);
  const [appliedMsg, setAppliedMsg] = useState<string | null>(null);

  const composeCommand = buildComposeCommand(hybridMix);
  const hybridSummary = summarizeHybridSources(hybridMix);

  const handleCopyCompose = async () => {
    try {
      await navigator.clipboard.writeText(composeCommand);
      setCopiedCompose(true);
      setTimeout(() => setCopiedCompose(false), 1800);
    } catch {
      setCopiedCompose(false);
    }
  };

  const announceFolderPick = (targetLabel: string, folderName: string) => {
    setPickedHint(
      `Dossier « ${folderName} » choisi pour ${targetLabel}. Par sécurité navigateur, complète le préfixe absolu si besoin (le .deb Linux remplit le chemin complet).`,
    );
    setTimeout(() => setPickedHint(null), 5000);
  };

  const partition = partitions.find((p) => p.name === activePartition) ?? partitions[0];
  const sync = syncResults.find((r) => r.partition === activePartition) ?? syncResults[0];

  const sourceText = activeFile === 'fs_config' ? partition.fsConfigRaw : partition.fileContextsRaw;
  const syncedText = activeFile === 'fs_config' ? sync.syncedFsConfig : sync.syncedFileContexts;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(syncedText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleDownload = () => {
    const filename =
      activeFile === 'fs_config'
        ? `${partition.name}_fs_config`
        : `${partition.name}_file_contexts`;
    const blob = new Blob([syncedText + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleUpload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      onUpdatePartitionRaw(
        partition.name,
        activeFile === 'fs_config' ? 'fsConfigRaw' : 'fileContextsRaw',
        content,
      );
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  const handleApply = () => {
    onApplySyncedConfig(partition.name);
    setAppliedMsg(`Partition ${partition.name} synchronisée (${formatBytes(sync.newSizeBytes)} aligné 4 MiB).`);
    setTimeout(() => setAppliedMsg(null), 3200);
  };

  const handleApplyAll = () => {
    onApplyAllSynced();
    setAppliedMsg(`Les ${partitions.length} partitions Mio-Kitchen ont été synchronisées.`);
    setTimeout(() => setAppliedMsg(null), 3200);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Synchronisation projet Mio-Kitchen
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Colle ou importe tes fichiers <span className="font-mono text-slate-800">config/*_fs_config</span> et{' '}
            <span className="font-mono text-slate-800">*_file_contexts</span> réels pour détecter les entrées manquantes,
            purger les résidus <span className="font-mono text-slate-800">oat/</span> et recalculer la taille d’image.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleApplyAll}
            className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            Synchroniser tout
          </button>
          <button
            type="button"
            onClick={handleApply}
            className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0"
          >
            Synchroniser {partition.name}
          </button>
        </div>
      </div>

      {appliedMsg && (
        <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900">
          {appliedMsg}
        </div>
      )}

      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Compositeur hybride multi-ROM (1 dossier par partition)
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Assemble un projet Mio-Kitchen unique en combinant par exemple{' '}
              <span className="font-mono text-slate-800">system</span>,{' '}
              <span className="font-mono text-slate-800">system_ext</span>,{' '}
              <span className="font-mono text-slate-800">product</span> de Davinci avec{' '}
              <span className="font-mono text-slate-800">vendor</span> /{' '}
              <span className="font-mono text-slate-800">odm</span> et <span className="font-mono text-slate-800">boot.img</span> de Tucana.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="text-xs text-slate-600 tabular-nums">
              {hybridSummary.configuredCount} partition(s) configurée(s)
              {hybridSummary.missingRecommended.length > 0
                ? ` · manque ${hybridSummary.missingRecommended.join(', ')}`
                : ' · complet'}
            </span>
            <button
              type="button"
              onClick={onApplyHybridOutput}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-900 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
            >
              Utiliser comme projet actif
            </button>
          </div>
        </div>

        <div className="p-5 space-y-4">
          {pickedHint && (
            <div role="status" className="rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs text-blue-900">
              {pickedHint}
            </div>
          )}

          <div className="space-y-2.5">
            {HYBRID_PARTITIONS.map((item) => {
              const inputId = `hybrid-part-${item.name}`;
              const val = hybridMix.partitionSources[item.name] ?? '';
              return (
                <div
                  key={item.name}
                  className="grid grid-cols-1 sm:grid-cols-[120px_1fr_auto] gap-2 items-center"
                >
                  <label
                    htmlFor={inputId}
                    className="text-xs font-mono font-medium text-slate-700"
                  >
                    {item.name}
                  </label>
                  <input
                    id={inputId}
                    type="text"
                    value={val}
                    placeholder={item.defaultHint}
                    onChange={(e) => onUpdateHybridPartition(item.name, e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                  <FolderPickerButton
                    label={item.name}
                    onPickFolder={(folderName) => {
                      onUpdateHybridPartition(item.name, folderName);
                      announceFolderPick(item.name, folderName);
                    }}
                  />
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-3 border-t border-slate-100">
            <div className="space-y-1.5">
              <label htmlFor="hybrid-base" className="block text-xs font-medium text-slate-600">
                Base hôte (tucana : boot.img / dtbo.img / config/)
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="hybrid-base"
                  type="text"
                  value={hybridMix.baseProjectPath}
                  placeholder="/home/dev/ROMs/tucana_base"
                  onChange={(e) => onChangeHybridMix({ baseProjectPath: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
                <FolderPickerButton
                  label="Base hôte"
                  onPickFolder={(folderName) => {
                    onChangeHybridMix({ baseProjectPath: folderName });
                    announceFolderPick('Base hôte', folderName);
                  }}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="hybrid-out" className="block text-xs font-medium text-slate-600">
                Dossier du projet hybride de sortie
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="hybrid-out"
                  type="text"
                  value={hybridMix.outputProjectPath}
                  placeholder="/home/dev/MIO-KITCHEN/Tucana_Davinci_Hybrid"
                  onChange={(e) => onChangeHybridMix({ outputProjectPath: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
                <FolderPickerButton
                  label="Sortie hybride"
                  onPickFolder={(folderName) => {
                    onChangeHybridMix({ outputProjectPath: folderName });
                    announceFolderPick('Sortie hybride', folderName);
                  }}
                />
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50 overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-3.5 py-2">
              <span className="text-xs font-medium text-slate-700">
                Commande Linux d’assemblage (exportée aussi dans miosign.config.json)
              </span>
              <button
                type="button"
                onClick={handleCopyCompose}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-slate-900"
              >
                {copiedCompose ? (
                  <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {copiedCompose ? 'Copié' : 'Copier'}
              </button>
            </div>
            <pre className="overflow-x-auto px-3.5 py-2.5 font-mono text-xs text-slate-800 whitespace-pre-wrap break-all">
              {composeCommand}
            </pre>
          </div>
          <p className="text-[11px] text-slate-500">
            Dans le navigateur, <span className="font-mono">Parcourir…</span> lit uniquement le nom du dossier sélectionné (restriction de sécurité web). Dans l’application Linux <span className="font-mono">.deb</span>, chaque bouton ouvre le gestionnaire de fichiers natif avec le chemin absolu complet.
          </p>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-end">
        <div className="lg:col-span-2">
          <label htmlFor="mio-path" className="block text-xs font-medium text-slate-600 mb-1.5">
            Chemin du dossier Mio-Kitchen unpacké
          </label>
          <input
            id="mio-path"
            type="text"
            value={mioProjectPath}
            onChange={(e) => onUpdateProjectPath(e.target.value)}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
          />
        </div>
        <div className="rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-600 flex items-center justify-between gap-4">
          <span>Taille {partition.fsType} calculée</span>
          <span className="font-mono font-semibold text-slate-900 tabular-nums">
            {formatBytes(sync.newSizeBytes)}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label="Partitions Mio-Kitchen" className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-1">
          {partitions.map((p) => {
            const pSync = syncResults.find((r) => r.partition === p.name);
            const pIssues = pSync ? pSync.issues.filter((i) => i.severity !== 'info').length : 0;
            const active = p.name === activePartition;
            return (
              <button
                key={p.name}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActivePartition(p.name)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 tabular-nums ${
                  active ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {p.name}
                {pIssues > 0 ? ` (${pIssues})` : ''}
              </button>
            );
          })}
        </div>

        <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-1">
          <button
            type="button"
            onClick={() => setActiveFile('fs_config')}
            className={`rounded-md px-3 py-1.5 text-xs font-mono font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeFile === 'fs_config' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {partition.name}_fs_config
          </button>
          <button
            type="button"
            onClick={() => setActiveFile('file_contexts')}
            className={`rounded-md px-3 py-1.5 text-xs font-mono font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeFile === 'file_contexts' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {partition.name}_file_contexts
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <span className="text-xs font-medium text-slate-700">
              Source actuelle · config/{partition.name}_{activeFile}
            </span>
            <label className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:underline cursor-pointer">
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              Importer un fichier
              <input type="file" accept=".txt,.conf,text/plain" onChange={handleUpload} className="sr-only" />
            </label>
          </div>
          <textarea
            aria-label={`Contenu source ${partition.name}_${activeFile}`}
            value={sourceText}
            onChange={(e) =>
              onUpdatePartitionRaw(
                partition.name,
                activeFile === 'fs_config' ? 'fsConfigRaw' : 'fileContextsRaw',
                e.target.value,
              )
            }
            spellCheck={false}
            rows={14}
            className="w-full resize-y bg-white p-4 font-mono text-xs leading-6 text-slate-800 focus:outline-none"
          />
        </div>

        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
            <span className="text-xs font-medium text-slate-700 tabular-nums">
              Sortie synchronisée · +
              {activeFile === 'fs_config' ? sync.addedFsEntries.length : sync.addedContextEntries.length} / -
              {activeFile === 'fs_config' ? sync.removedFsEntries.length : sync.removedContextEntries.length}
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-slate-900"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                {copied ? 'Copié' : 'Copier'}
              </button>
              <button
                type="button"
                onClick={handleDownload}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:underline"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Exporter
              </button>
            </div>
          </div>
          <pre className="max-h-[368px] overflow-auto bg-slate-50 p-4 font-mono text-xs leading-6 text-slate-800">
            {syncedText}
          </pre>
        </div>
      </div>

      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-5 py-3.5 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900">
            Diagnostic de la partition {partition.name}
          </h2>
          <span className="text-xs text-slate-500 tabular-nums">
            {sync.issues.length} entrée(s)
          </span>
        </div>
        {sync.issues.length === 0 ? (
          <div className="px-5 py-6 text-sm text-slate-600">
            Cette partition est déjà synchronisée avec la configuration Mio-Kitchen : aucune anomalie détectée.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-5 py-2.5 font-medium">Niveau</th>
                  <th className="px-4 py-2.5 font-medium">Catégorie</th>
                  <th className="px-4 py-2.5 font-medium">Chemin</th>
                  <th className="px-5 py-2.5 font-medium">Action / Impact</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sync.issues.map((issue) => (
                  <tr key={issue.id} className="hover:bg-slate-50/70">
                    <td className="px-5 py-2.5 font-medium whitespace-nowrap">
                      <span
                        className={
                          issue.severity === 'error'
                            ? 'text-red-700'
                            : issue.severity === 'warning'
                            ? 'text-amber-700'
                            : 'text-slate-600'
                        }
                      >
                        {issue.severity === 'error'
                          ? 'Erreur'
                          : issue.severity === 'warning'
                          ? 'Alerte'
                          : 'Info'}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-slate-600 whitespace-nowrap">{issue.category}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-800 max-w-xs truncate">{issue.path}</td>
                    <td className="px-5 py-2.5 text-slate-700">{issue.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
