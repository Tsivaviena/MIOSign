import JSZip from 'jszip';
import type { RepoFile, WorkspaceState } from '../types/workspace';
import {
  buildArtCachePy,
  buildBootloopGuardPy,
  buildCliPy,
  buildGuiMainWindowPy,
  buildKeystorePy,
  buildLauncherPy,
  buildMacPermissionsPy,
  buildManifestInspectorPy,
  buildMioSyncPy,
  buildPipelinePy,
  buildPythonTests,
  buildSignerPy,
  buildTrustChainPy,
} from './repoCoreTemplates';
import {
  buildDesktopEntry,
  buildFetchToolsScript,
  buildGithubWorkflowYaml,
  buildJlinkScript,
  buildNfpmYaml,
  buildOfflineDebScript,
  buildPyprojectAndRequirements,
  buildReadme,
  buildWrappers,
} from './repoPackagingTemplates';

export function generateRepositoryFiles(state: WorkspaceState): RepoFile[] {
  const wrappers = buildWrappers();
  const meta = buildPyprojectAndRequirements();

  const workspaceJson = JSON.stringify(
    {
      projectName: state.projectName,
      androidVersion: state.androidVersion,
      apiLevel: state.apiLevel,
      deviceArch: state.deviceArch,
      art: state.art,
      keystore: {
        mode: state.keystore.mode,
        outputMode: state.keystore.outputMode,
        mirrorOutputPath: state.keystore.mirrorOutputPath,
        profileName: state.keystore.profileName,
        keyAlgorithm: state.keystore.keyAlgorithm,
        subjectCn: state.keystore.subjectCn,
        validityDays: state.keystore.validityDays,
        schemes: state.keystore.schemes,
        pageAlign4k: state.keystore.pageAlign4k,
        pageAlign16k: state.keystore.pageAlign16k,
        preservePerRoleKeys: state.keystore.preservePerRoleKeys,
        keepOemUntouched: state.keystore.keepOemUntouched,
        jvmHeapMb: state.keystore.jvmHeapMb,
        workers: state.keystore.workers,
        workOnCopy: state.keystore.workOnCopy,
        backupConfigBeforeSync: state.keystore.backupConfigBeforeSync,
        allowApexResign: state.keystore.allowApexResign,
      },
      partitions: state.partitions.map((p) => ({ name: p.name, fsType: p.fsType })),
      hybridMix: state.hybridMix,
    },
    null,
    2,
  );

  return [
    {
      path: '.github/workflows/build-deb.yml',
      language: 'yaml',
      category: 'ci',
      description: 'Workflow GitHub Actions complet : tests, audit bandit/ruff, jlink JRE, build .deb offline et Release.',
      content: buildGithubWorkflowYaml(),
    },
    {
      path: 'src/__init__.py',
      language: 'python',
      category: 'core',
      description: 'Marqueur de package Python.',
      content: '',
    },
    {
      path: 'src/core/__init__.py',
      language: 'python',
      category: 'core',
      description: 'Marqueur de sous-package core.',
      content: '',
    },
    {
      path: 'src/core/mio_sync.py',
      language: 'python',
      category: 'core',
      description: 'Synchronisation Mio-Kitchen : fs_config, file_contexts échappés (règles regex préservées), size.txt aligné 4 MiB et backups.',
      content: buildMioSyncPy(),
    },
    {
      path: 'src/core/bootloop_guard.py',
      language: 'python',
      category: 'core',
      description: 'Contrôle anti-bootloop pré-exécution (APEX/CAPEX, v2/v3, mac_permissions.xml, cache ART obsolète).',
      content: buildBootloopGuardPy(),
    },
    {
      path: 'src/core/pipeline.py',
      language: 'python',
      category: 'core',
      description: 'Orchestrateur complet : sonde outils, miroir, signature détaillée, mac_permissions.xml, ART/dex2oat, sync Mio-Kitchen et rapport JSON.',
      content: buildPipelinePy(),
    },
    {
      path: 'src/core/signer.py',
      language: 'python',
      category: 'core',
      description: 'Signature APK/JAR sans shell=True, LD_LIBRARY_PATH zipalign scopé (libc++.so), sonde pré-vol, zipalign -P 16 / -p 4 et remplacement atomique.',
      content: buildSignerPy(state),
    },
    {
      path: 'src/core/art_cache.py',
      language: 'python',
      category: 'core',
      description: 'Gestion sûre du cache ART (.odex/.vdex/.art) et régénération hors ligne dex2oat avec repli sécurisé.',
      content: buildArtCachePy(state),
    },
    {
      path: 'src/core/mac_permissions.py',
      language: 'python',
      category: 'core',
      description: 'Mise à jour sécurisée defusedxml de tous les mac_permissions.xml multi-partitions (balises signer & cert).',
      content: buildMacPermissionsPy(),
    },
    {
      path: 'src/core/keystore.py',
      language: 'python',
      category: 'core',
      description: 'Générateur natif de paires .pk8 / .x509.pem via cryptography (sans openssl CLI).',
      content: buildKeystorePy(state),
    },
    {
      path: 'src/core/trust_chain.py',
      language: 'python',
      category: 'core',
      description: 'Moteur graphe de confiance 1-à-1 (rôles, sharedUserId, mac_permissions, otacerts.zip).',
      content: buildTrustChainPy(),
    },
    {
      path: 'src/core/manifest_inspector.py',
      language: 'python',
      category: 'core',
      description: 'Parseur AXML pur Python extrayant package, sharedUserId et permissions signature.',
      content: buildManifestInspectorPy(),
    },
    {
      path: 'src/ui/__init__.py',
      language: 'python',
      category: 'ui',
      description: 'Marqueur de sous-package UI.',
      content: '',
    },
    {
      path: 'src/ui/main_window.py',
      language: 'python',
      category: 'ui',
      description: 'Interface graphique Linux PySide6 complète avec QThread, barre de progression détaillée, compteurs live et export des logs.',
      content: buildGuiMainWindowPy(),
    },
    {
      path: 'src/main.py',
      language: 'python',
      category: 'core',
      description: 'Point d’entrée unique GUI/CLI (--cli) pour un binaire PyInstaller compact.',
      content: buildLauncherPy(),
    },
    {
      path: 'src/cli.py',
      language: 'python',
      category: 'core',
      description: 'Point d’entrée CLI (/usr/bin/rom-resigner) incluant la commande run.',
      content: buildCliPy(),
    },
    {
      path: 'packaging/deb/nfpm.yaml',
      language: 'yaml',
      category: 'packaging',
      description: 'Manifeste .deb autonome compressé xz, sans dépendance apt externe pour installation 100 % hors ligne.',
      content: buildNfpmYaml(),
    },
    {
      path: 'packaging/deb/rom-resigner.desktop',
      language: 'ini',
      category: 'packaging',
      description: 'Raccourci menu des applications Linux.',
      content: buildDesktopEntry(),
    },
    {
      path: 'packaging/deb/rom-resigner-wrapper.sh',
      language: 'bash',
      category: 'packaging',
      description: 'Lanceur CLI installé dans /usr/bin/rom-resigner.',
      content: wrappers.cli,
    },
    {
      path: 'packaging/deb/rom-resigner-gui-wrapper.sh',
      language: 'bash',
      category: 'packaging',
      description: 'Lanceur GUI installé dans /usr/bin/rom-resigner-gui.',
      content: wrappers.gui,
    },
    {
      path: 'packaging/deb/postinst',
      language: 'bash',
      category: 'packaging',
      description: 'Script post-installation rafraîchissant le menu desktop.',
      content: wrappers.postinst,
    },
    {
      path: 'packaging/scripts/build_jre_jlink.sh',
      language: 'bash',
      category: 'packaging',
      description: 'Génère un JRE minimal allégé (4 modules) pour embarquer Java dans le .deb offline.',
      content: buildJlinkScript(),
    },
    {
      path: 'packaging/scripts/fetch_tools.sh',
      language: 'bash',
      category: 'packaging',
      description: 'Prépare apksigner.jar, signapk.jar, zipalign + lib64/libc++.so et smoke-test avant le build.',
      content: buildFetchToolsScript(),
    },
    {
      path: 'packaging/scripts/build_offline_deb.sh',
      language: 'bash',
      category: 'packaging',
      description: 'Assemble le paquet final out/rom-resigner_<ver>_amd64.deb via nfpm.',
      content: buildOfflineDebScript(),
    },
    {
      path: 'tests/test_security_and_mio.py',
      language: 'python',
      category: 'tests',
      description: 'Tests pytest vérifiant l’échappement regex et le nettoyage des oat/ orphelins.',
      content: buildPythonTests(),
    },
    {
      path: 'miosign.config.json',
      language: 'json',
      category: 'docs',
      description: 'Configuration MioSign exportée depuis cet atelier.',
      content: workspaceJson,
    },
    {
      path: 'pyproject.toml',
      language: 'toml',
      category: 'docs',
      description: 'Métadonnées Python, ruff et pytest.',
      content: meta.pyproject,
    },
    {
      path: 'requirements.txt',
      language: 'text',
      category: 'docs',
      description: 'Dépendances Python embarquées par PyInstaller.',
      content: meta.requirements,
    },
    {
      path: 'README.md',
      language: 'markdown',
      category: 'docs',
      description: 'Guide d’utilisation, installation offline .deb et pipeline GitHub Actions.',
      content: buildReadme(state),
    },
  ];
}

export async function downloadRepositoryZip(state: WorkspaceState): Promise<string> {
  const zip = new JSZip();
  const rootFolder = zip.folder('miosign-rom-resigner');
  if (!rootFolder) {
    throw new Error('Impossible de créer l’archive ZIP.');
  }

  const files = generateRepositoryFiles(state);
  for (const file of files) {
    const isExecutable = file.path.endsWith('.sh') || file.path.endsWith('/postinst');
    rootFolder.file(file.path, file.content, {
      unixPermissions: isExecutable ? '755' : '644',
    });
  }

  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const fileName = `miosign-rom-resigner-${state.projectName.toLowerCase().replace(/[^a-z0-9-_]+/g, '-')}.zip`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return fileName;
}
