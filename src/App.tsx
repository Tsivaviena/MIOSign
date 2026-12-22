import { useEffect, useMemo, useState } from 'react';
import {
  Cpu,
  Download,
  FolderSync,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  Menu,
  Play,
  X,
} from 'lucide-react';
import { ArtCacheView } from './components/ArtCacheView';
import { MioKitchenView } from './components/MioKitchenView';
import { OverviewView } from './components/OverviewView';
import { PipelineView } from './components/PipelineView';
import { RepoExportView } from './components/RepoExportView';
import { SigningView } from './components/SigningView';
import { evaluateArtPlan, getAndroidLabel, scanProjectArtElements } from './lib/artCache';
import {
  applyAllBootloopAutoFixes,
  applyBootloopAutoFix,
  auditBootloopRisks,
  type BootloopCheck,
} from './lib/bootloopGuard';
import { synchronizeMioPartition } from './lib/mioSync';
import { executeResignPipeline, type PipelineRunResult } from './lib/pipelineRunner';
import { downloadRepositoryZip, generateRepositoryFiles } from './lib/repoGenerator';
import { DEFAULT_WORKSPACE } from './lib/sampleProject';
import { buildTrustGraph } from './lib/trustGraph';
import type {
  ArtConfig,
  HybridMixConfig,
  KeystoreConfig,
  PartitionName,
  WorkspaceState,
} from './types/workspace';

type NavTab = 'overview' | 'pipeline' | 'mio' | 'art' | 'signing' | 'repo';

const STORAGE_KEY = 'miosign_studio_state_v1';

