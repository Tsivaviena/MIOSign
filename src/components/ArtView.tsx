import { useRef, useState } from 'react';
import { Check, Copy, FolderOpen, RefreshCw, Trash2, Wrench } from 'lucide-react';
import type { ArtConfig } from '../types/workspace';

interface ArtViewProps {
  artProjectPath: string;
  art: ArtConfig;
  oatFilesCount: number;
  lastArtLog: string[];
  onChangeArtProjectPath: (path: string) => void;
  onChangeHostArtDir: (path: string) => void;
  onScanArt: () => void;
  onRunMaintenance: (action: 'purge' | 'rebuild', includeBootImages: boolean) => void;
}

export function ArtView({
  artProjectPath,
  art,
  oatFilesCount,
  lastArtLog,
  onChangeArtProjectPath,
  onChangeHostArtDir,
  onScanArt,
  onRunMaintenance,
}: ArtViewProps) {
  const [includeBoot, setIncludeBoot] = useState(false);
  const [copied, setCopied] = useState(false);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const handleCopyLog = async () => {
    try {
      await navigator.clipboard.writeText(lastArtLog.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handlePickFolder = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    const first = files[0] as File & { webkitRelativePath?: string };
    const topDir = first.webkitRelativePath?.split('/')[0] || first.name;
    onChangeArtProjectPath(topDir);
    event.target.value = '';
    onScanArt();
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Cache ART</h1>
        <p className="mt-1 text-sm text-slate-600">
          Travaille directement <span className="font-medium text-slate-800">sur place</span> dans le projet indiqué (pré-rempli avec le projet miroir après signature) pour supprimer ou régénérer les fichiers <span className="font-mono text-slate-800">.odex</span>, <span className="font-mono text-slate-800">.vdex</span> et <span className="font-mono text-slate-800">.art</span>.
        </p>
      </div>

      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <label htmlFor="art-project-input" className="block text-sm font-semibold text-slate-900">
          Projet concerné (modification sur place)
        </label>
        <div className="flex flex-col sm:flex-row gap-2.5">
          <input
            id="art-project-input"
            type="text"
            value={artProjectPath}
            onChange={(e) => onChangeArtProjectPath(e.target.value)}
            placeholder="/home/user/mio-kitchen/mon_projet_miosign"
            className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
          />
          <input
            ref={folderInputRef}
            type="file"
            className="hidden"
            onChange={handlePickFolder}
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
              onClick={onScanArt}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className="h-4 w-4 text-slate-500" aria-hidden="true" />
              Scanner
            </button>
          </div>
        </div>

        <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={includeBoot}
            onChange={(e) => setIncludeBoot(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
          />
          Inclure aussi les images <span className="font-mono text-xs">boot-*.&#123;art,oat,vdex&#125;</span>
        </label>

        <div className="pt-1">
          <label htmlFor="art-custom-dex2oat" className="block text-xs font-medium text-slate-600 mb-1">
            Chemin dex2oat personnalisé (optionnel — auto-détection multi-sources active)
          </label>
          <input
            id="art-custom-dex2oat"
            type="text"
            value={art.hostArtDir}
            onChange={(e) => onChangeHostArtDir(e.target.value)}
            placeholder="/chemin/vers/dex2oat64 ou dossier contenant dex2oat"
            className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pt-2">
          <button
            type="button"
            onClick={() => onRunMaintenance('purge', includeBoot)}
            className="inline-flex items-center gap-2 rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            Supprimer les caches ART
          </button>
          <button
            type="button"
            onClick={() => onRunMaintenance('rebuild', includeBoot)}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 whitespace-nowrap shrink-0"
          >
            <Wrench className="h-4 w-4" aria-hidden="true" />
            Régénérer via dex2oat
          </button>
          <span className="text-xs text-slate-500 font-mono tabular-nums ml-auto">
            {oatFilesCount} artefact(s) oat/ restant(s)
          </span>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-slate-900">Éléments ART détectés dans le projet</h2>
          <span className="text-xs text-slate-500 font-mono">
            API {art.apiLevel} · {art.instructionSet}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium text-slate-500 border-b border-slate-200">
              <tr>
                <th className="px-5 py-2.5">Élément</th>
                <th className="px-4 py-2.5">État</th>
                <th className="px-5 py-2.5">Détail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {art.discoveredItems.map((item) => (
                <tr key={item.id}>
                  <td className="px-5 py-2.5 font-mono text-xs text-slate-900">{item.path}</td>
                  <td
                    className={`px-4 py-2.5 text-xs font-medium whitespace-nowrap ${
                      item.status === 'found'
                        ? 'text-emerald-700'
                        : item.status === 'missing'
                        ? 'text-amber-700'
                        : 'text-slate-500'
                    }`}
                  >
                    {item.status === 'found' ? 'Présent' : item.status === 'missing' ? 'Absent (repli sûr)' : 'Optionnel'}
                  </td>
                  <td className="px-5 py-2.5 text-xs text-slate-600">{item.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {lastArtLog.length > 0 && (
        <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between gap-3">
            <span className="text-sm font-semibold text-slate-900">Journal Cache ART</span>
            <button
              type="button"
              onClick={handleCopyLog}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                  Copié
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                  Copier
                </>
              )}
            </button>
          </div>
          <div className="bg-slate-950 text-slate-200 p-4 font-mono text-xs leading-relaxed space-y-1 max-h-64 overflow-y-auto">
            {lastArtLog.map((line, i) => (
              <div
                key={i}
                className={
                  /\[ERREUR\]/.test(line)
                    ? 'text-red-300'
                    : /\[DETECT|\[PROBE|\[APEX/.test(line)
                    ? 'text-sky-300'
                    : /\[COMPILÉ|\[OK/.test(line)
                    ? 'text-emerald-300'
                    : /\[NOTE\]|\[FALLBACK\]/.test(line)
                    ? 'text-amber-300'
                    : 'text-slate-200'
                }
              >
                {line}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
