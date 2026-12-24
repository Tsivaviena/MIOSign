import { useEffect, useMemo, useState } from 'react';
import {
  Cpu,
  Download,
  Home,
  KeyRound,
  Menu,
  ShieldCheck,
  X,
} from 'lucide-react';
import { ArtView } from './components/ArtView';
import { HomeView, type ScannedFolderSummary } from './components/HomeView';
import { KeyMakerView } from './components/KeyMakerView';
import { SignerView, type SignerKeyChoice } from './components/SignerView';
import { scanProjectArtElements } from './lib/artCache';
import {
  applyAllBootloopAutoFixes,
  applyBootloopAutoFix,
  auditBootloopRisks,
  type BootloopCheck,
} from './lib/bootloopGuard';
import type { KeyBundle } from './lib/keyBundle';
import { synchronizeMioPartition } from './lib/mioSync';
import { executeResignPipeline, type PipelineRunResult } from './lib/pipelineRunner';
import { downloadRepositoryZip } from './lib/repoGenerator';
import { DEFAULT_WORKSPACE } from './lib/sampleProject';
import { buildTrustGraph } from './lib/trustGraph';
import type { ArtMode, KeystoreConfig, WorkspaceState } from './types/workspace';

type NavTab = 'home' | 'keymaker' | 'signer' | 'art';

const STORAGE_KEY = 'miosign_studio_state_v1';

const NAV_ITEMS: { id: NavTab; label: string; icon: typeof Home }[] = [
  { id: 'home', label: 'Accueil', icon: Home },
  { id: 'keymaker', label: 'Key Maker', icon: KeyRound },
  { id: 'signer', label: 'Signer', icon: ShieldCheck },
  { id: 'art', label: 'Cache ART', icon: Cpu },
];