const NAV_ITEMS: { id: NavTab; label: string; icon: typeof LayoutDashboard }[] = [
  { id: 'overview', label: 'Vue d’ensemble', icon: LayoutDashboard },
  { id: 'pipeline', label: 'Exécution', icon: Play },
  { id: 'mio', label: 'Sync Mio-Kitchen', icon: FolderSync },
  { id: 'art', label: 'Cache ART', icon: Cpu },
  { id: 'signing', label: 'Clés & paquets', icon: KeyRound },
  { id: 'repo', label: 'Dépôt GitHub', icon: GitBranch },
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
        discoveredItems:
          parsed.art.discoveredItems ?? DEFAULT_WORKSPACE.art.discoveredItems,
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
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [lastRun, setLastRun] = useState<PipelineRunResult | null>(null);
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
    setTimeout(() => {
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

  const artPlan = useMemo(
    () => evaluateArtPlan(workspace.art, workspace.packages),
    [workspace.art, workspace.packages],
  );

  const repoFiles = useMemo(() => generateRepositoryFiles(workspace), [workspace]);

  const handleUpdatePartitionRaw = (
    name: PartitionName,
    field: 'fsConfigRaw' | 'fileContextsRaw',
    value: string,
  ) => {
    setWorkspace((prev) => ({
      ...prev,
      partitions: prev.partitions.map((p) => (p.name === name ? { ...p, [field]: value } : p)),
    }));
  };

  const handleApplySyncedConfig = (name: PartitionName) => {
    const sync = syncResults.find((r) => r.partition === name);
    if (!sync) return;
    setWorkspace((prev) => ({
      ...prev,
      partitions: prev.partitions.map((p) =>
        p.name === name
          ? {
              ...p,
              fsConfigRaw: sync.syncedFsConfig,
              fileContextsRaw: sync.syncedFileContexts,
              estimatedSizeBytes: sync.newSizeBytes,
            }
          : p,
      ),
    }));
  };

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
    showNotice('Toutes les partitions Mio-Kitchen ont été synchronisées.', 'success');
  };

  const handleApplyArt = () => {
    setWorkspace((prev) => {
      const nextPackages = prev.packages.map((p) => {
        if (!p.selected || p.kind === 'apex' || p.kind === 'capex') return p;
        if (prev.art.mode === 'purge_safe') {
          return { ...p, oatFiles: [] };
        }
        if (prev.art.mode === 'rebuild_dex2oat' && p.oatFiles.length > 0) {
          const dir = p.relativePath.substring(0, p.relativePath.lastIndexOf('/'));
          const stem = p.relativePath.substring(p.relativePath.lastIndexOf('/') + 1).replace(/\.(apk|jar)$/i, '');
          const oatBase = `${dir}/oat/${prev.art.instructionSet}/${stem}`;
          const files = [`${oatBase}.odex`, `${oatBase}.vdex`];
          if (prev.art.generateArtProfile) files.push(`${oatBase}.art`);
          return { ...p, oatFiles: files };
        }
        return p;
      });

      const nextPartitions = prev.partitions.map((part) => {
        const res = synchronizeMioPartition(
          part,
          prev.art.mode === 'purge_safe' ? prev.packages : nextPackages,
          prev.macSigners,
          prev.art.mode,
          prev.art.instructionSet,
        );
        return {
          ...part,
          fsConfigRaw: res.syncedFsConfig,
          fileContextsRaw: res.syncedFileContexts,
          estimatedSizeBytes: res.newSizeBytes,
        };
      });

      return { ...prev, packages: nextPackages, partitions: nextPartitions };
    });

    showNotice(
      workspace.art.mode === 'purge_safe'
        ? 'Fichiers oat/ obsolètes purgés et retirés de Mio-Kitchen.'
        : 'Cache ART régénéré (planifié) et ré-indexé dans Mio-Kitchen.',
      'success',
    );
  };

  const handleChangeArt = (patch: Partial<ArtConfig>) => {
    setWorkspace((prev) => {
      const nextApi = patch.apiLevel ?? prev.apiLevel;
      const nextArch = patch.instructionSet ?? prev.deviceArch;
      const nextHostDir = patch.hostArtDir ?? prev.art.hostArtDir;
      const discoveredItems =
        patch.apiLevel !== undefined ||
        patch.instructionSet !== undefined ||
        patch.hostArtDir !== undefined
          ? scanProjectArtElements(nextApi, nextArch, prev.packages, nextHostDir)
          : prev.art.discoveredItems;
      return {
        ...prev,
        apiLevel: nextApi,
        androidVersion: getAndroidLabel(nextApi),
        deviceArch: nextArch,
        art: { ...prev.art, ...patch, discoveredItems },
      };
    });
  };

  const handleScanArt = () => {
    setWorkspace((prev) => {
      const discoveredItems = scanProjectArtElements(
        prev.art.apiLevel,
        prev.art.instructionSet,
        prev.packages,
        prev.art.hostArtDir,
      );
      return { ...prev, art: { ...prev.art, discoveredItems } };
    });
    showNotice(
      `Scan ART terminé (${workspace.androidVersion} · API ${workspace.apiLevel}) : éléments mis à jour.`,
      'success',
    );
  };

  const handleChangeKeystore = (patch: Partial<KeystoreConfig>) => {
    setWorkspace((prev) => ({
      ...prev,
      keystore: { ...prev.keystore, ...patch },
    }));
  };

  const handleChangeHybridMix = (patch: Partial<HybridMixConfig>) => {
    setWorkspace((prev) => ({
      ...prev,
      hybridMix: { ...prev.hybridMix, ...patch },
    }));
  };

  const handleUpdateHybridPartition = (name: PartitionName, value: string) => {
    setWorkspace((prev) => ({
      ...prev,
      hybridMix: {
        ...prev.hybridMix,
        partitionSources: {
          ...prev.hybridMix.partitionSources,
          [name]: value,
        },
      },
    }));
  };

  const handleApplyHybridOutput = () => {
    const outPath = workspace.hybridMix.outputProjectPath.trim();
    if (!outPath) {
      showNotice('Renseigne d’abord un dossier de sortie pour le projet hybride.', 'error');
      return;
    }
    setWorkspace((prev) => ({
      ...prev,
      mioProjectPath: outPath,
      keystore: {
        ...prev.keystore,
        mirrorOutputPath: `${outPath}_miosign`,
      },
    }));
    showNotice(`Projet hybride défini comme projet actif : ${outPath}`, 'success');
  };

  const handleTogglePackage = (id: string) => {
    setWorkspace((prev) => ({
      ...prev,
      packages: prev.packages.map((p) => (p.id === id ? { ...p, selected: !p.selected } : p)),
    }));
  };

  const handleToggleAllVisible = (ids: string[], selected: boolean) => {
    const idSet = new Set(ids);
    setWorkspace((prev) => ({
      ...prev,
      packages: prev.packages.map((p) => (idSet.has(p.id) ? { ...p, selected } : p)),
    }));
  };

  const handleRunPipeline = (dryRun: boolean) => {
    setIsRunning(true);
    setActiveTab('pipeline');
    window.setTimeout(() => {
      const result = executeResignPipeline(workspace, { dryRun });
      setLastRun(result);
      if (!dryRun && result.overallStatus !== 'blocked') {
        setWorkspace(result.updatedWorkspace);
      }
      setIsRunning(false);
      if (result.overallStatus === 'blocked') {
        showNotice('Exécution bloquée : corrige les risques critiques de bootloop ci-dessous.', 'error');
      } else if (dryRun) {
        showNotice(`Simulation Dry-Run terminée : ${result.signedCount} paquets vérifiés.`, 'info');
      } else {
        showNotice(
          `Pipeline terminé : ${result.signedCount} paquets resignés, ${result.updatedMacFiles} mac_permissions mis à jour, ${result.syncedPartitions} partitions synchronisées.`,
          'success',
        );
      }
    }, 180);
  };

  const handleFixOne = (action: NonNullable<BootloopCheck['fixAction']>) => {
    setWorkspace((prev) => applyBootloopAutoFix(prev, action));
    showNotice('Correctif anti-bootloop appliqué.', 'success');
  };

  const handleFixAll = () => {
    setWorkspace((prev) => applyAllBootloopAutoFixes(prev));
    showNotice('Tous les correctifs anti-bootloop automatiques ont été appliqués.', 'success');
  };

  const handleResetWorkspace = () => {
    setWorkspace(DEFAULT_WORKSPACE);
    setLastRun(null);
    showNotice('Projet d’exemple réinitialisé.', 'info');
  };

  const handleDownloadReport = () => {
    if (!lastRun) return;
    const payload = {
      executedAt: lastRun.executedAt,
      dryRun: lastRun.dryRun,
      outputMode: lastRun.outputMode,
      targetProjectPath: lastRun.targetProjectPath,
      overallStatus: lastRun.overallStatus,
      newCertFingerprint: lastRun.newCertFingerprint,
      roleFingerprints: lastRun.roleFingerprints,
      signedCount: lastRun.signedCount,
      skippedApexCount: lastRun.skippedApexCount,
      skippedOemCount: lastRun.skippedOemCount,
      updatedMacFiles: lastRun.updatedMacFiles,
      purgedOatCount: lastRun.purgedOatCount,
      rebuiltOatCount: lastRun.rebuiltOatCount,
      syncedPartitions: lastRun.syncedPartitions,
      auditAfter: lastRun.auditAfter,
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
    setTimeout(() => URL.revokeObjectURL(url), 1000);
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

  const currentNavLabel = NAV_ITEMS.find((n) => n.id === activeTab)?.label ?? 'Vue d’ensemble';

  const selectTab = (tab: NavTab) => {
    setActiveTab(tab);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen flex bg-[#f6f7f9] text-slate-900">
      {/* Desktop sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-60 lg:shrink-0 border-r border-slate-200 bg-white">
        <div className="h-16 px-5 flex items-center border-b border-slate-200">
          <span className="text-base font-semibold tracking-tight text-slate-900 whitespace-nowrap">
            MioSign Studio
          </span>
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
                className={`w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {item.label}
                </span>
                {item.id === 'pipeline' && bootloopAudit.blockerCount > 0 && (
                  <span className="text-xs font-mono text-red-700 tabular-nums">
                    {bootloopAudit.blockerCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 text-xs text-slate-500 space-y-1">
          <p className="font-medium text-slate-700 truncate">{workspace.projectName}</p>
          <p className="font-mono">
            API {workspace.apiLevel} · {workspace.deviceArch}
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

        <main className="flex-1 w-full max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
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

          {activeTab === 'overview' && (
            <OverviewView
              workspace={workspace}
              syncResults={syncResults}
              artPlan={artPlan}
              onNavigate={selectTab}
            />
          )}

          {activeTab === 'pipeline' && (
            <PipelineView
              audit={bootloopAudit}
              lastRun={lastRun}
              outputMode={workspace.keystore.outputMode}
              targetProjectPath={
                workspace.keystore.outputMode === 'mirror'
                  ? workspace.keystore.mirrorOutputPath.trim() ||
                    `${workspace.mioProjectPath}_miosign`
                  : workspace.mioProjectPath
              }
              isRunning={isRunning}
              onRunDry={() => handleRunPipeline(true)}
              onRunExecute={() => handleRunPipeline(false)}
              onFixOne={handleFixOne}
              onFixAll={handleFixAll}
              onResetWorkspace={handleResetWorkspace}
              onDownloadReport={handleDownloadReport}
            />
          )}

          {activeTab === 'mio' && (
            <MioKitchenView
              partitions={workspace.partitions}
              syncResults={syncResults}
              mioProjectPath={workspace.mioProjectPath}
              hybridMix={workspace.hybridMix}
              onUpdateProjectPath={(mioProjectPath) =>
                setWorkspace((prev) => ({ ...prev, mioProjectPath }))
              }
              onChangeHybridMix={handleChangeHybridMix}
              onUpdateHybridPartition={handleUpdateHybridPartition}
              onApplyHybridOutput={handleApplyHybridOutput}
              onUpdatePartitionRaw={handleUpdatePartitionRaw}
              onApplySyncedConfig={handleApplySyncedConfig}
              onApplyAllSynced={handleApplyAllSynced}
            />
          )}

          {activeTab === 'art' && (
            <ArtCacheView
              art={workspace.art}
              packages={workspace.packages}
              artPlan={artPlan}
              onChangeArt={handleChangeArt}
              onScanArt={handleScanArt}
              onApplyArt={handleApplyArt}
            />
          )}

          {activeTab === 'signing' && (
            <SigningView
              keystore={workspace.keystore}
              packages={workspace.packages}
              trustGraph={trustGraph}
              onChangeKeystore={handleChangeKeystore}
              onTogglePackage={handleTogglePackage}
              onToggleAllVisible={handleToggleAllVisible}
              onLaunchPipeline={() => handleRunPipeline(false)}
            />
          )}

          {activeTab === 'repo' && (
            <RepoExportView
              files={repoFiles}
              isExporting={isExporting}
              onDownloadZip={handleDownloadZip}
            />
          )}
        </main>
      </div>
    </div>
  );
}
