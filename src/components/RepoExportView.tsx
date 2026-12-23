import { useMemo, useState } from 'react';
import { Check, Copy, Download, FileCode2 } from 'lucide-react';
import type { RepoFile } from '../types/workspace';

interface RepoExportViewProps {
  files: RepoFile[];
  isExporting: boolean;
  onDownloadZip: () => void;
}

const CATEGORIES: { value: 'all' | RepoFile['category']; label: string }[] = [
  { value: 'all', label: 'Tous' },
  { value: 'core', label: 'Cœur' },
  { value: 'ui', label: 'GUI' },
  { value: 'packaging', label: '.deb' },
  { value: 'ci', label: 'CI' },
  { value: 'tests', label: 'Tests' },
  { value: 'docs', label: 'Docs' },
];

export function RepoExportView({ files, isExporting, onDownloadZip }: RepoExportViewProps) {
  const [category, setCategory] = useState<'all' | RepoFile['category']>('all');
  const [selectedPath, setSelectedPath] = useState<string>('.github/workflows/build-deb.yml');
  const [copied, setCopied] = useState(false);

  const visibleFiles = useMemo(
    () => (category === 'all' ? files : files.filter((f) => f.category === category)),
    [category, files],
  );

  const activeFile =
    files.find((f) => f.path === selectedPath) ?? visibleFiles[0] ?? files[0];

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(activeFile.content);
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
            Dépôt GitHub &amp; paquet .deb hors ligne
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            {files.length} fichiers prêts à pusher sur GitHub, intégrant ta configuration Mio-Kitchen &amp; ART, le build{' '}
            <span className="font-mono text-slate-800">jlink</span> et le workflow GitHub Actions.
          </p>
        </div>
        <button
          type="button"
          onClick={onDownloadZip}
          disabled={isExporting}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="h-4 w-4 text-slate-600" aria-hidden="true" />
          {isExporting ? 'Préparation…' : 'Télécharger le dépôt (.zip)'}
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 rounded-lg border border-slate-200 bg-white p-5 text-xs">
        <div>
          <p className="font-semibold text-slate-900">1. Pusher vers GitHub</p>
          <pre className="mt-2 font-mono text-slate-700 bg-slate-50 rounded-md p-2.5 overflow-x-auto">
{`unzip miosign-rom-resigner-*.zip
cd miosign-rom-resigner
git init && git branch -M main
git add -A && git commit -m "Initial MioSign"
git remote add origin https://github.com/<USER>/<DEPOT>.git
git tag v1.0.0
git push -u origin main --tags`}
          </pre>
          <p className="mt-2 text-[11px] text-slate-500">
            Vérifie que <span className="font-mono">.github/workflows/build-deb.yml</span> est bien à la racine du dépôt GitHub (ne pas laisser le dossier parent).
          </p>
        </div>
        <div>
          <p className="font-semibold text-slate-900">2. GitHub Actions compile le .deb</p>
          <p className="mt-2 text-slate-600 leading-relaxed">
            Exécute <span className="font-mono">ruff</span>, <span className="font-mono">bandit</span> et{' '}
            <span className="font-mono">pytest</span>, récupère <span className="font-mono">Build-Tools 35.0.0</span>,
            crée le JRE minimal <span className="font-mono">jlink</span>, compile les binaires PyInstaller dans{' '}
            <span className="font-mono">/opt/rom-resigner/</span> et publie{' '}
            <span className="font-mono">rom-resigner_1.0.0_amd64.deb</span>.
          </p>
        </div>
        <div>
          <p className="font-semibold text-slate-900">3. Installer 100 % hors ligne</p>
          <pre className="mt-2 font-mono text-slate-700 bg-slate-50 rounded-md p-2.5 overflow-x-auto">
{`sudo dpkg -i rom-resigner_1.0.0_amd64.deb
rom-resigner-gui
# ou en CLI :
rom-resigner scan ~/MIO/MonProjet`}
          </pre>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-4 rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="border-b border-slate-200 p-2 flex flex-wrap gap-1">
            {CATEGORIES.map((c) => {
              const active = category === c.value;
              return (
                <button
                  key={c.value}
                  type="button"
                  onClick={() => setCategory(c.value)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {c.label}
                </button>
              );
            })}
          </div>
          <ul className="max-h-[520px] overflow-y-auto divide-y divide-slate-100">
            {visibleFiles.map((file) => {
              const active = activeFile.path === file.path;
              return (
                <li key={file.path}>
                  <button
                    type="button"
                    onClick={() => setSelectedPath(file.path)}
                    className={`w-full text-left px-4 py-2.5 flex items-start gap-2.5 transition-colors ${
                      active ? 'bg-blue-50 text-blue-900' : 'hover:bg-slate-50 text-slate-800'
                    }`}
                  >
                    <FileCode2 className="h-4 w-4 mt-0.5 text-slate-400 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="font-mono text-xs font-medium truncate">{file.path}</p>
                      <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-1">{file.description}</p>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="xl:col-span-8 rounded-lg border border-slate-200 bg-white overflow-hidden flex flex-col">
          <div className="border-b border-slate-200 px-5 py-3 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="font-mono text-xs font-semibold text-slate-900 truncate">{activeFile.path}</p>
              <p className="text-xs text-slate-500 truncate">{activeFile.description}</p>
            </div>
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
              {copied ? 'Copié' : 'Copier'}
            </button>
          </div>
          <pre className="flex-1 max-h-[520px] overflow-auto bg-slate-900 p-5 font-mono text-xs leading-6 text-slate-100">
            {activeFile.content || '# (fichier __init__.py vide)'}
          </pre>
        </div>
      </div>
    </div>
  );
}