function loadInitialWorkspace(): WorkspaceState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_WORKSPACE;
    const parsed = JSON.parse(raw) as Partial<WorkspaceState>;
    if (!parsed.partitions || !parsed.packages || !parsed.art || !parsed.keystore) {
      return DEFAULT_WORKSPACE;
    }
    return {
      ...DEFAULT_WORKSPACE,
      ...parsed,
      art: {
        ...DEFAULT_WORKSPACE.art,
        ...parsed.art,
        discoveredItems: parsed.art.discoveredItems ?? DEFAULT_WORKSPACE.art.discoveredItems,
      },
      keystore: {
        ...DEFAULT_WORKSPACE.keystore,
        ...parsed.keystore,
      },
      hybridMix: {
        ...DEFAULT_WORKSPACE.hybridMix,
        ...parsed.hybridMix,
        partitionSources: {
          ...DEFAULT_WORKSPACE.hybridMix.partitionSources,
          ...parsed.hybridMix?.partitionSources,
        },
      },
    };
  } catch {
    return DEFAULT_WORKSPACE;
  }
}

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceState>(loadInitialWorkspace);
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [verifiedAt, setVerifiedAt] = useState<string | null>(null);
  const [folderScan, setFolderScan] = useState<ScannedFolderSummary | null>(null);
  const [activeBundle, setActiveBundle] = useState<KeyBundle | null>(null);
  const [keyChoice, setKeyChoice] = useState<SignerKeyChoice>('import_key');
  const [artProjectPath, setArtProjectPath] = useState<string>(
    () =>
      workspace.keystore.mirrorOutputPath.trim() ||
      `${workspace.mioProjectPath}_miosign`,
  );
  const [lastRun, setLastRun] = useState<PipelineRunResult | null>(null);
  const [lastArtLog, setLastArtLog] = useState<string[]>([]);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(workspace));
    } catch {
      // ignore storage quota failures
    }
  }, [workspace]);

  const showNotice = (text: string, tone: 'info' | 'success' | 'error' = 'info') => {
    setNotice({ tone, text });
    window.setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  };

  const syncResults = useMemo(
    () =>
      workspace.partitions.map((partition) =>
        synchronizeMioPartition(
          partition,
          workspace.packages,
          workspace.macSigners,
          workspace.art.mode,
          workspace.art.instructionSet,
        ),
      ),
    [workspace.partitions, workspace.packages, workspace.macSigners, workspace.art.mode, workspace.art.instructionSet],
  );

  const bootloopAudit = useMemo(() => auditBootloopRisks(workspace), [workspace]);
  const trustGraph = useMemo(() => buildTrustGraph(workspace), [workspace]);

  const oatFilesCount = useMemo(
    () => workspace.packages.reduce((acc, pkg) => acc + pkg.oatFiles.length, 0),
    [workspace.packages],
  );

  const handleApplyAllSynced = () => {
    setWorkspace((prev) => ({
      ...prev,
      partitions: prev.partitions.map((p) => {
        const sync = syncResults.find((r) => r.partition === p.name);
        if (!sync) return p;
        return {
          ...p,
          fsConfigRaw: sync.syncedFsConfig,
          fileContextsRaw: sync.syncedFileContexts,
          estimatedSizeBytes: sync.newSizeBytes,
        };
      }),
    }));
    showNotice('Partitions Mio-Kitchen synchronisées.', 'success');
  };

  const handlePickFolder = (scan: ScannedFolderSummary) => {
    setFolderScan(scan);
    setVerifiedAt(null);
    const nextPath = `/${scan.folderName}`;
    setWorkspace((prev) => ({
      ...prev,
      projectName: scan.folderName,
      mioProjectPath: nextPath,
      keystore: {
        ...prev.keystore,
        mirrorOutputPath: `${nextPath}_miosign`,
      },
    }));
    setArtProjectPath(`${nextPath}_miosign`);
    showNotice(
      `Projet chargé : ${scan.folderName} (${scan.partitions.length} partition(s) détectée(s)).`,
      'success',
    );
  };

  const handleVerify = () => {
    const now = new Date().toLocaleTimeString('fr-FR', { hour12: false });
    setVerifiedAt(now);
    showNotice(
      `VERIFY terminé : ${trustGraph.clusters.length} groupe(s) de clés · ${bootloopAudit.blockerCount} conflit(s) bloquant(s).`,
      bootloopAudit.blockerCount > 0 ? 'error' : 'success',
    );
  };

  const handleBundleChange = (bundle: KeyBundle, message: string) => {
    setActiveBundle(bundle);
    setKeyChoice('import_key');
    showNotice(message, 'success');
  };

  const handleChangeKeystore = (patch: Partial<KeystoreConfig>) => {
    setWorkspace((prev) => ({
      ...prev,
      keystore: { ...prev.keystore, ...patch },
    }));
  };

  const handleChangeArtMode = (mode: ArtMode) => {
    setWorkspace((prev) => ({
      ...prev,
      art: { ...prev.art, mode },
    }));
  };

  const handleFixOne = (action: NonNullable<BootloopCheck['fixAction']>) => {
    setWorkspace((prev) => applyBootloopAutoFix(prev, action));
    showNotice('Correctif anti-bootloop appliqué.', 'success');
  };

  const handleFixAll = () => {
    setWorkspace((prev) => applyAllBootloopAutoFixes(prev));
    showNotice('Tous les correctifs anti-bootloop automatiques ont été appliqués.', 'success');
  };

  const handleRunPipeline = (dryRun: boolean) => {
    setIsRunning(true);
    window.setTimeout(() => {
      const result = executeResignPipeline(workspace, { dryRun });
      const keyLabel =
        keyChoice === 'random'
          ? 'Clés aléatoires éphémères (non sauvegardées)'
          : keyChoice === 'generate_new'
          ? 'Nouveau trousseau par rôle (.key généré)'
          : activeBundle
          ? `Fichier .key importé : ${activeBundle.name}.key (${activeBundle.algorithm}, sans mot de passe)`
          : 'Trousseau par défaut (aucun .key importé)';
      result.logs.unshift(`[CLÉ] ${keyLabel}`);
      result.logs.push('[AVB] vbmeta.img et boot.img laissés strictement intacts.');

      setLastRun(result);
      if (!dryRun && result.overallStatus !== 'blocked') {
        const refreshedArt = scanProjectArtElements(
          result.updatedWorkspace.art.apiLevel,
          result.updatedWorkspace.art.instructionSet,
          result.updatedWorkspace.packages,
          result.updatedWorkspace.art.hostArtDir,
        );
        setWorkspace({
          ...result.updatedWorkspace,
          art: { ...result.updatedWorkspace.art, discoveredItems: refreshedArt },
        });
        setArtProjectPath(result.targetProjectPath);
      }
      setIsRunning(false);

      if (result.overallStatus === 'blocked') {
        showNotice('Exécution bloquée : corrige les risques critiques ci-dessus.', 'error');
      } else if (dryRun) {
        showNotice(`Simulation terminée : ${result.signedCount} paquets vérifiés.`, 'info');
      } else {
        showNotice(
          `Signature terminée : ${result.signedCount} paquets · Cache ART prêt sur ${result.targetProjectPath}`,
          'success',
        );
      }
    }, 160);
  };

  const handleDownloadReport = () => {
    if (!lastRun) return;
    const payload = {
      executedAt: lastRun.executedAt,
      dryRun: lastRun.dryRun,
      outputMode: lastRun.outputMode,
      targetProjectPath: lastRun.targetProjectPath,
      overallStatus: lastRun.overallStatus,
      signedCount: lastRun.signedCount,
      skippedApexCount: lastRun.skippedApexCount,
      skippedOemCount: lastRun.skippedOemCount,
      updatedMacFiles: lastRun.updatedMacFiles,
      purgedOatCount: lastRun.purgedOatCount,
      rebuiltOatCount: lastRun.rebuiltOatCount,
      syncedPartitions: lastRun.syncedPartitions,
      logs: lastRun.logs,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `miosign-report-${workspace.projectName.toLowerCase()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleScanArt = () => {
    setWorkspace((prev) => ({
      ...prev,
      art: {
        ...prev.art,
        discoveredItems: scanProjectArtElements(
          prev.art.apiLevel,
          prev.art.instructionSet,
          prev.packages,
          prev.art.hostArtDir,
        ),
      },
    }));
    setLastArtLog([
      `[SCAN] Projet cible : ${artProjectPath || workspace.mioProjectPath}`,
      `[DETECT] Sources vérifiées : dossier perso (${workspace.art.hostArtDir}), MIOSIGN_DEX2OAT, PATH, /opt, projet et com.android.art.capex`,
      `[SCAN] API ${workspace.art.apiLevel} · ${workspace.art.instructionSet} · ${oatFilesCount} artefact(s) oat/ détecté(s).`,
    ]);
    showNotice('Scan ART terminé.', 'success');
  };

  const handleRunArtMaintenance = (action: 'purge' | 'rebuild', includeBootImages: boolean) => {
    const target = artProjectPath.trim() || workspace.mioProjectPath;
    const affected = workspace.packages.reduce((sum, p) => {
      if (p.kind === 'apex' || p.kind === 'capex') return sum;
      if (action === 'purge') return sum + p.oatFiles.length;
      return sum + (workspace.art.generateArtProfile ? 3 : 2);
    }, 0);

    setWorkspace((prev) => {
      const nextPackages = prev.packages.map((p) => {
        if (p.kind === 'apex' || p.kind === 'capex') return p;
        if (action === 'purge') {
          return { ...p, oatFiles: [] };
        }
        const dir = p.relativePath.substring(0, p.relativePath.lastIndexOf('/'));
        const stem = p.relativePath.substring(p.relativePath.lastIndexOf('/') + 1).replace(/\.(apk|jar)$/i, '');
        const oatBase = `${dir}/oat/${prev.art.instructionSet}/${stem}`;
        const files = [`${oatBase}.odex`, `${oatBase}.vdex`];
        if (prev.art.generateArtProfile) files.push(`${oatBase}.art`);
        return { ...p, oatFiles: files };
      });

      const artMode: ArtMode = action === 'purge' ? 'purge_safe' : 'rebuild_dex2oat';
      const nextPartitions = prev.partitions.map((part) => {
        const res = synchronizeMioPartition(
          part,
          action === 'purge' ? prev.packages : nextPackages,
          prev.macSigners,
          artMode,
          prev.art.instructionSet,
        );
        return {
          ...part,
          fsConfigRaw: res.syncedFsConfig,
          fileContextsRaw: res.syncedFileContexts,
          estimatedSizeBytes: res.newSizeBytes,
        };
      });

      return {
        ...prev,
        art: {
          ...prev.art,
          mode: artMode,
          discoveredItems: scanProjectArtElements(
            prev.art.apiLevel,
            prev.art.instructionSet,
            nextPackages,
            prev.art.hostArtDir,
          ),
        },
        packages: nextPackages,
        partitions: nextPartitions,
      };
    });

    if (action === 'purge') {
      setLastArtLog([
        `[PURGE] Cible (sur place) : ${target}`,
        `[PURGE] ${affected} artefact(s) .odex/.vdex/.art supprimé(s)${includeBootImages ? ' + boot-*.{art,oat,vdex} inclus' : ''}.`,
        '[SYNC] fs_config, file_contexts et size.txt mis à jour pour Mio-Kitchen.',
      ]);
      showNotice('Caches ART supprimés et projet Mio-Kitchen synchronisé.', 'success');
    } else {
      setLastArtLog([
        `[REBUILD] Cible (sur place) : ${target}`,
        `[DETECT] Recherche multi-sources rapide : ${workspace.art.hostArtDir}, MIOSIGN_DEX2OAT, PATH, /opt, projet et com.android.art.capex`,
        `[PROBE] Pré-test exécutable + extraction APEX lecture seule (si qemu-aarch64 présent) avant compilation`,
        `[REBUILD] ${affected} artefact(s) oat/ planifié(s) via dex2oat (${workspace.art.compilerFilter}) avec validation ELF/vdex atomique.`,
        '[NOTE] Si aucun dex2oat exécutable ne passe le pré-test, MioSign bascule automatiquement en purge_safe (zéro bootloop).',
      ]);
      showNotice('Régénération ART planifiée et ré-indexée dans Mio-Kitchen.', 'success');
    }
  };

  const handleDownloadZip = async () => {
    setIsExporting(true);
    try {
      const fileName = await downloadRepositoryZip(workspace);
      showNotice(`Archive téléchargée : ${fileName}`, 'success');
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Erreur lors de la création du ZIP.', 'error');
    } finally {
      setIsExporting(false);
    }
  };

  const currentNavLabel = NAV_ITEMS.find((n) => n.id === activeTab)?.label ?? 'Accueil';
  const selectTab = (tab: NavTab) => {
    setActiveTab(tab);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen flex bg-[#f6f7f9] text-slate-900">
      {/* Desktop sidebar — strictly 4 tabs */}
      <aside className="hidden lg:flex lg:flex-col lg:w-56 lg:shrink-0 border-r border-slate-200 bg-white">
        <div className="h-16 px-5 flex flex-col justify-center border-b border-slate-200">
          <span className="text-base font-semibold tracking-tight text-slate-900 whitespace-nowrap">
            MioSign Studio
          </span>
          <span className="text-[11px] text-slate-500">ROM Resigner · sans vbmeta</span>
        </div>

        <nav aria-label="Navigation principale" className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectTab(item.id)}
                className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 text-xs text-slate-500 space-y-1">
          <p className="font-medium text-slate-700 truncate">
            {folderScan ? folderScan.folderName : workspace.projectName}
          </p>
          <p className="font-mono">
            {activeBundle ? `${activeBundle.name}.key` : 'Aucune clé .key'}
          </p>
        </div>
      </aside>

      {/* Mobile drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-900/30" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative z-50 w-64 max-w-[80vw] bg-white h-full border-r border-slate-200 flex flex-col">
            <div className="h-16 px-4 flex items-center justify-between border-b border-slate-200">
              <span className="text-base font-semibold text-slate-900">MioSign Studio</span>
              <button
                type="button"
                aria-label="Fermer le menu"
                onClick={() => setMobileMenuOpen(false)}
                className="p-2 rounded-lg text-slate-600 hover:bg-slate-100"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
            <nav aria-label="Navigation mobile" className="p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => selectTab(item.id)}
                    className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium ${
                      active ? 'bg-blue-50 text-blue-800' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main workspace */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-16 border-b border-slate-200 bg-white px-4 sm:px-6 flex items-center justify-between gap-4 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Ouvrir le menu"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 rounded-lg text-slate-600 hover:bg-slate-100 shrink-0"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>
            <div className="text-sm text-slate-500 truncate">
              <span className="font-medium text-slate-900">MioSign</span>
              <span className="mx-2 text-slate-300" aria-hidden="true">/</span>
              <span>{currentNavLabel}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={handleDownloadZip}
            disabled={isExporting}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-3.5 sm:px-4 py-2 text-xs sm:text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>{isExporting ? 'Export…' : 'Exporter .zip'}</span>
          </button>
        </header>

        <main className="flex-1 w-full max-w-[1200px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
          {notice && (
            <div
              role="status"
              className={`mb-5 rounded-lg border px-4 py-2.5 text-sm ${
                notice.tone === 'error'
                  ? 'border-red-200 bg-red-50 text-red-900'
                  : notice.tone === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-blue-200 bg-blue-50 text-blue-900'
              }`}
            >
              {notice.text}
            </div>
          )}

          {activeTab === 'home' && (
            <HomeView
              projectName={workspace.projectName}
              mioProjectPath={workspace.mioProjectPath}
              partitions={workspace.partitions}
              packages={workspace.packages}
              syncResults={syncResults}
              trustGraph={trustGraph}
              audit={bootloopAudit}
              macSignersCount={new Set(workspace.macSigners.map((m) => m.filePath)).size}
              verifiedAt={verifiedAt}
              folderScan={folderScan}
              onChangeProjectPath={(mioProjectPath) =>
                setWorkspace((prev) => ({ ...prev, mioProjectPath }))
              }
              onPickFolder={handlePickFolder}
              onSyncAll={handleApplyAllSynced}
              onVerify={handleVerify}
            />
          )}

          {activeTab === 'keymaker' && (
            <KeyMakerView
              activeBundle={activeBundle}
              onBundleChange={handleBundleChange}
              onError={(msg) => showNotice(msg, 'error')}
            />
          )}

          {activeTab === 'signer' && (
            <SignerView
              mioProjectPath={workspace.mioProjectPath}
              keystore={workspace.keystore}
              artMode={workspace.art.mode}
              audit={bootloopAudit}
              keyChoice={keyChoice}
              activeBundle={activeBundle}
              lastRun={lastRun}
              isRunning={isRunning}
              onChangeKeyChoice={setKeyChoice}
              onImportBundle={(bundle, label) =>
                handleBundleChange(bundle, `Fichier .key prêt sans mot de passe : ${label}`)
              }
              onError={(msg) => showNotice(msg, 'error')}
              onChangeKeystore={handleChangeKeystore}
              onChangeArtMode={handleChangeArtMode}
              onFixAll={handleFixAll}
              onFixOne={handleFixOne}
              onRunPipeline={handleRunPipeline}
              onDownloadReport={handleDownloadReport}
            />
          )}

          {activeTab === 'art' && (
            <ArtView
              artProjectPath={artProjectPath}
              art={workspace.art}
              oatFilesCount={oatFilesCount}
              lastArtLog={lastArtLog}
              onChangeArtProjectPath={setArtProjectPath}
              onChangeHostArtDir={(hostArtDir) =>
                setWorkspace((prev) => ({
                  ...prev,
                  art: { ...prev.art, hostArtDir },
                }))
              }
              onScanArt={handleScanArt}
              onRunMaintenance={handleRunArtMaintenance}
            />
          )}
        </main>
      </div>
    </div>
  );
}
