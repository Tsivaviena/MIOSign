import type { WorkspaceState } from '../types/workspace';

export function buildGithubWorkflowYaml(): string {
  return `name: Build Offline DEB Package

on:
  push:
    branches: [main, master]
    tags: ["v*"]
  pull_request:
  workflow_dispatch:

permissions:
  contents: write

jobs:
  test:
    runs-on: ubuntu-22.04
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
      - name: Installer dépendances de test & audit
        run: |
          python -m pip install --upgrade pip
          pip install -r requirements.txt pytest ruff bandit
      - name: Lint & audit sécurité (zéro shell=True / bash -c)
        run: |
          ruff check --output-format=concise src tests
          bandit -r src -ll
      - name: Tests unitaires
        run: pytest -v

  build-deb:
    needs: test
    runs-on: ubuntu-22.04
    strategy:
      matrix:
        arch: [amd64]
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"

      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "17"

      - name: Installer nfpm & outils système de build
        run: |
          sudo apt-get update
          sudo apt-get install -y --no-install-recommends binutils patchelf unzip curl jq libxcb-cursor0
          curl -fsSL https://github.com/goreleaser/nfpm/releases/download/v2.41.1/nfpm_2.41.1_Linux_x86_64.tar.gz \\
            | sudo tar -xz -C /usr/local/bin nfpm

      - name: Générer le JRE minimal autonome (jlink ~45 Mo)
        run: bash packaging/scripts/build_jre_jlink.sh dist_stage/runtime/jre

      - name: Récupérer les outils Android (Build-Tools 35.0.0 + vendor_tools/)
        run: bash packaging/scripts/fetch_tools.sh dist_stage/tools

      - name: Compiler les binaires autonomes PyInstaller (CLI + GUI)
        run: |
          python -m pip install --upgrade pip
          pip install -r requirements.txt pyinstaller
          pyinstaller --noconfirm --onedir --paths . --name rom-resigner-gui --windowed src/ui/main_window.py
          pyinstaller --noconfirm --onedir --paths . --name rom-resigner src/cli.py
          ./dist/rom-resigner/rom-resigner --help
          mkdir -p dist_stage/app
          cp -r dist/rom-resigner-gui dist_stage/app/gui
          cp -r dist/rom-resigner dist_stage/app/cli

      - name: Construire le paquet .deb 100% offline
        env:
          VERSION: \${{ github.ref_name }}
        run: bash packaging/scripts/build_offline_deb.sh "\${VERSION#v}"

      - name: Vérifier le paquet .deb et générer SHA-256
        run: |
          ls -lh out/*.deb
          dpkg-deb -I out/*.deb
          (cd out && sha256sum *.deb > SHA256SUMS.txt)

      - name: Upload artifact
        uses: actions/upload-artifact@v4
        with:
          name: miosign-offline-deb-\${{ matrix.arch }}
          path: out/*

      - name: Publier GitHub Release (tags v*)
        if: startsWith(github.ref, 'refs/tags/v')
        uses: softprops/action-gh-release@v2
        with:
          files: out/*
`;
}

export function buildNfpmYaml(): string {
  return `name: rom-resigner
arch: amd64
platform: linux
version: \${VERSION}
section: devel
priority: optional
maintainer: "MioSign Contributors <dev@example.invalid>"
description: |
  Resignature Android ROM durcie, synchronisée Mio-Kitchen (fs_config, file_contexts, size.txt)
  avec gestion du cache ART/dex2oat. Installation 100% hors ligne sans téléchargement supplémentaire.
# Volontairement zéro dépendance apt hors bibliothèques système de base Desktop Linux
# afin que "sudo dpkg -i rom-resigner_*.deb" fonctionne sans Internet.
depends:
  - libc6
# Dépendances bureau Linux recommandées (si absent hors ligne, utiliser un environnement Desktop standard)
recommends:
  - libxcb-cursor0
  - libxkbcommon0
  - libgl1
  - libdbus-1-3
  - libfontconfig1
contents:
  - src: ./dist_stage
    dst: /opt/rom-resigner
    type: tree
  - src: packaging/deb/rom-resigner-wrapper.sh
    dst: /usr/bin/rom-resigner
    file_info:
      mode: 0755
  - src: packaging/deb/rom-resigner-gui-wrapper.sh
    dst: /usr/bin/rom-resigner-gui
    file_info:
      mode: 0755
  - src: packaging/deb/rom-resigner.desktop
    dst: /usr/share/applications/rom-resigner.desktop
    file_info:
      mode: 0644
scripts:
  postinstall: packaging/deb/postinst
`;
}

