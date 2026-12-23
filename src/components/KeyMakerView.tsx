import { useRef, useState } from 'react';
import { Download, FileKey2, Plus, Upload } from 'lucide-react';
import {
  downloadKeyBundle,
  generateKeyBundle,
  parseKeyBundle,
  TRUST_ROLES,
  type KeyAlgorithm,
  type KeyBundle,
  type KeyBundleMode,
} from '../lib/keyBundle';

interface KeyMakerViewProps {
  activeBundle: KeyBundle | null;
  onBundleChange: (bundle: KeyBundle, message: string) => void;
  onError: (message: string) => void;
}

export function KeyMakerView({ activeBundle, onBundleChange, onError }: KeyMakerViewProps) {
  const [name, setName] = useState('miosign_keys');
  const [mode, setMode] = useState<KeyBundleMode>('role_set');
  const [algorithm, setAlgorithm] = useState<KeyAlgorithm>('EC-P256');
  const [subjectCn, setSubjectCn] = useState('MioSign Local');
  const [validityDays, setValidityDays] = useState(9125);
  const [isGenerating, setIsGenerating] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleGenerate = async () => {
    setIsGenerating(true);
    try {
      const bundle = await generateKeyBundle({
        name: name.trim() || 'miosign_keys',
        mode,
        algorithm,
        subjectCn: subjectCn.trim() || 'MioSign Local',
        validityDays,
      });
      onBundleChange(
        bundle,
        `Clé .key prête sans mot de passe (${bundle.algorithm} · ${bundle.mode === 'role_set' ? '8 rôles' : 'clé unique'}).`,
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Erreur lors de la génération de la clé.');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseKeyBundle(text);
      onBundleChange(parsed, `Fichier .key importé sans mot de passe : ${file.name}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Fichier .key invalide.');
    } finally {
      event.target.value = '';
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Key Maker</h1>
        <p className="mt-1 text-sm text-slate-600">
          Génère ou inspecte un fichier <span className="font-mono text-slate-800">.key</span> réutilisable sans aucun mot de passe, compatible avec le Web Studio et l’application Ubuntu.
        </p>
      </div>

      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">Créer une clé au format .key</h2>
          <span className="text-xs text-slate-500 font-mono">miosign-key-bundle/v1 · sans mot de passe</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Nom du fichier</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="miosign_keys"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Structure</span>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as KeyBundleMode)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            >
              <option value="role_set">Trousseau par rôle (8 clés distinctes recommandé)</option>
              <option value="single">Clé unique partagée</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Algorithme</span>
            <select
              value={algorithm}
              onChange={(e) => setAlgorithm(e.target.value as KeyAlgorithm)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            >
              <option value="EC-P256">EC-P256 (rapide, compatible Android 12–17)</option>
              <option value="RSA-2048">RSA-2048</option>
              <option value="RSA-4096">RSA-4096 (plus long à générer dans le navigateur)</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Common Name (CN)</span>
            <input
              type="text"
              value={subjectCn}
              onChange={(e) => setSubjectCn(e.target.value)}
              placeholder="MioSign Local"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-700">Validité (jours)</span>
            <input
              type="number"
              min={365}
              max={20000}
              value={validityDays}
              onChange={(e) => setValidityDays(Number(e.target.value) || 9125)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
          </label>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".key,.json"
          className="hidden"
          onChange={handleImportFile}
        />

        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <button
            type="button"
            onClick={handleGenerate}
            disabled={isGenerating}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {isGenerating ? 'Génération…' : 'Générer .key'}
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <Upload className="h-4 w-4 text-slate-500" aria-hidden="true" />
            Importer un .key
          </button>

          {activeBundle && (
            <button
              type="button"
              onClick={() => downloadKeyBundle(activeBundle)}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <Download className="h-4 w-4 text-slate-500" aria-hidden="true" />
              Télécharger {activeBundle.name}.key
            </button>
          )}
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <FileKey2 className="h-4 w-4 text-slate-500" aria-hidden="true" />
            Clé active
          </h2>
          {activeBundle && (
            <span className="text-xs font-mono text-slate-500">
              {activeBundle.name}.key · {activeBundle.algorithm} · {activeBundle.mode}
            </span>
          )}
        </div>

        {!activeBundle ? (
          <div className="px-5 py-8 text-sm text-slate-500">
            Aucun fichier <span className="font-mono text-slate-700">.key</span> chargé. Crée-en un ci-dessus ou importe un fichier existant pour l’utiliser directement dans <span className="font-medium text-slate-700">Signer</span>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs font-medium text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-5 py-2.5">Rôle Android</th>
                  <th className="px-5 py-2.5">Empreinte SHA-256 (sans mot de passe)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {TRUST_ROLES.map((role) => (
                  <tr key={role}>
                    <td className="px-5 py-2.5 font-mono font-medium text-slate-900">{role}</td>
                    <td className="px-5 py-2.5 font-mono text-xs text-slate-600 break-all">
                      {activeBundle.keys[role].sha256}
                    </td>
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