export function buildJlinkScript(): string {
  return `#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="\${1:-dist_stage/runtime/jre}"
rm -rf "\${OUT_DIR}"
mkdir -p "$(dirname "\${OUT_DIR}")"

JAVA_VER="$(java -version 2>&1 | head -n 1 | sed -E 's/.*"([0-9]+).*/\\1/' || echo 17)"
COMPRESS_FLAG="--compress=2"
if [ "\${JAVA_VER}" -ge 21 ] 2>/dev/null; then
  COMPRESS_FLAG="--compress=zip-6"
fi

jlink \\
  --add-modules java.base,java.logging,java.security.jgss,jdk.crypto.ec,java.xml,jdk.zipfs \\
  --strip-debug \\
  --no-man-pages \\
  --no-header-files \\
  "\${COMPRESS_FLAG}" \\
  --output "\${OUT_DIR}"

du -sh "\${OUT_DIR}"
`;
}

export function buildFetchToolsScript(): string {
  return `#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="\${1:-dist_stage/tools}"
VENDOR_DIR="\${VENDOR_TOOLS_DIR:-vendor_tools}"
BUILD_TOOLS_URL="\${ANDROID_BUILD_TOOLS_URL:-https://dl.google.com/android/repository/build-tools_r35_linux.zip}"
mkdir -p "\${OUT_DIR}/lib"

# 1. Copier les outils locaux fournis dans vendor_tools/ (ex: signapk.jar, libconscrypt_openjdk_jni.so)
if [ -d "\${VENDOR_DIR}" ]; then
  echo "Copie des outils locaux depuis \${VENDOR_DIR}/"
  cp -rn "\${VENDOR_DIR}/." "\${OUT_DIR}/" || true
fi

# 2. Télécharger Android Build-Tools (apksigner.jar + zipalign) si absents
if [ ! -f "\${OUT_DIR}/apksigner.jar" ] || [ ! -f "\${OUT_DIR}/zipalign" ]; then
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "\${TMP_DIR}"' EXIT
  echo "Téléchargement Android Build-Tools : \${BUILD_TOOLS_URL}"
  curl -fsSL "\${BUILD_TOOLS_URL}" -o "\${TMP_DIR}/build-tools.zip"
  unzip -q "\${TMP_DIR}/build-tools.zip" -d "\${TMP_DIR}/bt"
  BT_ROOT="$(find "\${TMP_DIR}/bt" -maxdepth 2 -name zipalign -printf '%h\\n' | head -n 1)"
  if [ -z "\${BT_ROOT}" ]; then
    echo "ERREUR : archive Android Build-Tools invalide (zipalign introuvable)." >&2
    exit 1
  fi
  cp -f "\${BT_ROOT}/zipalign" "\${OUT_DIR}/zipalign"
  chmod 755 "\${OUT_DIR}/zipalign"
  cp -f "\${BT_ROOT}/lib/apksigner.jar" "\${OUT_DIR}/apksigner.jar"
  if [ -d "\${BT_ROOT}/lib64" ]; then
    cp -f "\${BT_ROOT}/lib64/"* "\${OUT_DIR}/lib/" 2>/dev/null || true
  fi
fi

# 3. Vérification stricte de présence des binaires requis
missing=0
for required in apksigner.jar zipalign; do
  if [ ! -s "\${OUT_DIR}/\${required}" ]; then
    echo "ERREUR : outil manquant \${OUT_DIR}/\${required}" >&2
    missing=1
  fi
done
if [ "\${missing}" -ne 0 ]; then
  exit 1
fi

if [ ! -s "\${OUT_DIR}/signapk.jar" ]; then
  echo "NOTE : signapk.jar non fourni dans vendor_tools/ (requis uniquement pour signer les .jar système déjà signés)."
  cat <<'EOF' > "\${OUT_DIR}/OPTIONAL_SIGNAPK.txt"
Pour signer aussi des archives .jar déjà signées ou des ZIP OTA, placez avant le build :
- vendor_tools/signapk.jar
- vendor_tools/lib/libconscrypt_openjdk_jni.so
EOF
fi

ls -lh "\${OUT_DIR}"
`;
}

export function buildOfflineDebScript(): string {
  return `#!/usr/bin/env bash
set -euo pipefail

RAW_VER="\${1:-1.0.0}"
# Normalise un nom de branche en version Debian valide (ex: main -> 1.0.0)
if [[ ! "\${RAW_VER}" =~ ^[0-9]+\\.[0-9]+ ]]; then
  VERSION="1.0.0"
else
  VERSION="\${RAW_VER}"
fi

export VERSION
mkdir -p out
nfpm package --config packaging/deb/nfpm.yaml --packager deb --target "out/rom-resigner_\${VERSION}_amd64.deb"
`;
}

export function buildDesktopEntry(): string {
  return `[Desktop Entry]
Type=Application
Name=MioSign ROM Resigner
Comment=Resignature Android ROM, Sync Mio-Kitchen & Cache ART
Exec=/usr/bin/rom-resigner-gui
Terminal=false
Categories=Development;Utility;
`;
}

export function buildWrappers(): { cli: string; gui: string; postinst: string } {
  return {
    cli: `#!/usr/bin/env bash\nexec /opt/rom-resigner/app/cli/rom-resigner "$@"\n`,
    gui: `#!/usr/bin/env bash\nmkdir -p "\${HOME}/.cache/miosign"\nexec /opt/rom-resigner/app/gui/rom-resigner-gui "$@" >> "\${HOME}/.cache/miosign/gui.log" 2>&1\n`,
    postinst: `#!/usr/bin/env bash\nset -e\ncommand -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true\n`,
  };
}

export function buildPyprojectAndRequirements(): { pyproject: string; requirements: string } {
  return {
    pyproject: `[project]
name = "miosign-rom-resigner"
version = "1.0.0"
requires-python = ">=3.11"
description = "Resignature Android ROM durcie, synchronisée Mio-Kitchen et gestion ART/dex2oat"

[tool.ruff]
line-length = 110
target-version = "py311"

[tool.ruff.lint]
select = ["E4", "E7", "E9", "F"]
ignore = ["E501"]

[tool.pytest.ini_options]
pythonpath = ["."]
testpaths = ["tests"]
`,
    requirements: `PySide6>=6.7.0
cryptography>=43.0.0
defusedxml>=0.7.1
`,
  };
}

export function buildReadme(state: WorkspaceState): string {
  return `# MioSign — Linux ROM Resigner (Android 12–17 · Miroir Mio-Kitchen · ART/dex2oat)

Refonte sécurisée et autonome de \`ROM_resigner\` avec interface graphique Linux (PySide6), **création de projet miroir complet Mio-Kitchen**, **chaîne de confiance par rôle** et **scanner/régénération ART (.odex / .vdex / .art)**, compilée en \`.deb\` **100 % hors ligne** via GitHub Actions.

## Corrections majeures vs \`erfanoabdi/ROM_resigner\`
- Zéro \`bash -c\` / \`shell=True\` : remplacement de \`7z\` et \`openssl\` CLI par \`zipfile\` et \`cryptography\`.
- Répertoires temporaires isolés (\`tempfile.TemporaryDirectory()\`) compatibles avec une installation \`/opt/\`.
- **Android 15/16/17** : alignement \`zipalign -p -P 16 -f 4\` (pages mémoire 16 Ko, repli auto sur \`-p -f 4\`) et support \`v2/v3/v3.1\`.
- **Chaîne de confiance par rôle** (\`src/core/trust_chain.py\`) : chaque rôle (\`platform\`, \`shared\`, \`media\`, \`networkstack\`, \`bluetooth\`, \`nfc\`, \`sdk_sandbox\`, \`releasekey\`) conserve sa propre clé et son mapping 1-à-1 dans \`*_mac_permissions.xml\`. Les apps OEM/tiers restent intactes par défaut.
- Parsing XML durci (\`defusedxml\`) sur **toutes** les partitions (\`system\`, \`system_ext\`, \`product\`, \`vendor\`, \`odm\`, \`system_dlkm\`, \`vendor_dlkm\`).
- Remplacement atomique des APK/JAR après vérification \`apksigner verify\`.
- JRE minimal généré via \`jlink\` (~45 Mo) et heap adaptative (\`${state.keystore.jvmHeapMb} Mo\` par défaut).

## Projet miroir vs sur place
- **Par défaut (\`mirror\`)** : MioSign clone intégralement le projet Mio-Kitchen source (\`<projet>_miosign\`, liens symboliques préservés via \`symlinks=True\`) sans jamais altérer l’original.
- **Optionnel (\`in_place\`)** : \`--in-place\` modifie le projet source avec sauvegarde horodatée obligatoire dans \`config/.backup_miosign_<timestamp>/\`.

## Découverte & cache ART (\`scan-art\`, \`purge_safe\`, \`rebuild_dex2oat\`)
Configuration exportée depuis MioSign Studio :
- Mode de sortie : \`${state.keystore.outputMode}\`
- Mode ART : \`${state.art.mode}\`
- Cible : API \`${state.art.apiLevel}\` / \`${state.art.instructionSet}\`
- Filtre dex2oat : \`${state.art.compilerFilter}\`
- Commande d’inspection : \`rom-resigner scan-art <projet_mio_kitchen>\`

## Installation hors ligne du \`.deb\`
\`\`\`bash
sudo dpkg -i rom-resigner_1.0.0_amd64.deb
rom-resigner-gui   # Interface graphique
rom-resigner --help # Ligne de commande
\`\`\`

## Compilation via GitHub Actions
1. Pousse le **contenu** de ce dossier (y compris le dossier caché \`.github/workflows/build-deb.yml\` à la racine du dépôt) sur GitHub :
   \`\`\`bash
   git init && git branch -M main
   git add -A && git commit -m "MioSign"
   git remote add origin https://github.com/<TON_USER>/<TON_DEPOT>.git
   git tag v1.0.0
   git push -u origin main --tags
   \`\`\`
2. Le workflow \`.github/workflows/build-deb.yml\` exécute \`ruff\`, \`bandit\`, \`pytest\`, télécharge automatiquement **Android Build-Tools 35.0.0** (\`apksigner.jar\` + \`zipalign\`) via \`packaging/scripts/fetch_tools.sh\`, génère le JRE minimal \`jlink\`, compile les binaires PyInstaller CLI/GUI et publie le \`.deb\` offline dans **Actions → Artifacts** et **GitHub Releases**.
3. Optionnel : pour re-signer aussi des \`.jar\` système déjà signés, dépose \`signapk.jar\` et \`lib/libconscrypt_openjdk_jni.so\` dans \`vendor_tools/\` avant le push.

## Interface graphique épurée (4 onglets)
1. **Accueil** : un seul champ pour sélectionner le projet Mio-Kitchen unpacké → synchronisation automatique des partitions + bouton **VERIFY** (groupement des clés détectées, rôles, \`sharedUserId\`, \`mac_permissions.xml\`).
2. **Key Maker** : génération et inspection de fichiers **\`.key\`** réutilisables **sans mot de passe** (\`miosign-key-bundle/v1\`, compatibles Web Studio & Ubuntu).
3. **Signer** : signature des APK (et JAR si \`signapk.jar\` est présent) en respectant la chaîne de confiance par rôle, \`mac_permissions.xml\`, \`otacerts.zip\`, cache ART et sync Mio-Kitchen (miroir par défaut). Choix : importer \`.key\`, générer un nouveau trousseau par rôle, ou clés aléatoires.
4. **Cache ART** : champ de projet dédié (pré-rempli avec le projet miroir) travaillant **sur place** pour supprimer (\`.odex\`, \`.vdex\`, \`.art\`, option \`boot-*.{art,oat,vdex}\`) ou régénérer via \`dex2oat\`.

> **Périmètre** : MioSign ne modifie pas \`vbmeta.img\` ni \`boot.img\`. Testez toujours votre build via **DSU Sideloader** avant un flash permanent.

## Nouveautés majeures du moteur intelligent
- **Exécution asynchrone (QThread)** : tous les boutons de l'interface Ubuntu (\`Synchroniser\`, \`VERIFY\`, \`Key Maker\`, \`Signer\`, \`Cache ART\`) tournent en arrière-plan sans jamais figer la fenêtre.
- **Graphe de chaîne de confiance** (\`src/core/trust_chain.py\` + \`src/core/manifest_inspector.py\`) : lecture AXML binaire de \`sharedUserId\` et permissions \`signature\`, extraction multi-schémas **v1/v2/v3/v3.1**, règles \`<signer>\`/\`<cert>\`/\`<package>\` et refus strict de repli silencieux quand \`preserve_per_role=True\`.
- **Support complet SAR (\`system/system/...\`)** pour \`mac_permissions.xml\`, \`otacerts.zip\`, \`bootclasspath.pb\` et \`boot-*.{art,oat,vdex}\`.
- **Miroir Mio-Kitchen fidèle** : copie 100 % des liens symboliques Android (y compris absolus/dangling vers \`/apex\`, \`/vendor\`), lecture réelle de \`config/<part>_fs_type\`, parsing tolérant aux espaces dans \`fs_config\`/\`file_contexts\`, vérification post-signature \`zipalign -c -P 16 4\`, signature parallèle (\`--workers\`) et rapport JSON complet dans \`config/miosign_last_report.json\`.
`;
}
