import type { WorkspaceState } from '../types/workspace';

function pyStr(value: string): string {
  return JSON.stringify(value);
}

export function buildMioSyncPy(): string {
  return `"""Synchronisation sécurisée entre MioSign et un projet Mio-Kitchen unpacké (SAR + symlinks absolus)."""

from __future__ import annotations

import os
import re
import shutil
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

REGEX_META = re.compile(r"([.+*?^$()\\[\\]{}|\\\\])")
WILDCARD_RULE = re.compile(r"[()*?+\\[\\]]")
KNOWN_PARTITIONS = ("system", "system_ext", "product", "vendor", "odm", "vendor_dlkm", "system_dlkm")
FS_CONFIG_TAIL_RE = re.compile(r"^(?P<path>.+?)\\s+(?P<uid>\\d+)\\s+(?P<gid>\\d+)\\s+(?P<mode>[0-7]{3,4})(?:\\s+(?P<extra>.*))?$")
FILE_CTX_TAIL_RE = re.compile(r"^(?P<pattern>.+?)\\s+(?P<context>u:object_r:\\S+)$")


def escape_file_context_path(raw_path: str) -> str:
    normalized = "/" + raw_path.lstrip("/")
    return REGEX_META.sub(lambda m: "\\\\" + m.group(1), normalized)


@dataclass
class FsConfigEntry:
    path: str
    uid: str = "0"
    gid: str = "0"
    mode: str = "0644"
    extra: str = ""

    def format(self) -> str:
        base = f"{self.path} {self.uid} {self.gid} {self.mode}"
        return f"{base} {self.extra}".strip()


@dataclass
class SyncReport:
    partition: str
    fs_type: str = "erofs"
    added_fs: list[str] = field(default_factory=list)
    removed_fs: list[str] = field(default_factory=list)
    added_contexts: list[str] = field(default_factory=list)
    removed_contexts: list[str] = field(default_factory=list)
    preserved_symlinks: int = 0
    new_size_bytes: int = 0
    backup_dir: str | None = None


def resolve_partition_root(project_root: Path, partition: str) -> Path:
    """Retourne la vraie racine système (supporte System-As-Root system/system/...)."""
    base = project_root / partition
    if partition == "system":
        sar = base / "system"
        if (sar / "build.prop").is_file() or (sar / "etc" / "selinux").is_dir() or (sar / "framework").is_dir():
            return sar
    return base


def detect_partition_fs_type(project_root: Path, partition: str) -> str:
    """Lit le vrai format de système de fichiers dans config/<part>_fs_type (repli erofs)."""
    cfg_dir = project_root / "config"
    for candidate in (f"{partition}_fs_type", f"{partition}_info", "fs_type"):
        f = cfg_dir / candidate
        if not f.is_file():
            continue
        raw = f.read_text(encoding="utf-8", errors="ignore").lower()
        for fmt in ("erofs", "ext4", "f2fs"):
            if fmt in raw:
                return fmt
    return "erofs"


def parse_fs_config(text: str) -> dict[str, FsConfigEntry]:
    """Parse fs_config en gérant correctement les espaces dans les chemins."""
    entries: dict[str, FsConfigEntry] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = FS_CONFIG_TAIL_RE.match(line)
        if not m:
            continue
        path = m.group("path").strip()
        entries[path] = FsConfigEntry(
            path=path,
            uid=m.group("uid"),
            gid=m.group("gid"),
            mode=m.group("mode"),
            extra=(m.group("extra") or "").strip(),
        )
    return entries


def parse_file_contexts(text: str) -> dict[str, str]:
    """Parse file_contexts en gérant les espaces échappés dans les chemins."""
    entries: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = FILE_CTX_TAIL_RE.match(line)
        if m:
            entries[m.group("pattern").strip()] = m.group("context").strip()
            continue
        parts = line.rsplit(None, 1)
        if len(parts) == 2 and parts[1].startswith("u:"):
            entries[parts[0].strip()] = parts[1].strip()
    return entries


def detect_mio_partitions(project_root: Path) -> list[str]:
    """Détecte les partitions unpackées dans un dossier Mio-Kitchen."""
    config_dir = project_root / "config"
    if not config_dir.is_dir():
        raise FileNotFoundError(
            f"Dossier config/ introuvable dans {project_root}. Vérifie qu'il s'agit d'un projet Mio-Kitchen unpacké."
        )
    found: list[str] = []
    for name in KNOWN_PARTITIONS:
        part_dir = project_root / name
        if part_dir.is_dir() and (config_dir / f"{name}_fs_config").exists():
            found.append(name)
    return found


def infer_selinux_context(partition: str, rel_path: str) -> str:
    if "/etc/selinux/" in rel_path and "mac_permissions" in rel_path:
        return "u:object_r:vendor_configs_file:s0" if partition in ("vendor", "odm") else "u:object_r:mac_perms_file:s0"
    if partition in ("vendor", "odm", "vendor_dlkm"):
        if "/overlay/" in rel_path:
            return "u:object_r:vendor_overlay_file:s0"
        if "/etc/" in rel_path:
            return "u:object_r:vendor_configs_file:s0"
        return "u:object_r:vendor_file:s0"
    if "/lib64/" in rel_path or "/lib/" in rel_path:
        return "u:object_r:system_lib_file:s0"
    return "u:object_r:system_file:s0"


def _directory_size_bytes(root: Path) -> int:
    total = 0
    for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        dp = Path(dirpath)
        for fname in filenames:
            fp = dp / fname
            if fp.is_symlink():
                continue
            try:
                total += fp.stat().st_size
            except OSError:
                continue
    return total


def _align_4mib(value: int) -> int:
    block = 4 * 1024 * 1024
    return ((value + block - 1) // block) * block


def collect_symlinks(root: Path) -> dict[str, str]:
    """Inventorie 100% des liens symboliques (y compris les liens absolus/dangling Android)."""
    links: dict[str, str] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dp = Path(dirpath)
        for name in list(dirnames) + list(filenames):
            fp = dp / name
            if fp.is_symlink():
                rel = fp.relative_to(root).as_posix()
                links[rel] = os.readlink(fp)
    return links


def verify_mirror_symlinks(source_root: Path, mirror_root: Path) -> tuple[int, list[str]]:
    """Vérifie que chaque symlink de la source existe à l'identique dans le miroir."""
    src_links = collect_symlinks(source_root)
    dst_links = collect_symlinks(mirror_root)
    diffs: list[str] = []
    for rel, target in src_links.items():
        if rel not in dst_links:
            diffs.append(f"MISSING:{rel}->{target}")
        elif dst_links[rel] != target:
            diffs.append(f"TARGET_MISMATCH:{rel}:{dst_links[rel]}!={target}")
    return len(src_links), diffs


def synchronize_partition(
    project_root: Path,
    partition: str,
    *,
    fs_type: str | None = None,
    backup: bool = True,
    dry_run: bool = False,
) -> SyncReport:
    """Synchronise fs_config, file_contexts et size.txt avec l'arborescence réelle (symlinks préservés)."""
    config_dir = project_root / "config"
    part_dir = project_root / partition
    fs_file = config_dir / f"{partition}_fs_config"
    ctx_file = config_dir / f"{partition}_file_contexts"
    size_file = config_dir / f"{partition}_size.txt"

    if not part_dir.is_dir():
        raise FileNotFoundError(f"Partition introuvable : {part_dir}")

    effective_fs = fs_type or detect_partition_fs_type(project_root, partition)
    fs_entries = parse_fs_config(fs_file.read_text(encoding="utf-8", errors="ignore")) if fs_file.exists() else {}
    ctx_entries = parse_file_contexts(ctx_file.read_text(encoding="utf-8", errors="ignore")) if ctx_file.exists() else {}
    report = SyncReport(partition=partition, fs_type=effective_fs)

    if backup and not dry_run:
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        bdir = config_dir / f".backup_miosign_{ts}"
        bdir.mkdir(parents=True, exist_ok=True)
        for target in (fs_file, ctx_file, size_file):
            if target.exists():
                shutil.copy2(target, bdir / target.name)
        report.backup_dir = str(bdir)

    real_paths: set[str] = {"/", partition}
    fs_entries.setdefault("/", FsConfigEntry("/", "0", "0", "0755"))
    fs_entries.setdefault(partition, FsConfigEntry(partition, "0", "0", "0755"))
    ctx_entries.setdefault("/", "u:object_r:rootfs:s0")

    for dirpath, dirnames, filenames in os.walk(part_dir, followlinks=False):
        dp = Path(dirpath)
        for dname in dirnames:
            full = dp / dname
            rel = f"{partition}/{full.relative_to(part_dir).as_posix()}"
            real_paths.add(rel)
            is_link = full.is_symlink()
            if is_link:
                report.preserved_symlinks += 1
            if rel not in fs_entries:
                mode = "0777" if is_link else "0755"
                fs_entries[rel] = FsConfigEntry(rel, "0", "0", mode)
                report.added_fs.append(rel)
            esc = escape_file_context_path(rel)
            if esc not in ctx_entries:
                ctx_entries[esc] = infer_selinux_context(partition, rel)
                report.added_contexts.append(esc)

        for fname in filenames:
            full = dp / fname
            rel = f"{partition}/{full.relative_to(part_dir).as_posix()}"
            real_paths.add(rel)
            is_link = full.is_symlink()
            if is_link:
                report.preserved_symlinks += 1
            if rel not in fs_entries:
                is_exec = "/bin/" in rel or "/xbin/" in rel
                mode = "0777" if is_link else ("0755" if is_exec else "0644")
                fs_entries[rel] = FsConfigEntry(rel, "0", "0", mode)
                report.added_fs.append(rel)
            esc = escape_file_context_path(rel)
            if esc not in ctx_entries:
                ctx_entries[esc] = infer_selinux_context(partition, rel)
                report.added_contexts.append(esc)

    # Purge des entrées orphelines (ex: anciens .odex/.vdex/.art supprimés)
    for existing_path in list(fs_entries.keys()):
        if existing_path not in real_paths:
            del fs_entries[existing_path]
            report.removed_fs.append(existing_path)

    valid_escaped = {escape_file_context_path(p) for p in real_paths}
    for pattern in list(ctx_entries.keys()):
        # Ne jamais supprimer une règle regex générique (parenthèses, *, ?, +, classes [])
        unescaped = re.sub(r"\\\\.", "", pattern)
        if WILDCARD_RULE.search(unescaped):
            continue
        if pattern not in valid_escaped:
            del ctx_entries[pattern]
            report.removed_contexts.append(pattern)

    raw_bytes = _directory_size_bytes(part_dir)
    ratio = 1.12 if effective_fs == "ext4" else (1.15 if effective_fs == "f2fs" else 1.04)
    report.new_size_bytes = _align_4mib(max(32 * 1024 * 1024, int(raw_bytes * ratio)))

    if not dry_run:
        fs_content = "\\n".join(fs_entries[k].format() for k in sorted(fs_entries.keys())) + "\\n"
        ctx_content = "\\n".join(f"{k} {ctx_entries[k]}" for k in sorted(ctx_entries.keys())) + "\\n"
        _atomic_write_text(fs_file, fs_content)
        _atomic_write_text(ctx_file, ctx_content)
        _atomic_write_text(size_file, f"{report.new_size_bytes}\\n")

    return report


def _atomic_write_text(target: Path, content: str) -> None:
    tmp = target.with_suffix(target.suffix + ".miosign_tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, target)


def _copy_tree_preserve_symlinks(src: Path, dst: Path) -> None:
    """Copie un dossier en préservant 100% des liens symboliques (même absolus/dangling Android)."""
    dst.mkdir(parents=True, exist_ok=True)
    for dirpath, dirnames, filenames in os.walk(src, followlinks=False):
        rel_dir = Path(dirpath).relative_to(src)
        target_dir = dst / rel_dir
        target_dir.mkdir(parents=True, exist_ok=True)

        next_dirnames: list[str] = []
        for dname in dirnames:
            src_d = Path(dirpath) / dname
            dst_d = target_dir / dname
            if src_d.is_symlink():
                os.symlink(os.readlink(src_d), dst_d)
            else:
                dst_d.mkdir(parents=True, exist_ok=True)
                next_dirnames.append(dname)
        dirnames[:] = next_dirnames

        for fname in filenames:
            src_f = Path(dirpath) / fname
            dst_f = target_dir / fname
            if src_f.is_symlink():
                os.symlink(os.readlink(src_f), dst_f)
            else:
                shutil.copy2(src_f, dst_f)


def create_mio_mirror(source_root: Path, dest_root: Path, *, overwrite: bool = False) -> Path:
    """Clone intégralement un projet Mio-Kitchen en préservant 100% des liens symboliques Android (même absolus/dangling)."""
    src = source_root.resolve()
    dst = dest_root.resolve()
    if src == dst:
        raise ValueError("Le dossier miroir doit être différent du projet Mio-Kitchen source.")
    if dst.exists():
        if not overwrite:
            raise FileExistsError(
                f"Le dossier miroir existe déjà : {dst}. Choisis un autre nom ou passe --overwrite-mirror."
            )
        shutil.rmtree(dst)

    _copy_tree_preserve_symlinks(src, dst)

    # Marqueur atomique retiré uniquement à la fin réussie du pipeline
    (dst / ".miosign_incomplete").write_text("in_progress\\n", encoding="utf-8")
    _, diffs = verify_mirror_symlinks(src, dst)
    if diffs:
        raise RuntimeError(f"Échec de vérification des liens symboliques du miroir : {diffs[:5]}")
    return dst


def assemble_hybrid_mio_project(
    partition_sources: dict[str, Path],
    dest_root: Path,
    *,
    base_project: Path | None = None,
    overwrite: bool = False,
) -> dict[str, object]:
    """Assemble un nouveau projet Mio-Kitchen hybride (ex: system/system_ext/product Davinci + vendor/odm/boot Tucana)."""
    import json as _json

    dst = dest_root.resolve()
    clean_sources = {
        k: v.resolve()
        for k, v in partition_sources.items()
        if k in KNOWN_PARTITIONS and v is not None
    }
    if not clean_sources:
        raise ValueError("Sélectionne au moins une partition source pour assembler le projet hybride.")

    for part_name, src_dir in clean_sources.items():
        if not src_dir.is_dir():
            raise FileNotFoundError(f"Dossier source introuvable pour {part_name} : {src_dir}")
        if src_dir == dst or dst in src_dir.parents:
            raise ValueError(f"Le dossier de sortie {dst} ne peut pas contenir la source {src_dir}.")

    if base_project is not None:
        base_resolved = base_project.resolve()
        if not base_resolved.is_dir():
            raise FileNotFoundError(f"Projet hôte introuvable : {base_resolved}")
        if base_resolved == dst:
            raise ValueError("Le dossier hybride doit être différent du projet hôte.")
    else:
        base_resolved = None

    if dst.exists():
        if not overwrite:
            raise FileExistsError(
                f"Le dossier hybride existe déjà : {dst}. Choisis un autre nom ou active overwrite."
            )
        shutil.rmtree(dst)

    cfg_dst = dst / "config"
    cfg_dst.mkdir(parents=True, exist_ok=True)
    copied_extras: list[str] = []
    symlinks_total = 0
    origin_map: dict[str, str] = {}

    # 1. Copier les extras du projet hôte (boot.img, dtbo.img, vbmeta*.img, etc.) sans écraser les partitions choisies
    if base_resolved is not None:
        for entry in base_resolved.iterdir():
            if entry.name in KNOWN_PARTITIONS or entry.name == "config":
                continue
            target = dst / entry.name
            if entry.is_symlink():
                os.symlink(os.readlink(entry), target)
                copied_extras.append(entry.name)
            elif entry.is_file():
                shutil.copy2(entry, target)
                copied_extras.append(entry.name)
            elif entry.is_dir():
                _copy_tree_preserve_symlinks(entry, target)
                copied_extras.append(entry.name)

    # 2. Copier chaque partition choisie et ses métadonnées config/<part>_* depuis son projet Mio-Kitchen parent (repli base_project)
    cfg_suffixes = ("_fs_config", "_file_contexts", "_fs_type", "_size.txt", "_info")
    for part_name, src_dir in clean_sources.items():
        part_dst = dst / part_name
        _copy_tree_preserve_symlinks(src_dir, part_dst)
        count, diffs = verify_mirror_symlinks(src_dir, part_dst)
        if diffs:
            raise RuntimeError(f"Divergence symlinks sur la partition hybride {part_name} : {diffs[:5]}")
        symlinks_total += count
        origin_map[part_name] = str(src_dir)

        cfg_candidates = [src_dir.parent / "config"]
        if base_resolved is not None:
            cfg_candidates.append(base_resolved / "config")

        for suffix in cfg_suffixes:
            fname = f"{part_name}{suffix}"
            for cdir in cfg_candidates:
                candidate = cdir / fname
                if candidate.is_file():
                    shutil.copy2(candidate, cfg_dst / fname)
                    break

    manifest = {
        "mode": "hybrid_mix",
        "dest_project": str(dst),
        "base_project": str(base_resolved) if base_resolved else None,
        "partitions": origin_map,
        "copied_extras": copied_extras,
        "symlinks_verified": symlinks_total,
    }
    _atomic_write_text(cfg_dst / "miosign_hybrid_manifest.json", _json.dumps(manifest, indent=2, ensure_ascii=False))
    return manifest
`;
}

export function buildSignerPy(state: WorkspaceState): string {
  return `"""Moteur de signature APK/JAR durci : v1/v2/v3/v3.1, détection multi-schémas, zipalign -c, zéro shell=True."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives.serialization import Encoding, pkcs7

SHA256_RE = re.compile(r"certificate SHA-256 digest:\\s*([0-9a-fA-F:]+)")


@dataclass
class SignConfig:
    java_bin: Path
    apksigner_jar: Path
    signapk_jar: Path
    zipalign_bin: Path
    conscrypt_lib_dir: Path
    jvm_heap_mb: int = ${state.keystore.jvmHeapMb}
    workers: int = ${Math.max(1, Math.min(16, state.keystore.workers))}
    v1: bool = ${state.keystore.schemes.includes('v1') ? 'True' : 'False'}
    v2: bool = ${state.keystore.schemes.includes('v2') ? 'True' : 'False'}
    v3: bool = ${state.keystore.schemes.includes('v3') ? 'True' : 'False'}
    v3_1: bool = ${state.keystore.schemes.includes('v3.1') ? 'True' : 'False'}
    v4: bool = ${state.keystore.schemes.includes('v4') ? 'True' : 'False'}
    page_align_4k: bool = ${state.keystore.pageAlign4k ? 'True' : 'False'}
    page_align_16k: bool = ${state.keystore.pageAlign16k ? 'True' : 'False'}
    rotation_lineage: Path | None = None
    rotation_min_sdk: int = 33


def has_existing_signature(archive_path: Path) -> bool:
    """Détecte si un JAR/APK contient déjà un bloc v1 (META-INF/*.RSA/.DSA/.EC) ou APK Signing Block v2/v3."""
    if not zipfile.is_zipfile(archive_path):
        return False
    try:
        with zipfile.ZipFile(archive_path, "r") as zf:
            for name in zf.namelist():
                up = name.upper()
                if up.startswith("META-INF/") and up.endswith((".RSA", ".DSA", ".EC")):
                    return True
    except OSError:
        return False
    # Recherche rapide du marqueur magique "APK Sig Block 42" dans les derniers octets avant l'EOCD
    try:
        size = archive_path.stat().st_size
        with archive_path.open("rb") as fh:
            fh.seek(max(0, size - 262144))
            tail = fh.read()
        return b"APK Sig Block 42" in tail
    except OSError:
        return False


def extract_v1_cert_der_hex(apk_path: Path) -> str | None:
    """Lit META-INF/*.RSA, *.DSA ou *.EC sans appeler 7z ni openssl CLI."""
    if not zipfile.is_zipfile(apk_path):
        return None
    with zipfile.ZipFile(apk_path, "r") as zf:
        candidates = [
            n for n in zf.namelist()
            if n.upper().startswith("META-INF/") and n.upper().endswith((".RSA", ".DSA", ".EC"))
        ]
        if not candidates:
            return None
        raw = zf.read(candidates[0])
    certs = pkcs7.load_der_pkcs7_certificates(raw)
    if not certs:
        return None
    return certs[0].public_bytes(Encoding.DER).hex()


def read_pem_cert_der_hex(cert_pem: Path) -> str:
    cert = x509.load_pem_x509_certificate(cert_pem.read_bytes())
    return cert.public_bytes(Encoding.DER).hex()


def read_pem_cert_sha256_hex(cert_pem: Path) -> str:
    from cryptography.hazmat.primitives import hashes
    cert = x509.load_pem_x509_certificate(cert_pem.read_bytes())
    return cert.fingerprint(hashes.SHA256()).hex()


def inspect_apk_schemes(cfg: SignConfig, apk_path: Path) -> tuple[list[str], list[str]]:
    """Vérifie v1/v2/v3/v3.1/v4 et extrait les empreintes SHA-256 via apksigner.jar (sans shell)."""
    if not cfg.apksigner_jar.is_file() or not cfg.java_bin.is_file():
        return [], []
    cmd = [
        str(cfg.java_bin),
        f"-Xmx{max(256, cfg.jvm_heap_mb)}m",
        "-jar",
        str(cfg.apksigner_jar),
        "verify",
        "--verbose",
        "--print-certs",
        str(apk_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    output = proc.stdout + "\\n" + proc.stderr
    schemes: list[str] = []
    certs: list[str] = []
    for line in output.splitlines():
        if "v1 scheme (JAR signing): true" in line:
            schemes.append("v1")
        elif "v2 scheme (APK Signature Scheme v2): true" in line:
            schemes.append("v2")
        elif "v3.1 scheme" in line and ": true" in line:
            schemes.append("v3.1")
        elif "v3 scheme (APK Signature Scheme v3): true" in line:
            schemes.append("v3")
        elif "v4 scheme (APK Signature Scheme v4): true" in line:
            schemes.append("v4")
        m = SHA256_RE.search(line)
        if m:
            certs.append(m.group(1).replace(":", "").lower())
    return schemes, certs


def extract_primary_cert_identity(
    cfg: SignConfig,
    pkg_path: Path,
) -> tuple[str | None, list[str], list[str]]:
    """Retourne (v1_der_hex, sha256_digests_v1_v2_v3, schemes) sans rater les APK v2/v3-only."""
    is_jar = pkg_path.suffix.lower() == ".jar"
    v1_hex = extract_v1_cert_der_hex(pkg_path)
    if is_jar:
        schemes = ["v1"] if v1_hex else []
        sha_list: list[str] = []
        if v1_hex:
            from cryptography.hazmat.primitives import hashes
            cert = x509.load_der_x509_certificate(bytes.fromhex(v1_hex))
            sha_list.append(cert.fingerprint(hashes.SHA256()).hex())
        return v1_hex, sha_list, schemes

    schemes, sha_list = inspect_apk_schemes(cfg, pkg_path)
    if v1_hex and not sha_list:
        from cryptography.hazmat.primitives import hashes
        cert = x509.load_der_x509_certificate(bytes.fromhex(v1_hex))
        sha_list.append(cert.fingerprint(hashes.SHA256()).hex())
    if v1_hex and "v1" not in schemes:
        schemes.append("v1")
    return v1_hex, sha_list, schemes


def _run_zipalign(zipalign_bin: Path, src: Path, dst: Path, *, prefer_16k: bool = True) -> bool:
    """Alignement 16 Ko (-P 16) pour Android 15/16/17, repli propre sur -p -f 4. Retourne True si 16K utilisé."""
    if prefer_16k:
        cmd_16k = [str(zipalign_bin), "-p", "-P", "16", "-f", "4", str(src), str(dst)]
        proc = subprocess.run(cmd_16k, capture_output=True, text=True, check=False)
        if proc.returncode == 0 and dst.exists():
            return True
    cmd_4k = [str(zipalign_bin), "-p", "-f", "4", str(src), str(dst)]
    proc2 = subprocess.run(cmd_4k, capture_output=True, text=True, check=False)
    if proc2.returncode != 0 or not dst.exists():
        raise RuntimeError(f"Échec zipalign sur {src}: {proc2.stderr.strip()}")
    return False


def verify_zipalign(zipalign_bin: Path, apk_path: Path, *, used_16k: bool) -> bool:
    if not zipalign_bin.is_file():
        return True
    cmd = [str(zipalign_bin), "-c"]
    if used_16k:
        cmd.extend(["-P", "16"])
    cmd.extend(["4", str(apk_path)])
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    return proc.returncode == 0


def sign_package_atomic(
    cfg: SignConfig,
    target_path: Path,
    cert_pem: Path,
    key_pk8: Path,
    *,
    is_jar: bool = False,
) -> None:
    """Aligne, signe et vérifie un APK/JAR dans un dossier temporaire puis remplace de façon atomique."""
    if not cert_pem.is_file() or not key_pk8.is_file():
        raise FileNotFoundError(f"Paire de clés introuvable : {cert_pem} / {key_pk8}")
    if target_path.suffix.lower() in (".apex", ".capex"):
        raise ValueError(
            f"Refus de signer {target_path.name} avec apksigner : risque de bootloop apexd (utiliser apexer + avbtool)."
        )

    x509.load_pem_x509_certificate(cert_pem.read_bytes())

    with tempfile.TemporaryDirectory(prefix="miosign_") as tmp:
        tmp_dir = Path(tmp)
        aligned_path = tmp_dir / f"aligned_{target_path.name}"
        signed_path = tmp_dir / f"signed_{target_path.name}"
        used_16k = False

        if not is_jar and cfg.page_align_4k and cfg.zipalign_bin.is_file():
            used_16k = _run_zipalign(cfg.zipalign_bin, target_path, aligned_path, prefer_16k=cfg.page_align_16k)
            input_for_sign = aligned_path
        else:
            shutil.copy2(target_path, aligned_path)
            input_for_sign = aligned_path

        if is_jar:
            cmd = [
                str(cfg.java_bin),
                f"-Xmx{max(256, cfg.jvm_heap_mb)}m",
                f"-Djava.library.path={cfg.conscrypt_lib_dir}",
                "-jar",
                str(cfg.signapk_jar),
                str(cert_pem),
                str(key_pk8),
                str(input_for_sign),
                str(signed_path),
            ]
        else:
            cmd = [
                str(cfg.java_bin),
                f"-Xmx{max(256, cfg.jvm_heap_mb)}m",
                "-jar",
                str(cfg.apksigner_jar),
                "sign",
                "--cert", str(cert_pem),
                "--key", str(key_pk8),
                "--v1-signing-enabled", str(cfg.v1).lower(),
                "--v2-signing-enabled", str(cfg.v2).lower(),
                "--v3-signing-enabled", str(cfg.v3 or cfg.v3_1).lower(),
                "--v4-signing-enabled", str(cfg.v4).lower(),
            ]
            if cfg.v3_1 and cfg.rotation_lineage and cfg.rotation_lineage.is_file():
                cmd.extend([
                    "--lineage", str(cfg.rotation_lineage),
                    "--rotation-min-sdk-version", str(cfg.rotation_min_sdk),
                ])
            cmd.extend(["--out", str(signed_path), str(input_for_sign)])

        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if res.returncode != 0 or not signed_path.exists():
            raise RuntimeError(f"Échec signature sur {target_path}: {res.stderr.strip() or res.stdout.strip()}")

        if not zipfile.is_zipfile(signed_path):
            raise RuntimeError(f"Archive signée invalide pour {target_path}")

        if not is_jar:
            if cfg.page_align_4k and not verify_zipalign(cfg.zipalign_bin, signed_path, used_16k=used_16k):
                raise RuntimeError(f"Vérification zipalign échouée après signature sur {target_path}")
            ver = subprocess.run(
                [
                    str(cfg.java_bin),
                    f"-Xmx{max(256, cfg.jvm_heap_mb)}m",
                    "-jar",
                    str(cfg.apksigner_jar),
                    "verify",
                    str(signed_path),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            if ver.returncode != 0:
                raise RuntimeError(f"Vérification post-signature échouée pour {target_path}: {ver.stderr.strip()}")

        staged = target_path.with_suffix(target_path.suffix + ".miosign_new")
        shutil.copy2(signed_path, staged)
        os.replace(staged, target_path)
`;
}

export function buildManifestInspectorPy(): string {
  return `"""Inspection intelligente d'AndroidManifest.xml (AXML binaire pur Python) : package, sharedUserId et permissions signature."""

from __future__ import annotations

import shutil
import struct
import subprocess
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

RES_STRING_POOL_TYPE = 0x0001
RES_XML_START_ELEMENT_TYPE = 0x0102
PROTECTION_SIGNATURE_MASK = 0x02


@dataclass
class ManifestInfo:
    package_name: str = ""
    shared_user_id: str | None = None
    defined_signature_permissions: list[str] = field(default_factory=list)
    requested_permissions: list[str] = field(default_factory=list)


def _decode_string_pool(data: bytes, offset: int) -> list[str]:
    if offset + 28 > len(data):
        return []
    _chunk_type, header_size, chunk_size, string_count, _style_count, flags, strings_start, _styles_start = struct.unpack_from(
        "<HHIIIIII", data, offset
    )
    if chunk_size <= 0 or offset + chunk_size > len(data):
        return []
    is_utf8 = bool(flags & (1 << 8))
    offsets_base = offset + header_size
    pool_base = offset + strings_start
    result: list[str] = []

    for i in range(string_count):
        if offsets_base + (i + 1) * 4 > len(data):
            break
        str_off = struct.unpack_from("<I", data, offsets_base + i * 4)[0]
        pos = pool_base + str_off
        if pos >= len(data):
            result.append("")
            continue
        try:
            if is_utf8:
                u16_len = data[pos]
                pos += 2 if (u16_len & 0x80) else 1
                if pos >= len(data):
                    result.append("")
                    continue
                u8_len = data[pos]
                if u8_len & 0x80:
                    u8_len = ((u8_len & 0x7F) << 8) | data[pos + 1]
                    pos += 2
                else:
                    pos += 1
                result.append(data[pos : pos + u8_len].decode("utf-8", errors="replace"))
            else:
                u16_len = struct.unpack_from("<H", data, pos)[0]
                if u16_len & 0x8000:
                    u16_len = ((u16_len & 0x7FFF) << 16) | struct.unpack_from("<H", data, pos + 2)[0]
                    pos += 4
                else:
                    pos += 2
                raw = data[pos : pos + u16_len * 2]
                result.append(raw.decode("utf-16le", errors="replace"))
        except Exception:
            result.append("")
    return result


def parse_axml_bytes(data: bytes) -> ManifestInfo:
    """Parseur AXML léger sans dépendance externe : extrait package, sharedUserId et permissions signature."""
    info = ManifestInfo()
    if len(data) < 8:
        return info
    xml_type, xml_header_size, file_size = struct.unpack_from("<HHI", data, 0)
    if xml_type != 0x0003:
        return info

    end = min(len(data), file_size if file_size > 0 else len(data))
    offset = xml_header_size
    strings: list[str] = []

    while offset + 8 <= end:
        chunk_type, _header_size, chunk_size = struct.unpack_from("<HHI", data, offset)
        if chunk_size < 8 or offset + chunk_size > end:
            break
        if chunk_type == RES_STRING_POOL_TYPE:
            strings = _decode_string_pool(data, offset)
        elif chunk_type == RES_XML_START_ELEMENT_TYPE and offset + 36 <= end:
            _line, _comment, _ns_idx, name_idx, attr_start, attr_size, attr_count = struct.unpack_from(
                "<IIIIHHH", data, offset + 8
            )
            tag = strings[name_idx] if 0 <= name_idx < len(strings) else ""
            attrs: dict[str, tuple[int, int, str]] = {}
            base = offset + 16 + attr_start
            for i in range(attr_count):
                ap = base + i * max(20, attr_size)
                if ap + 20 > offset + chunk_size:
                    break
                _ans, aname_idx, araw_idx, _val_size, _val_res0, val_type, val_data = struct.unpack_from(
                    "<IIIHBBI", data, ap
                )
                aname = strings[aname_idx] if 0 <= aname_idx < len(strings) else ""
                sval = ""
                if araw_idx != 0xFFFFFFFF and 0 <= araw_idx < len(strings):
                    sval = strings[araw_idx]
                elif val_type == 0x03 and 0 <= val_data < len(strings):
                    sval = strings[val_data]
                attrs[aname] = (val_type, val_data, sval)

            if tag == "manifest":
                if "package" in attrs and attrs["package"][2]:
                    info.package_name = attrs["package"][2]
                if "sharedUserId" in attrs and attrs["sharedUserId"][2]:
                    info.shared_user_id = attrs["sharedUserId"][2]
            elif tag == "permission":
                pname = attrs.get("name", (0, 0, ""))[2]
                plevel = attrs.get("protectionLevel", (0, 0, ""))
                is_sig = (plevel[1] & PROTECTION_SIGNATURE_MASK) != 0 or "signature" in plevel[2].lower()
                if pname and is_sig:
                    info.defined_signature_permissions.append(pname)
            elif tag == "uses-permission":
                pname = attrs.get("name", (0, 0, ""))[2]
                if pname:
                    info.requested_permissions.append(pname)
        offset += chunk_size

    return info


def inspect_apk_manifest(apk_path: Path) -> ManifestInfo:
    """Lit AndroidManifest.xml d'un APK (pure Python AXML + repli optionnel aapt2)."""
    if not zipfile.is_zipfile(apk_path):
        return ManifestInfo()
    try:
        with zipfile.ZipFile(apk_path, "r") as zf:
            if "AndroidManifest.xml" not in zf.namelist():
                return ManifestInfo()
            raw = zf.read("AndroidManifest.xml")
        info = parse_axml_bytes(raw)
        if info.package_name or info.shared_user_id:
            return info
    except Exception:
        pass

    aapt2 = shutil.which("aapt2")
    if aapt2:
        proc = subprocess.run([aapt2, "dump", "badging", str(apk_path)], capture_output=True, text=True, check=False)
        info = ManifestInfo()
        for line in proc.stdout.splitlines():
            if line.startswith("package: name='"):
                info.package_name = line.split("name='", 1)[1].split("'", 1)[0]
            elif line.startswith("uses-permission: name='"):
                info.requested_permissions.append(line.split("name='", 1)[1].split("'", 1)[0])
        return info
    return ManifestInfo()
`;
}

export function buildArtCachePy(state: WorkspaceState): string {
  return `"""Gestion sûre du cache ART (.odex/.vdex/.art) et régénération hors ligne dex2oat (SAR compatible)."""

from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from src.core.mio_sync import resolve_partition_root


@dataclass
class ArtOptions:
    mode: str = ${pyStr(state.art.mode)}  # purge_safe | rebuild_dex2oat | keep_unchanged
    api_level: int = ${state.art.apiLevel}
    instruction_set: str = ${pyStr(state.art.instructionSet)}
    compiler_filter: str = ${pyStr(state.art.compilerFilter)}
    boot_image_name: str = ${pyStr(state.art.bootImageName)}
    generate_art_image: bool = ${state.art.generateArtProfile ? 'True' : 'False'}
    avoid_storing_invocation: bool = ${state.art.avoidStoringInvocation ? 'True' : 'False'}
    use_project_profiles: bool = ${state.art.useProjectProfiles ? 'True' : 'False'}
    host_art_dir: Path = Path(${pyStr(state.art.hostArtDir)})


@dataclass
class ArtEnvironment:
    api_level: int | None
    instruction_set: str
    android_root: str = "system"
    boot_images: list[str] = field(default_factory=list)
    classpath_files: list[str] = field(default_factory=list)
    art_apex_files: list[str] = field(default_factory=list)
    profile_files: list[str] = field(default_factory=list)
    oat_files_count: int = 0
    host_dex2oat: str | None = None


@dataclass
class ArtResult:
    mode_used: str
    purged_files: list[str] = field(default_factory=list)
    rebuilt_files: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def discover_art_environment(project_root: Path, opts: ArtOptions | None = None) -> ArtEnvironment:
    """Fouille le projet Mio-Kitchen (SAR ou classique) pour localiser tout ce qui est nécessaire à ART (Android 12–17)."""
    arch = opts.instruction_set if opts else "arm64"
    sys_root = resolve_partition_root(project_root, "system")
    env = ArtEnvironment(
        api_level=None,
        instruction_set=arch,
        android_root=sys_root.relative_to(project_root).as_posix() if sys_root.exists() else "system",
    )

    for prop_file in (
        sys_root / "build.prop",
        project_root / "system" / "build.prop",
        project_root / "system" / "system" / "build.prop",
        project_root / "product" / "etc" / "build.prop",
    ):
        if not prop_file.is_file():
            continue
        for line in prop_file.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("ro.build.version.sdk="):
                raw_sdk = line.split("=", 1)[1].strip()
                if raw_sdk.isdigit():
                    env.api_level = int(raw_sdk)
            elif line.startswith("ro.product.cpu.abi="):
                abi = line.split("=", 1)[1].strip()
                env.instruction_set = "arm64" if "64" in abi else "arm"
        if env.api_level is not None:
            break

    fw_dir = sys_root / "framework"
    if fw_dir.is_dir():
        for boot in sorted(fw_dir.rglob("boot*.art")):
            env.boot_images.append(boot.relative_to(project_root).as_posix())

    for cp_file in (
        sys_root / "etc" / "classpaths" / "bootclasspath.pb",
        sys_root / "etc" / "classpaths" / "systemserverclasspath.pb",
        sys_root / "etc" / "init.environ.rc",
    ):
        if cp_file.is_file():
            env.classpath_files.append(cp_file.relative_to(project_root).as_posix())

    apex_dir = sys_root / "apex"
    if apex_dir.is_dir():
        for ap in sorted(apex_dir.glob("com.android.art*")):
            env.art_apex_files.append(ap.relative_to(project_root).as_posix())

    for prof_root in (sys_root, project_root / "system_ext", project_root / "product"):
        if not prof_root.is_dir():
            continue
        for prof in sorted(prof_root.rglob("*.prof")):
            env.profile_files.append(prof.relative_to(project_root).as_posix())
        for ext in ("*.odex", "*.vdex", "*.art"):
            env.oat_files_count += sum(1 for p in prof_root.rglob(ext) if "oat" in p.parts)

    if opts is not None:
        d2o = find_dex2oat_binary(opts)
        env.host_dex2oat = str(d2o) if d2o else None
    return env


def find_oat_artifacts_for_package(pkg_path: Path) -> list[Path]:
    """Localise les fichiers .odex/.vdex/.art appartenant uniquement à ce paquet."""
    oat_root = pkg_path.parent / "oat"
    if not oat_root.is_dir():
        return []
    stem = pkg_path.stem
    found: list[Path] = []
    for ext in (".odex", ".vdex", ".art"):
        found.extend(oat_root.rglob(f"{stem}{ext}"))
    return found


def find_dex2oat_binary(opts: ArtOptions) -> Path | None:
    bin_name = "dex2oat64" if opts.instruction_set == "arm64" else "dex2oat32"
    for candidate in (
        opts.host_art_dir / "bin" / bin_name,
        opts.host_art_dir / "bin" / "dex2oat",
    ):
        if candidate.is_file():
            return candidate
    found = shutil.which(bin_name)
    return Path(found) if found else None


def _cleanup_empty_dirs(root: Path) -> None:
    if not root.is_dir():
        return
    for subdir in sorted(root.rglob("*"), key=lambda p: len(p.parts), reverse=True):
        if subdir.is_dir():
            try:
                if not any(subdir.iterdir()):
                    subdir.rmdir()
            except OSError:
                continue
    try:
        if not any(root.iterdir()):
            root.rmdir()
    except OSError:
        pass


def process_art_for_packages(
    project_root: Path,
    resigned_packages: list[Path],
    opts: ArtOptions,
) -> ArtResult:
    """Purge ou régénère le cache ART des paquets re-signés (SAR compatible)."""
    result = ArtResult(mode_used=opts.mode)

    if opts.mode == "keep_unchanged":
        result.warnings.append(
            "Mode keep_unchanged actif : les anciens .odex/.vdex/.art peuvent provoquer un bootloop."
        )
        return result

    env = discover_art_environment(project_root, opts)
    sys_root = project_root / env.android_root
    dex2oat_bin = find_dex2oat_binary(opts) if opts.mode == "rebuild_dex2oat" else None
    if opts.mode == "rebuild_dex2oat" and dex2oat_bin is None:
        result.warnings.append(
            f"dex2oat introuvable dans {opts.host_art_dir} : bascule automatique en mode purge_safe "
            "afin de garantir un boot propre (ART régénérera au premier démarrage)."
        )
        result.mode_used = "purge_safe"

    target_api = env.api_level or opts.api_level
    boot_image = (
        project_root / env.boot_images[0]
        if env.boot_images
        else sys_root / "framework" / opts.boot_image_name
    )
    bcp_pb = sys_root / "etc" / "classpaths" / "bootclasspath.pb"
    boot_prof = sys_root / "etc" / "boot-image.prof"
    oat_roots_touched: set[Path] = set()

    # Si un .jar de framework/ a été re-signé, invalider les boot-*.{art,oat,vdex} associés
    touched_framework_jar = any(
        p.suffix.lower() == ".jar" and "framework" in p.parts for p in resigned_packages
    )
    if touched_framework_jar:
        fw_dir = sys_root / "framework"
        for arch_dir in (fw_dir / "arm64", fw_dir / "arm"):
            if not arch_dir.is_dir():
                continue
            for stale in arch_dir.glob("boot-*.*"):
                if stale.suffix in (".art", ".oat", ".vdex"):
                    stale.unlink(missing_ok=True)
                    result.purged_files.append(stale.relative_to(project_root).as_posix())

    for pkg in resigned_packages:
        old_files = find_oat_artifacts_for_package(pkg)
        if old_files:
            oat_roots_touched.add(pkg.parent / "oat")
        for old_f in old_files:
            old_f.unlink(missing_ok=True)
            result.purged_files.append(str(old_f.relative_to(project_root)))

        if result.mode_used == "rebuild_dex2oat" and dex2oat_bin is not None:
            if not boot_image.is_file():
                result.warnings.append(
                    f"boot-image absent ({boot_image}) : {pkg.name} laissé sans oat/ pour régénération au boot."
                )
                continue
            oat_dir = pkg.parent / "oat" / opts.instruction_set
            oat_dir.mkdir(parents=True, exist_ok=True)
            odex = oat_dir / f"{pkg.stem}.odex"
            vdex = oat_dir / f"{pkg.stem}.vdex"
            cmd = [
                str(dex2oat_bin),
                f"--dex-file={pkg}",
                f"--oat-file={odex}",
                f"--output-vdex={vdex}",
                f"--instruction-set={opts.instruction_set}",
                f"--compiler-filter={opts.compiler_filter}",
                f"--boot-image={boot_image}",
                f"--android-root={sys_root}",
                "--runtime-arg", "-Xms64m",
                "--runtime-arg", "-Xmx512m",
            ]
            if target_api >= 36 and bcp_pb.is_file():
                cmd.append(f"--updatable-bcp-packages-file={bcp_pb}")
            if opts.use_project_profiles and boot_prof.is_file():
                cmd.append(f"--profile-file={boot_prof}")
            if opts.generate_art_image:
                cmd.append(f"--app-image-file={oat_dir / (pkg.stem + '.art')}")
            if opts.avoid_storing_invocation:
                cmd.append("--avoid-storing-invocation")

            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if proc.returncode != 0:
                odex.unlink(missing_ok=True)
                vdex.unlink(missing_ok=True)
                result.warnings.append(
                    f"dex2oat a échoué pour {pkg.name} (code {proc.returncode}) : laissé en purge sûre."
                )
            else:
                result.rebuilt_files.append(str(odex.relative_to(project_root)))
                result.rebuilt_files.append(str(vdex.relative_to(project_root)))

    for oat_root in oat_roots_touched:
        _cleanup_empty_dirs(oat_root)

    return result
`;
}

export function buildTrustChainPy(): string {
  return `"""Moteur intelligent de chaîne de confiance par graphe (rôles, sharedUserId, mac_permissions, otacerts)."""

from __future__ import annotations

import os
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes
from defusedxml import ElementTree as SafeET

from src.core.manifest_inspector import ManifestInfo
from src.core.mio_sync import resolve_partition_root
from src.core.signer import read_pem_cert_der_hex

TRUST_ROLES = (
    "platform",
    "shared",
    "media",
    "networkstack",
    "bluetooth",
    "nfc",
    "sdk_sandbox",
    "releasekey",
)


@dataclass
class RoleKeyPair:
    role: str
    cert_pem: Path
    key_pk8: Path
    cert_der_hex: str


@dataclass
class MacRuleIndex:
    sig_to_role: dict[str, str] = field(default_factory=dict)
    sha256_to_role: dict[str, str] = field(default_factory=dict)
    pkg_to_role: dict[str, str] = field(default_factory=dict)


@dataclass
class PackageNode:
    path: Path
    rel_path: str
    is_jar: bool
    is_signed: bool
    old_der_hex: str | None
    old_sha256_list: list[str]
    schemes: list[str]
    manifest: ManifestInfo
    resolved_role: str | None = None


@dataclass
class TrustGraphReport:
    nodes: list[PackageNode] = field(default_factory=list)
    shared_uid_groups: dict[str, list[PackageNode]] = field(default_factory=dict)
    split_shared_uids: list[str] = field(default_factory=list)
    signature_perm_owners: dict[str, str] = field(default_factory=dict)
    broken_sig_perm_links: list[str] = field(default_factory=list)
    role_counts: dict[str, int] = field(default_factory=dict)


def _der_hex_to_sha256(der_hex: str) -> str | None:
    try:
        cert = x509.load_der_x509_certificate(bytes.fromhex(der_hex))
        return cert.fingerprint(hashes.SHA256()).hex()
    except Exception:
        return None


def load_role_keyset(keys_dir: Path, *, preserve_per_role: bool = True) -> dict[str, RoleKeyPair]:
    """Charge une paire distincte par rôle. Zéro repli silencieux quand preserve_per_role=True."""
    keyset: dict[str, RoleKeyPair] = {}
    if preserve_per_role:
        missing: list[str] = []
        for role in TRUST_ROLES:
            c, k = keys_dir / f"{role}.x509.pem", keys_dir / f"{role}.pk8"
            if not (c.is_file() and k.is_file()):
                missing.append(role)
        if missing:
            raise FileNotFoundError(
                f"Clés de rôle manquantes dans {keys_dir} (refus d'écraser la chaîne de confiance) : "
                + ", ".join(missing)
            )
        for role in TRUST_ROLES:
            c, k = keys_dir / f"{role}.x509.pem", keys_dir / f"{role}.pk8"
            keyset[role] = RoleKeyPair(
                role=role,
                cert_pem=c,
                key_pk8=k,
                cert_der_hex=read_pem_cert_der_hex(c),
            )
        return keyset

    fallback_pair: tuple[Path, Path] | None = None
    for candidate in ("releasekey", "platform", "testkey"):
        c, k = keys_dir / f"{candidate}.x509.pem", keys_dir / f"{candidate}.pk8"
        if c.is_file() and k.is_file():
            fallback_pair = (c, k)
            break
    if fallback_pair is None:
        raise FileNotFoundError(f"Aucune paire de clés valide trouvée dans {keys_dir}")
    for role in TRUST_ROLES:
        c, k = fallback_pair
        keyset[role] = RoleKeyPair(
            role=role,
            cert_pem=c,
            key_pk8=k,
            cert_der_hex=read_pem_cert_der_hex(c),
        )
    return keyset


def build_mac_rule_index(mac_files: list[Path]) -> MacRuleIndex:
    """Indexe <signer>, <cert>, <package> et <seinfo> sur toutes les partitions (classique & SAR)."""
    rules = MacRuleIndex()
    for xml_path in mac_files:
        try:
            root = SafeET.parse(xml_path).getroot()
        except Exception:
            continue
        for signer in root.findall(".//signer"):
            sigs: list[str] = []
            top_sig = signer.get("signature", "").lower().strip()
            if top_sig:
                sigs.append(top_sig)
            for cert_el in signer.findall("cert"):
                csig = cert_el.get("signature", "").lower().strip()
                if csig:
                    sigs.append(csig)

            seinfo_el = signer.find("seinfo")
            top_role = (seinfo_el.get("value", "") if seinfo_el is not None else "").lower().strip()
            if top_role in TRUST_ROLES:
                for sig in sigs:
                    rules.sig_to_role[sig] = top_role
                    sha = _der_hex_to_sha256(sig)
                    if sha:
                        rules.sha256_to_role[sha] = top_role

            for pkg_el in signer.findall("package"):
                pname = pkg_el.get("name", "").strip()
                pse = pkg_el.find("seinfo")
                prole = (pse.get("value", "") if pse is not None else top_role).lower().strip()
                if pname and prole in TRUST_ROLES:
                    rules.pkg_to_role[pname] = prole
    return rules


def build_cert_role_index(mac_files: list[Path]) -> dict[str, str]:
    """Compatibilité simple : dictionnaire DER hex -> rôle seinfo."""
    return dict(build_mac_rule_index(mac_files).sig_to_role)


def resolve_package_role(
    old_cert_hex: str | None,
    cert_role_index: dict[str, str],
    *,
    keep_oem_untouched: bool = True,
    sha256_list: list[str] | None = None,
    sha256_role_index: dict[str, str] | None = None,
    package_name: str = "",
    pkg_role_index: dict[str, str] | None = None,
) -> str | None:
    """Résout le rôle cible en croisant DER hex, SHA-256 (v2/v3/v3.1) et règles <package>."""
    if old_cert_hex:
        role = cert_role_index.get(old_cert_hex.lower().strip())
        if role:
            return role
    if sha256_list and sha256_role_index:
        for sha in sha256_list:
            role = sha256_role_index.get(sha.lower().strip())
            if role:
                return role
    if package_name and pkg_role_index and package_name in pkg_role_index:
        return pkg_role_index[package_name]
    return None if keep_oem_untouched else "releasekey"


def build_trust_graph(
    nodes: list[PackageNode],
    mac_rules: MacRuleIndex,
    *,
    keep_oem_untouched: bool = True,
) -> TrustGraphReport:
    """Construit le graphe complet : rôles, cohérence sharedUserId et liens permissions signature."""
    report = TrustGraphReport(nodes=nodes)

    for node in nodes:
        if node.is_jar and not node.is_signed:
            node.resolved_role = None
            continue
        node.resolved_role = resolve_package_role(
            node.old_der_hex,
            mac_rules.sig_to_role,
            keep_oem_untouched=keep_oem_untouched,
            sha256_list=node.old_sha256_list,
            sha256_role_index=mac_rules.sha256_to_role,
            package_name=node.manifest.package_name,
            pkg_role_index=mac_rules.pkg_to_role,
        )
        uid = node.manifest.shared_user_id
        if uid:
            report.shared_uid_groups.setdefault(uid, []).append(node)

    # Cohérence tout-ou-rien par sharedUserId
    for uid, group in report.shared_uid_groups.items():
        roles = {n.resolved_role for n in group}
        if len(roles) > 1:
            non_null = [r for r in roles if r is not None]
            if len(non_null) == 1 and "platform" in non_null:
                # Si l'un des membres est platform, propager platform uniquement si explicitement permis ? Non : signaler conflit !
                report.split_shared_uids.append(f"{uid}:{sorted(str(r) for r in roles)}")
            else:
                report.split_shared_uids.append(f"{uid}:{sorted(str(r) for r in roles)}")

    # Liens de permissions signature
    for node in nodes:
        for perm in node.manifest.defined_signature_permissions:
            report.signature_perm_owners[perm] = node.resolved_role or "preserved"

    for node in nodes:
        my_role = node.resolved_role or "preserved"
        for req in node.manifest.requested_permissions:
            owner_role = report.signature_perm_owners.get(req)
            if owner_role and owner_role != my_role and owner_role != "preserved" and my_role == "preserved":
                report.broken_sig_perm_links.append(f"{node.rel_path}->{req}(owner={owner_role})")

    for node in nodes:
        key = node.resolved_role or "preserved"
        report.role_counts[key] = report.role_counts.get(key, 0) + 1

    return report


def update_otacerts_zip(project_root: Path, release_cert_pem: Path, *, dry_run: bool = False) -> list[str]:
    """Met à jour otacerts.zip (classique & SAR) avec le nouveau certificat releasekey."""
    sys_root = resolve_partition_root(project_root, "system")
    updated: list[str] = []
    candidates = [
        sys_root / "etc" / "security" / "otacerts.zip",
        project_root / "system" / "etc" / "security" / "otacerts.zip",
        project_root / "recovery" / "ramdisk" / "system" / "etc" / "security" / "otacerts.zip",
    ]
    seen: set[Path] = set()
    cert_bytes = release_cert_pem.read_bytes()
    for otazip in candidates:
        if otazip in seen or not otazip.is_file():
            continue
        seen.add(otazip)
        updated.append(otazip.relative_to(project_root).as_posix())
        if dry_run:
            continue
        tmp = otazip.with_suffix(".zip.miosign_tmp")
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("releasekey.x509.pem", cert_bytes)
        os.replace(tmp, otazip)
    return updated
`;
}

export function buildBootloopGuardPy(): string {
  return `"""Garde-fou anti-bootloop exécuté avant resignature et repack Mio-Kitchen (sharedUserId, SAR, APEX, ART)."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from src.core.art_cache import find_oat_artifacts_for_package


@dataclass
class GuardIssue:
    severity: str  # blocker | warning
    code: str
    message: str


@dataclass
class GuardReport:
    issues: list[GuardIssue] = field(default_factory=list)

    @property
    def blockers(self) -> list[GuardIssue]:
        return [i for i in self.issues if i.severity == "blocker"]

    @property
    def warnings(self) -> list[GuardIssue]:
        return [i for i in self.issues if i.severity == "warning"]

    @property
    def ready(self) -> bool:
        return len(self.blockers) == 0


def run_preflight_guard(
    project_root: Path,
    packages: list[Path],
    *,
    art_mode: str,
    v2_enabled: bool,
    v3_enabled: bool,
    mac_files: list[Path],
    split_shared_uids: list[str] | None = None,
    broken_sig_perm_links: list[str] | None = None,
) -> GuardReport:
    report = GuardReport()

    if not (project_root / "config").is_dir():
        report.issues.append(GuardIssue("blocker", "NO_MIO_CONFIG", "Dossier config/ Mio-Kitchen absent."))

    apex_targets = [p for p in packages if p.suffix.lower() in (".apex", ".capex")]
    if apex_targets:
        report.issues.append(
            GuardIssue(
                "blocker",
                "APEX_UNSAFE",
                f"{len(apex_targets)} module(s) APEX/CAPEX inclus : risque de bootloop apexd sans apexer+avbtool.",
            )
        )

    if not (v2_enabled or v3_enabled):
        report.issues.append(
            GuardIssue(
                "blocker",
                "MISSING_V2_V3",
                "Aucun schéma v2/v3 activé : Android 11-17 refusera les APK système au boot.",
            )
        )

    if not mac_files:
        report.issues.append(
            GuardIssue(
                "blocker",
                "NO_MAC_PERMISSIONS",
                "Aucun fichier *_mac_permissions.xml détecté (classique ou SAR) : SELinux bloquera les apps système.",
            )
        )

    if split_shared_uids:
        report.issues.append(
            GuardIssue(
                "blocker",
                "SHARED_UID_SPLIT",
                f"Groupes sharedUserId divisés entre plusieurs clés ({', '.join(split_shared_uids[:5])}).",
            )
        )

    if broken_sig_perm_links:
        report.issues.append(
            GuardIssue(
                "warning",
                "SIG_PERM_MISMATCH",
                f"{len(broken_sig_perm_links)} lien(s) de permission signature à vérifier : {broken_sig_perm_links[:3]}",
            )
        )

    if art_mode == "keep_unchanged":
        oat_hits = sum(len(find_oat_artifacts_for_package(p)) for p in packages)
        if oat_hits > 0:
            report.issues.append(
                GuardIssue(
                    "blocker",
                    "ART_STALE",
                    f"{oat_hits} fichier(s) .odex/.vdex/.art seraient laissés obsolètes : risque élevé de bootloop.",
                )
            )

    return report
`;
}

export function buildMacPermissionsPy(): string {
  return `"""Mise à jour sécurisée de TOUS les mac_permissions.xml (defusedxml, multi-partitions & SAR)."""

from __future__ import annotations

import os
import re
from pathlib import Path

from defusedxml import ElementTree as SafeET

from src.core.mio_sync import resolve_partition_root

SIG_ATTR_RE = re.compile(r'(signature\\s*=\\s*["\\'])([0-9a-fA-F]+)(["\\'])')


def find_all_mac_permissions(project_root: Path, partitions: list[str]) -> list[Path]:
    """Trouve *_mac_permissions*.xml en arborescence classique ET System-As-Root (system/system/etc/selinux)."""
    found: list[Path] = []
    seen: set[Path] = set()
    for part in partitions:
        candidates = [project_root / part / "etc" / "selinux"]
        if part == "system":
            candidates.insert(0, resolve_partition_root(project_root, "system") / "etc" / "selinux")
        for selinux_dir in candidates:
            if not selinux_dir.is_dir():
                continue
            for xml_path in sorted(selinux_dir.glob("*mac_permissions*.xml")):
                resolved = xml_path.resolve()
                if resolved not in seen:
                    seen.add(resolved)
                    found.append(xml_path)
    return found


def update_mac_permissions_signatures(
    xml_files: list[Path],
    cert_hex_map: dict[str, str],
    *,
    dry_run: bool = False,
) -> dict[str, int]:
    """Remplace les attributs signature="<OLD_HEX>" par "<NEW_HEX>" en préservant les commentaires et le formatage."""
    normalized_map = {k.lower().strip(): v.lower().strip() for k, v in cert_hex_map.items()}
    updates: dict[str, int] = {}

    for xml_path in xml_files:
        # Validation structurelle préalable anti-XXE
        SafeET.parse(xml_path)
        raw_text = xml_path.read_text(encoding="utf-8")
        count = 0

        def _replace(match: re.Match[str]) -> str:
            nonlocal count
            prefix, sig_val, suffix = match.group(1), match.group(2).lower(), match.group(3)
            new_sig = normalized_map.get(sig_val)
            if new_sig and new_sig != sig_val:
                count += 1
                return f"{prefix}{new_sig}{suffix}"
            return match.group(0)

        new_text = SIG_ATTR_RE.sub(_replace, raw_text)
        updates[str(xml_path)] = count
        if count > 0 and not dry_run:
            # Re-validation XML avant écriture atomique
            SafeET.fromstring(new_text.encode("utf-8"))
            tmp = xml_path.with_suffix(".xml.miosign_tmp")
            tmp.write_text(new_text, encoding="utf-8")
            os.replace(tmp, xml_path)

    return updates
`;
}

export function buildPipelinePy(): string {
  return `"""Pipeline complet MioSign : Miroir -> Graphe de confiance -> Garde-fou -> Signature parallèle -> SELinux/otacerts -> ART -> Sync Mio-Kitchen."""

from __future__ import annotations

import json
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable

from src.core.art_cache import ArtOptions, discover_art_environment, process_art_for_packages
from src.core.bootloop_guard import run_preflight_guard
from src.core.mac_permissions import find_all_mac_permissions, update_mac_permissions_signatures
from src.core.manifest_inspector import inspect_apk_manifest
from src.core.mio_sync import (
    create_mio_mirror,
    detect_mio_partitions,
    detect_partition_fs_type,
    synchronize_partition,
    verify_mirror_symlinks,
)
from src.core.signer import (
    SignConfig,
    extract_primary_cert_identity,
    has_existing_signature,
    sign_package_atomic,
)
from src.core.trust_chain import (
    PackageNode,
    build_mac_rule_index,
    build_trust_graph,
    load_role_keyset,
    update_otacerts_zip,
)

LogFn = Callable[[str], None]


@dataclass
class PipelineSummary:
    dry_run: bool
    output_mode: str = "mirror"
    source_project: str = ""
    working_project: str = ""
    partitions: list[str] = field(default_factory=list)
    partition_fs_types: dict[str, str] = field(default_factory=dict)
    signed_count: int = 0
    skipped_unsigned_jars: int = 0
    skipped_apex_count: int = 0
    skipped_oem_count: int = 0
    role_counts: dict[str, int] = field(default_factory=dict)
    split_shared_uids: list[str] = field(default_factory=list)
    broken_sig_perm_links: list[str] = field(default_factory=list)
    symlinks_verified: int = 0
    mac_updates: dict[str, int] = field(default_factory=dict)
    otacerts_updated: list[str] = field(default_factory=list)
    art_mode_used: str = ""
    art_purged: int = 0
    art_rebuilt: int = 0
    warnings: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)


def scan_trust_graph(
    project_root: Path,
    sign_cfg: SignConfig,
    *,
    keep_oem_untouched: bool = True,
):
    """Analyse complète en lecture seule : partitions, SAR, mac_permissions, manifestes AXML et certificats v1/v2/v3."""
    partitions = detect_mio_partitions(project_root)
    mac_files = find_all_mac_permissions(project_root, partitions)
    mac_rules = build_mac_rule_index(mac_files)
    candidates: list[Path] = []
    apex_count = 0

    for part in partitions:
        root = project_root / part
        for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
            for fname in filenames:
                fp = Path(dirpath) / fname
                if fp.is_symlink():
                    continue
                suf = fp.suffix.lower()
                if suf in (".apk", ".jar"):
                    candidates.append(fp)
                elif suf in (".apex", ".capex"):
                    apex_count += 1

    nodes: list[PackageNode] = []
    for pkg in candidates:
        is_jar = pkg.suffix.lower() == ".jar"
        signed = has_existing_signature(pkg)
        old_hex: str | None = None
        sha_list: list[str] = []
        schemes: list[str] = []
        if signed:
            old_hex, sha_list, schemes = extract_primary_cert_identity(sign_cfg, pkg)
        manifest = inspect_apk_manifest(pkg) if not is_jar else inspect_apk_manifest(pkg)
        nodes.append(
            PackageNode(
                path=pkg,
                rel_path=pkg.relative_to(project_root).as_posix(),
                is_jar=is_jar,
                is_signed=signed,
                old_der_hex=old_hex,
                old_sha256_list=sha_list,
                schemes=schemes,
                manifest=manifest,
            )
        )

    graph = build_trust_graph(nodes, mac_rules, keep_oem_untouched=keep_oem_untouched)
    return partitions, mac_files, mac_rules, graph, apex_count


def run_full_pipeline(
    project_root: Path,
    keys_dir: Path,
    sign_cfg: SignConfig,
    art_opts: ArtOptions,
    *,
    output_mode: str = "mirror",
    output_project: Path | None = None,
    overwrite_mirror: bool = False,
    preserve_per_role: bool = True,
    keep_oem_untouched: bool = True,
    dry_run: bool = False,
    backup: bool = True,
    log: LogFn = print,
) -> PipelineSummary:
    target_root = project_root
    mirror_created = False
    if output_mode == "mirror" and not dry_run:
        mirror_dst = output_project or project_root.with_name(f"{project_root.name}_miosign")
        target_root = create_mio_mirror(project_root, mirror_dst, overwrite=overwrite_mirror)
        mirror_created = True
        log(f"[MIROIR] Projet Mio-Kitchen cloné (100% symlinks vérifiés) : {target_root}")

    summary = PipelineSummary(
        dry_run=dry_run,
        output_mode=output_mode,
        source_project=str(project_root),
        working_project=str(target_root),
    )

    partitions, mac_files, mac_rules, graph, apex_count = scan_trust_graph(
        target_root, sign_cfg, keep_oem_untouched=keep_oem_untouched
    )
    summary.partitions = partitions
    summary.skipped_apex_count = apex_count
    summary.role_counts = graph.role_counts
    summary.split_shared_uids = graph.split_shared_uids
    summary.broken_sig_perm_links = graph.broken_sig_perm_links

    for p in partitions:
        summary.partition_fs_types[p] = detect_partition_fs_type(target_root, p)

    art_env = discover_art_environment(target_root, art_opts)
    log(
        f"[ART-SCAN] root={art_env.android_root} · SDK={art_env.api_level or '?'} · arch={art_env.instruction_set} · "
        f"boot={len(art_env.boot_images)} · classpaths={len(art_env.classpath_files)} · oat={art_env.oat_files_count}"
    )

    candidates = [n.path for n in graph.nodes]
    guard = run_preflight_guard(
        target_root,
        candidates,
        art_mode=art_opts.mode,
        v2_enabled=sign_cfg.v2,
        v3_enabled=sign_cfg.v3 or sign_cfg.v3_1,
        mac_files=mac_files,
        split_shared_uids=graph.split_shared_uids,
        broken_sig_perm_links=graph.broken_sig_perm_links,
    )
    for w in guard.warnings:
        summary.warnings.append(f"[{w.code}] {w.message}")
        log(f"[ALERTE] [{w.code}] {w.message}")

    if not guard.ready:
        for issue in guard.blockers:
            msg = f"[{issue.code}] {issue.message}"
            summary.errors.append(msg)
            log(f"[BLOCAGE] {msg}")
        return summary

    role_keys = load_role_keyset(keys_dir, preserve_per_role=preserve_per_role)
    cert_map: dict[str, str] = {}
    to_sign: list[PackageNode] = []

    for node in graph.nodes:
        if node.is_jar and not node.is_signed:
            summary.skipped_unsigned_jars += 1
            continue
        if node.resolved_role is None:
            summary.skipped_oem_count += 1
            log(f"[OEM] Conservé intact : {node.rel_path}")
            continue
        pair = role_keys[node.resolved_role]
        if node.old_der_hex:
            cert_map[node.old_der_hex] = pair.cert_der_hex
        to_sign.append(node)

    if dry_run:
        for node in to_sign:
            log(f"[DRY-RUN SIGN:{node.resolved_role}] {node.rel_path}")
            summary.signed_count += 1
    else:
        max_workers = max(1, min(sign_cfg.workers, len(to_sign) or 1))
        if max_workers == 1:
            for node in to_sign:
                pair = role_keys[node.resolved_role]  # type: ignore[index]
                sign_package_atomic(sign_cfg, node.path, pair.cert_pem, pair.key_pk8, is_jar=node.is_jar)
                log(f"[SIGNED:{node.resolved_role}] {node.rel_path}")
                summary.signed_count += 1
        else:
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                futs = {
                    pool.submit(
                        sign_package_atomic,
                        sign_cfg,
                        node.path,
                        role_keys[node.resolved_role].cert_pem,  # type: ignore[index]
                        role_keys[node.resolved_role].key_pk8,  # type: ignore[index]
                        is_jar=node.is_jar,
                    ): node
                    for node in to_sign
                }
                for fut in as_completed(futs):
                    node = futs[fut]
                    fut.result()
                    log(f"[SIGNED:{node.resolved_role}] {node.rel_path}")
                    summary.signed_count += 1

    resigned = [n.path for n in to_sign]

    # Mapping 1-à-1 par rôle dans tous les mac_permissions.xml (classique & SAR)
    for old_sig, role in mac_rules.sig_to_role.items():
        if role in role_keys:
            cert_map[old_sig] = role_keys[role].cert_der_hex
    summary.mac_updates = update_mac_permissions_signatures(mac_files, cert_map, dry_run=dry_run)
    log(f"[SELINUX] mac_permissions.xml traités (mapping 1-à-1) : {len(summary.mac_updates)}")

    # Mise à jour atomique d'otacerts.zip
    summary.otacerts_updated = update_otacerts_zip(target_root, role_keys["releasekey"].cert_pem, dry_run=dry_run)
    if summary.otacerts_updated:
        log(f"[OTA] otacerts.zip mis à jour : {summary.otacerts_updated}")

    if not dry_run:
        art_res = process_art_for_packages(target_root, resigned, art_opts)
        summary.art_mode_used = art_res.mode_used
        summary.art_purged = len(art_res.purged_files)
        summary.art_rebuilt = len(art_res.rebuilt_files)
        summary.warnings.extend(art_res.warnings)
    else:
        summary.art_mode_used = f"{art_opts.mode} (dry-run)"

    for part in partitions:
        rep = synchronize_partition(
            target_root,
            part,
            fs_type=summary.partition_fs_types[part],
            backup=backup,
            dry_run=dry_run,
        )
        log(
            f"[MIO {part} ({rep.fs_type})] +{len(rep.added_fs)}/-{len(rep.removed_fs)} fs_config · "
            f"+{len(rep.added_contexts)}/-{len(rep.removed_contexts)} contexts · "
            f"symlinks={rep.preserved_symlinks} · size={rep.new_size_bytes}"
        )

    if mirror_created:
        count, diffs = verify_mirror_symlinks(project_root, target_root)
        summary.symlinks_verified = count
        if diffs:
            summary.errors.append(f"Divergence symlinks détectée : {diffs[:5]}")
        else:
            marker = target_root / ".miosign_incomplete"
            marker.unlink(missing_ok=True)

    if not dry_run:
        report_path = target_root / "config" / "miosign_last_report.json"
        report_path.write_text(json.dumps(asdict(summary), indent=2, ensure_ascii=False), encoding="utf-8")
        log(f"[RAPPORT] Enregistré dans {report_path}")

    return summary
`;
}

export function buildKeystorePy(state: WorkspaceState): string {
  return `"""Génération de clés Android (.pk8 + .x509.pem) via cryptography (zéro openssl CLI)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.x509.oid import NameOID

DEFAULT_KEY_NAMES = (
    "platform",
    "shared",
    "media",
    "networkstack",
    "releasekey",
    "testkey",
    "bluetooth",
    "nfc",
    "sdk_sandbox",
)


def generate_keypair(
    out_dir: Path,
    key_name: str,
    *,
    algorithm: str = ${pyStr(state.keystore.keyAlgorithm)},
    common_name: str = ${pyStr(state.keystore.subjectCn)},
    validity_days: int = ${state.keystore.validityDays},
) -> tuple[Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    if algorithm == "EC-P256":
        private_key = ec.generate_private_key(ec.SECP256R1())
    elif algorithm == "RSA-4096":
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=4096)
    else:
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, f"{common_name} ({key_name})"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "MioSign Custom Build"),
    ])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now)
        .not_valid_after(now + timedelta(days=validity_days))
        .sign(private_key, hashes.SHA256())
    )

    pem_path = out_dir / f"{key_name}.x509.pem"
    pk8_path = out_dir / f"{key_name}.pk8"
    pem_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    pk8_path.write_bytes(
        private_key.private_bytes(
            encoding=serialization.Encoding.DER,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    pk8_path.chmod(0o600)
    return pk8_path, pem_path


def generate_full_keyset(out_dir: Path, **kwargs: object) -> list[tuple[Path, Path]]:
    return [generate_keypair(out_dir, name, **kwargs) for name in DEFAULT_KEY_NAMES]
`;
}

export function buildCliPy(): string {
  return `"""Interface en ligne de commande MioSign (/usr/bin/rom-resigner) avec support miosign.config.json."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from src.core.art_cache import ArtOptions, discover_art_environment, process_art_for_packages
from src.core.keystore import generate_full_keyset
from src.core.mac_permissions import find_all_mac_permissions
from src.core.mio_sync import assemble_hybrid_mio_project, detect_mio_partitions, synchronize_partition
from src.core.pipeline import run_full_pipeline, scan_trust_graph
from src.core.signer import SignConfig

DEFAULT_BASE = Path("/opt/rom-resigner")


def _load_json_config(config_path: Path | None) -> dict:
    if config_path is None:
        local = Path("miosign.config.json")
        config_path = local if local.is_file() else None
    if config_path is None or not config_path.is_file():
        return {}
    return json.loads(config_path.read_text(encoding="utf-8"))


def _build_sign_cfg(data: dict, *, workers: int | None = None, page_align_16k: bool | None = None) -> SignConfig:
    ks = data.get("keystore", {})
    schemes = set(ks.get("schemes", ["v1", "v2", "v3", "v3.1"]))
    return SignConfig(
        java_bin=DEFAULT_BASE / "runtime" / "jre" / "bin" / "java",
        apksigner_jar=DEFAULT_BASE / "tools" / "apksigner.jar",
        signapk_jar=DEFAULT_BASE / "tools" / "signapk.jar",
        zipalign_bin=DEFAULT_BASE / "tools" / "zipalign",
        conscrypt_lib_dir=DEFAULT_BASE / "tools" / "lib",
        jvm_heap_mb=int(ks.get("jvmHeapMb", 2048)),
        workers=int(workers or ks.get("workers", 4)),
        v1="v1" in schemes,
        v2="v2" in schemes,
        v3="v3" in schemes,
        v3_1="v3.1" in schemes,
        v4="v4" in schemes,
        page_align_4k=bool(ks.get("pageAlign4k", True)),
        page_align_16k=bool(ks.get("pageAlign16k", True) if page_align_16k is None else page_align_16k),
    )


def _build_art_opts(data: dict, *, mode_override: str | None = None) -> ArtOptions:
    art = data.get("art", {})
    return ArtOptions(
        mode=mode_override or str(art.get("mode", "purge_safe")),
        api_level=int(art.get("apiLevel", data.get("apiLevel", 36))),
        instruction_set=str(art.get("instructionSet", data.get("deviceArch", "arm64"))),
        compiler_filter=str(art.get("compilerFilter", "speed-profile")),
        boot_image_name=str(art.get("bootImageName", "boot.art")),
        generate_art_image=bool(art.get("generateArtProfile", True)),
        avoid_storing_invocation=bool(art.get("avoidStoringInvocation", True)),
        use_project_profiles=bool(art.get("useProjectProfiles", True)),
        host_art_dir=Path(str(art.get("hostArtDir", "/opt/rom-resigner/art-host"))),
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="rom-resigner",
        description="Resignature Android 12–17 durcie, miroir Mio-Kitchen, graphe de chaîne de confiance & ART/dex2oat",
    )
    parser.add_argument("--config", type=Path, default=None, help="Fichier miosign.config.json")
    sub = parser.add_subparsers(dest="command", required=True)

    p_scan = sub.add_parser("scan", help="Analyse un projet Mio-Kitchen unpacké")
    p_scan.add_argument("project", type=Path)

    p_graph = sub.add_parser("trust-graph", help="Analyse le graphe complet de chaîne de confiance (sharedUserId, SELinux, v1/v2/v3)")
    p_graph.add_argument("project", type=Path)
    p_graph.add_argument("--resign-oem", action="store_true")

    p_scan_art = sub.add_parser("scan-art", help="Fouille le projet pour lister les éléments ART/dex2oat (SAR compatible)")
    p_scan_art.add_argument("project", type=Path)

    p_run = sub.add_parser("run", help="Exécute le pipeline complet (miroir par défaut)")
    p_run.add_argument("project", type=Path)
    p_run.add_argument("--keys", type=Path, required=True, help="Dossier contenant les clés par rôle (.pk8/.x509.pem)")
    p_run.add_argument("--output-project", type=Path, default=None, help="Destination du projet miroir Mio-Kitchen")
    p_run.add_argument("--overwrite-mirror", action="store_true")
    p_run.add_argument("--in-place", action="store_true", help="Modifier le projet source sur place (backup config/)")
    p_run.add_argument("--single-key", action="store_true", help="Désactive la séparation stricte par rôle")
    p_run.add_argument("--resign-oem", action="store_true", help="Inclure les APK OEM/tiers non mappés")
    p_run.add_argument("--workers", type=int, default=None)
    p_run.add_argument("--no-page-align-16k", action="store_true")
    p_run.add_argument("--art-mode", choices=("purge_safe", "rebuild_dex2oat"), default=None)
    p_run.add_argument("--dry-run", action="store_true")
    p_run.add_argument("--no-backup", action="store_true")

    p_sync = sub.add_parser("sync", help="Synchronise fs_config, file_contexts et size.txt")
    p_sync.add_argument("project", type=Path)
    p_sync.add_argument("--dry-run", action="store_true")
    p_sync.add_argument("--no-backup", action="store_true")

    p_keys = sub.add_parser("keygen", help="Génère un trousseau complet par rôle (.pk8/.x509.pem)")
    p_keys.add_argument("out_dir", type=Path)
    p_keys.add_argument("--algo", choices=("RSA-2048", "RSA-4096", "EC-P256"), default="RSA-4096")

    p_art = sub.add_parser("art", help="Purge sûre ou régénération hors ligne dex2oat")
    p_art.add_argument("project", type=Path)
    p_art.add_argument("--mode", choices=("purge_safe", "rebuild_dex2oat"), default="purge_safe")

    p_compose = sub.add_parser("compose", help="Assemble un projet Mio-Kitchen hybride (mix de partitions multi-ROM)")
    p_compose.add_argument("--out", type=Path, required=True, help="Dossier du projet hybride à créer")
    p_compose.add_argument("--base", type=Path, default=None, help="Projet hôte pour boot/dtbo/config (ex. tucana)")
    p_compose.add_argument("--system", type=Path, default=None)
    p_compose.add_argument("--system-ext", type=Path, default=None)
    p_compose.add_argument("--product", type=Path, default=None)
    p_compose.add_argument("--vendor", type=Path, default=None)
    p_compose.add_argument("--odm", type=Path, default=None)
    p_compose.add_argument("--system-dlkm", type=Path, default=None)
    p_compose.add_argument("--vendor-dlkm", type=Path, default=None)
    p_compose.add_argument("--overwrite", action="store_true")

    args = parser.parse_args()
    cfg_data = _load_json_config(args.config)

    if args.command == "scan":
        parts = detect_mio_partitions(args.project)
        macs = find_all_mac_permissions(args.project, parts)
        print(f"Partitions détectées : {', '.join(parts) or 'aucune'}")
        print(f"Fichiers mac_permissions.xml : {len(macs)}")
        return 0

    if args.command == "trust-graph":
        parts, macs, _rules, graph, apex_count = scan_trust_graph(
            args.project,
            _build_sign_cfg(cfg_data),
            keep_oem_untouched=not args.resign_oem,
        )
        print(f"Partitions={parts} · mac_permissions={len(macs)} · APEX protégés={apex_count}")
        print(f"Rôles détectés : {graph.role_counts}")
        print(f"Groupes sharedUserId : {len(graph.shared_uid_groups)} (conflits={len(graph.split_shared_uids)})")
        if graph.split_shared_uids:
            print(f"Conflits sharedUserId : {graph.split_shared_uids}")
        if graph.broken_sig_perm_links:
            print(f"Alertes permissions signature : {graph.broken_sig_perm_links[:5]}")
        return 1 if graph.split_shared_uids else 0

    if args.command == "scan-art":
        env = discover_art_environment(args.project, _build_art_opts(cfg_data))
        print(f"Racine système : {env.android_root}")
        print(f"SDK détecté : {env.api_level or 'inconnu'} ({env.instruction_set})")
        print(f"Boot images : {', '.join(env.boot_images) or 'aucune'}")
        print(f"Classpaths : {', '.join(env.classpath_files) or 'aucun'}")
        print(f"APEX ART : {', '.join(env.art_apex_files) or 'aucun'}")
        print(f"Profils baseline (.prof) : {len(env.profile_files)}")
        print(f"Artefacts oat/ (.odex/.vdex/.art) : {env.oat_files_count}")
        print(f"dex2oat hôte : {env.host_dex2oat or 'absent (repli purge_safe)'}")
        return 0

    if args.command == "run":
        mode = "in_place" if args.in_place else "mirror"
        ks_data = cfg_data.get("keystore", {})
        preserve_per_role = False if args.single_key else bool(ks_data.get("preservePerRoleKeys", True))
        keep_oem = False if args.resign_oem else bool(ks_data.get("keepOemUntouched", True))
        sign_cfg = _build_sign_cfg(
            cfg_data,
            workers=args.workers,
            page_align_16k=False if args.no_page_align_16k else None,
        )
        summary = run_full_pipeline(
            args.project,
            args.keys,
            sign_cfg,
            _build_art_opts(cfg_data, mode_override=args.art_mode),
            output_mode=mode,
            output_project=args.output_project,
            overwrite_mirror=args.overwrite_mirror,
            preserve_per_role=preserve_per_role,
            keep_oem_untouched=keep_oem,
            dry_run=args.dry_run,
            backup=not args.no_backup,
        )
        return 1 if summary.errors else 0

    if args.command == "sync":
        parts = detect_mio_partitions(args.project)
        for p in parts:
            rep = synchronize_partition(
                args.project,
                p,
                backup=not args.no_backup,
                dry_run=args.dry_run,
            )
            print(
                f"[{p} ({rep.fs_type})] +{len(rep.added_fs)}/-{len(rep.removed_fs)} fs_config · "
                f"+{len(rep.added_contexts)}/-{len(rep.removed_contexts)} contexts · "
                f"symlinks={rep.preserved_symlinks} · size={rep.new_size_bytes}"
            )
        return 0

    if args.command == "keygen":
        pairs = generate_full_keyset(args.out_dir, algorithm=args.algo)
        print(f"{len(pairs)} paires générées dans {args.out_dir}")
        return 0

    if args.command == "art":
        parts = detect_mio_partitions(args.project)
        targets: list[Path] = []
        for p in parts:
            targets.extend((args.project / p).rglob("*.apk"))
            targets.extend((args.project / p).rglob("*.jar"))
        res = process_art_for_packages(args.project, targets, _build_art_opts(cfg_data, mode_override=args.mode))
        print(f"Mode utilisé : {res.mode_used} · purgés={len(res.purged_files)} · compilés={len(res.rebuilt_files)}")
        for w in res.warnings:
            print(f"Avertissement : {w}")
        return 0

    if args.command == "compose":
        sources: dict[str, Path] = {}
        mapping = (
            ("system", args.system),
            ("system_ext", args.system_ext),
            ("product", args.product),
            ("vendor", args.vendor),
            ("odm", args.odm),
            ("system_dlkm", args.system_dlkm),
            ("vendor_dlkm", args.vendor_dlkm),
        )
        for name, val in mapping:
            if val is not None:
                sources[name] = val
        manifest = assemble_hybrid_mio_project(
            sources,
            args.out,
            base_project=args.base,
            overwrite=args.overwrite,
        )
        print(
            f"Projet hybride créé : {manifest['dest_project']} · "
            f"partitions={list(manifest['partitions'].keys())} · "
            f"symlinks vérifiés={manifest['symlinks_verified']}"
        )
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

export function buildGuiMainWindowPy(): string {
  return `"""Interface graphique Linux PySide6 complète pour MioSign (/usr/bin/rom-resigner-gui)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from PySide6.QtCore import QThread, Signal
from PySide6.QtWidgets import (
    QApplication,
    QCheckBox,
    QComboBox,
    QFileDialog,
    QGroupBox,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QMainWindow,
    QMessageBox,
    QProgressBar,
    QPushButton,
    QScrollArea,
    QSpinBox,
    QTextEdit,
    QVBoxLayout,
    QWidget,
)

from src.core.art_cache import ArtOptions, discover_art_environment
from src.core.keystore import generate_full_keyset
from src.core.mio_sync import assemble_hybrid_mio_project, detect_mio_partitions, synchronize_partition
from src.core.pipeline import run_full_pipeline, scan_trust_graph
from src.core.signer import SignConfig

DEFAULT_BASE = Path("/opt/rom-resigner")


def _default_sign_cfg(*, workers: int = 4, page_align_16k: bool = True) -> SignConfig:
    return SignConfig(
        java_bin=DEFAULT_BASE / "runtime" / "jre" / "bin" / "java",
        apksigner_jar=DEFAULT_BASE / "tools" / "apksigner.jar",
        signapk_jar=DEFAULT_BASE / "tools" / "signapk.jar",
        zipalign_bin=DEFAULT_BASE / "tools" / "zipalign",
        conscrypt_lib_dir=DEFAULT_BASE / "tools" / "lib",
        workers=workers,
        page_align_16k=page_align_16k,
    )


class PipelineWorker(QThread):
    log_line = Signal(str)
    finished_ok = Signal(bool, str)

    def __init__(
        self,
        project: Path,
        keys_dir: Path,
        output_mode: str,
        output_project: Path | None,
        art_mode: str,
        preserve_per_role: bool,
        keep_oem_untouched: bool,
        page_align_16k: bool,
        workers: int,
        dry_run: bool,
        backup: bool,
    ) -> None:
        super().__init__()
        self.project = project
        self.keys_dir = keys_dir
        self.output_mode = output_mode
        self.output_project = output_project
        self.art_mode = art_mode
        self.preserve_per_role = preserve_per_role
        self.keep_oem_untouched = keep_oem_untouched
        self.page_align_16k = page_align_16k
        self.workers = workers
        self.dry_run = dry_run
        self.backup = backup

    def run(self) -> None:
        try:
            summary = run_full_pipeline(
                self.project,
                self.keys_dir,
                _default_sign_cfg(workers=self.workers, page_align_16k=self.page_align_16k),
                ArtOptions(mode=self.art_mode),
                output_mode=self.output_mode,
                output_project=self.output_project,
                preserve_per_role=self.preserve_per_role,
                keep_oem_untouched=self.keep_oem_untouched,
                dry_run=self.dry_run,
                backup=self.backup,
                log=self.log_line.emit,
            )
            if summary.errors:
                self.finished_ok.emit(False, "\\n".join(summary.errors))
            else:
                self.finished_ok.emit(
                    True,
                    f"Terminé ({summary.output_mode}) : {summary.signed_count} paquets · "
                    f"symlinks={summary.symlinks_verified} · ART={summary.art_mode_used}.",
                )
        except Exception as exc:
            self.finished_ok.emit(False, str(exc))


class MioSignWindow(QMainWindow):
    def __init__(self) -> None:
        super().__init__()
        self.setWindowTitle("MioSign — Android 12–17, Miroir Mio-Kitchen & Graphe de Confiance")
        self.resize(1040, 740)
        self.worker: PipelineWorker | None = None

        root = QWidget()
        layout = QVBoxLayout(root)

        # Compositeur hybride multi-ROM (un sélecteur de dossier par partition)
        hybrid_box = QGroupBox("Compositeur hybride multi-ROM (1 dossier par partition : ex. Davinci + Tucana)")
        hybrid_layout = QVBoxLayout(hybrid_box)
        self.hybrid_part_edits: dict[str, QLineEdit] = {}
        for part_name, hint in (
            ("system", "Portage (ex. davinci/system)"),
            ("system_ext", "Portage (ex. davinci/system_ext)"),
            ("product", "Portage (ex. davinci/product)"),
            ("vendor", "Base hôte (ex. tucana/vendor)"),
            ("odm", "Base hôte (ex. tucana/odm)"),
            ("system_dlkm", "Optionnel (base hôte)"),
            ("vendor_dlkm", "Optionnel (base hôte)"),
        ):
            r = QHBoxLayout()
            edit = QLineEdit()
            edit.setPlaceholderText(hint)
            btn = QPushButton("Parcourir…")
            btn.clicked.connect(lambda _checked=False, n=part_name: self._browse_partition(n))
            lbl = QLabel(f"{part_name} :")
            lbl.setMinimumWidth(96)
            r.addWidget(lbl)
            r.addWidget(edit, 1)
            r.addWidget(btn)
            hybrid_layout.addLayout(r)
            self.hybrid_part_edits[part_name] = edit

        row_base = QHBoxLayout()
        self.hybrid_base_edit = QLineEdit()
        self.hybrid_base_edit.setPlaceholderText("Projet hôte (ex. tucana) pour copier boot.img/dtbo.img/config/…")
        btn_base = QPushButton("Base hôte…")
        btn_base.clicked.connect(self._browse_hybrid_base)
        self.hybrid_out_edit = QLineEdit()
        self.hybrid_out_edit.setPlaceholderText("Dossier du nouveau projet hybride Mio-Kitchen…")
        btn_hout = QPushButton("Sortie hybride…")
        btn_hout.clicked.connect(self._browse_hybrid_out)
        btn_compose = QPushButton("Assembler projet hybride")
        btn_compose.clicked.connect(self._compose_hybrid)
        row_base.addWidget(self.hybrid_base_edit, 1)
        row_base.addWidget(btn_base)
        row_base.addWidget(self.hybrid_out_edit, 1)
        row_base.addWidget(btn_hout)
        row_base.addWidget(btn_compose)
        hybrid_layout.addLayout(row_base)
        layout.addWidget(hybrid_box)

        row_proj = QHBoxLayout()
        self.proj_edit = QLineEdit()
        self.proj_edit.setPlaceholderText("Dossier du projet Mio-Kitchen source unpacké…")
        btn_browse_proj = QPushButton("Parcourir projet…")
        btn_browse_proj.clicked.connect(self._browse_project)
        row_proj.addWidget(QLabel("Projet source :"))
        row_proj.addWidget(self.proj_edit, 1)
        row_proj.addWidget(btn_browse_proj)
        layout.addLayout(row_proj)

        row_mode = QHBoxLayout()
        self.mode_combo = QComboBox()
        self.mode_combo.addItem("Mode miroir (nouveau projet Mio-Kitchen recommandé)", "mirror")
        self.mode_combo.addItem("Sur place (sauvegarde config/ obligatoire)", "in_place")
        self.out_edit = QLineEdit()
        self.out_edit.setPlaceholderText("Dossier miroir (par défaut : <source>_miosign)…")
        btn_browse_out = QPushButton("Destination…")
        btn_browse_out.clicked.connect(self._browse_out)
        row_mode.addWidget(QLabel("Sortie :"))
        row_mode.addWidget(self.mode_combo)
        row_mode.addWidget(self.out_edit, 1)
        row_mode.addWidget(btn_browse_out)
        layout.addLayout(row_mode)

        row_keys = QHBoxLayout()
        self.keys_edit = QLineEdit()
        self.keys_edit.setPlaceholderText("Dossier des clés par rôle (.pk8 / .x509.pem)…")
        btn_browse_keys = QPushButton("Parcourir clés…")
        btn_browse_keys.clicked.connect(self._browse_keys)
        btn_gen_keys = QPushButton("Générer clés par rôle…")
        btn_gen_keys.clicked.connect(self._generate_keys)
        row_keys.addWidget(QLabel("Dossier clés :"))
        row_keys.addWidget(self.keys_edit, 1)
        row_keys.addWidget(btn_browse_keys)
        row_keys.addWidget(btn_gen_keys)
        layout.addLayout(row_keys)

        row_opts = QHBoxLayout()
        self.art_combo = QComboBox()
        self.art_combo.addItem("purge_safe (boot sûr recommandé)", "purge_safe")
        self.art_combo.addItem("rebuild_dex2oat (avancé)", "rebuild_dex2oat")
        self.chk_per_role = QCheckBox("Clés par rôle strictes")
        self.chk_per_role.setChecked(True)
        self.chk_keep_oem = QCheckBox("Protéger OEM/GMS")
        self.chk_keep_oem.setChecked(True)
        self.chk_16k = QCheckBox("Alignement 16 Ko")
        self.chk_16k.setChecked(True)
        self.chk_backup = QCheckBox("Backup config/")
        self.chk_backup.setChecked(True)
        self.spin_workers = QSpinBox()
        self.spin_workers.setRange(1, 16)
        self.spin_workers.setValue(4)
        row_opts.addWidget(QLabel("ART :"))
        row_opts.addWidget(self.art_combo)
        row_opts.addWidget(self.chk_per_role)
        row_opts.addWidget(self.chk_keep_oem)
        row_opts.addWidget(self.chk_16k)
        row_opts.addWidget(self.chk_backup)
        row_opts.addWidget(QLabel("Workers :"))
        row_opts.addWidget(self.spin_workers)
        row_opts.addStretch(1)
        layout.addLayout(row_opts)

        row_actions = QHBoxLayout()
        self.btn_trust = QPushButton("Analyser graphe de confiance")
        self.btn_trust.clicked.connect(self._scan_trust)
        self.btn_scan_art = QPushButton("Scanner ART")
        self.btn_scan_art.clicked.connect(self._scan_art)
        self.btn_dry = QPushButton("Simulation (Dry-Run)")
        self.btn_dry.clicked.connect(lambda: self._run_pipeline(dry_run=True))
        self.btn_run = QPushButton("Lancer le miroir + resignature")
        self.btn_run.clicked.connect(lambda: self._run_pipeline(dry_run=False))
        self.btn_sync = QPushButton("Sync Mio-Kitchen seul")
        self.btn_sync.clicked.connect(self._sync_only)
        row_actions.addWidget(self.btn_trust)
        row_actions.addWidget(self.btn_scan_art)
        row_actions.addWidget(self.btn_dry)
        row_actions.addWidget(self.btn_run)
        row_actions.addWidget(self.btn_sync)
        layout.addLayout(row_actions)

        self.progress = QProgressBar()
        self.progress.setRange(0, 1)
        self.progress.setValue(0)
        layout.addWidget(self.progress)

        self.log = QTextEdit()
        self.log.setReadOnly(True)
        layout.addWidget(self.log, 1)

        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setWidget(root)
        self.setCentralWidget(scroll)

        self._load_local_defaults()

    def _load_local_defaults(self) -> None:
        cfg_file = Path("miosign.config.json")
        if not cfg_file.is_file():
            return
        try:
            data = json.loads(cfg_file.read_text(encoding="utf-8"))
            ks = data.get("keystore", {})
            self.chk_per_role.setChecked(bool(ks.get("preservePerRoleKeys", True)))
            self.chk_keep_oem.setChecked(bool(ks.get("keepOemUntouched", True)))
            self.chk_16k.setChecked(bool(ks.get("pageAlign16k", True)))
            self.chk_backup.setChecked(bool(ks.get("backupConfigBeforeSync", True)))
            self.spin_workers.setValue(max(1, min(16, int(ks.get("workers", 4)))))
            mode = ks.get("outputMode", "mirror")
            idx = self.mode_combo.findData(mode)
            if idx >= 0:
                self.mode_combo.setCurrentIndex(idx)
            art_mode = data.get("art", {}).get("mode", "purge_safe")
            aidx = self.art_combo.findData(art_mode)
            if aidx >= 0:
                self.art_combo.setCurrentIndex(aidx)
            hyb = data.get("hybridMix", {})
            if hyb:
                self.hybrid_base_edit.setText(str(hyb.get("baseProjectPath", "")))
                self.hybrid_out_edit.setText(str(hyb.get("outputProjectPath", "")))
                for p_name, p_val in hyb.get("partitionSources", {}).items():
                    if p_name in self.hybrid_part_edits and p_val:
                        self.hybrid_part_edits[p_name].setText(str(p_val))
            self.log.append("[CONFIG] Préférences chargées depuis miosign.config.json")
        except Exception as exc:
            self.log.append(f"[CONFIG] Impossible de lire miosign.config.json : {exc}")

    def _browse_partition(self, part_name: str) -> None:
        d = QFileDialog.getExistingDirectory(self, f"Choisir le dossier de la partition {part_name}")
        if d:
            self.hybrid_part_edits[part_name].setText(d)

    def _browse_hybrid_base(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Choisir le projet Mio-Kitchen hôte (ex. tucana)")
        if d:
            self.hybrid_base_edit.setText(d)

    def _browse_hybrid_out(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Choisir le dossier de sortie du projet hybride")
        if d:
            self.hybrid_out_edit.setText(d)

    def _compose_hybrid(self) -> None:
        out_raw = self.hybrid_out_edit.text().strip()
        if not out_raw:
            QMessageBox.warning(self, "Sortie manquante", "Choisis un dossier de sortie pour le projet hybride.")
            return
        sources = {
            name: Path(edit.text().strip())
            for name, edit in self.hybrid_part_edits.items()
            if edit.text().strip()
        }
        base_raw = self.hybrid_base_edit.text().strip()
        base_path = Path(base_raw) if base_raw else None
        try:
            manifest = assemble_hybrid_mio_project(sources, Path(out_raw), base_project=base_path, overwrite=False)
            self.proj_edit.setText(str(manifest["dest_project"]))
            self.out_edit.setText(f"{manifest['dest_project']}_miosign")
            self.log.append(
                f"[HYBRIDE] Assemblé : {manifest['dest_project']} · partitions={list(manifest['partitions'].keys())} · "
                f"symlinks={manifest['symlinks_verified']}"
            )
        except Exception as exc:
            QMessageBox.warning(self, "Erreur d'assemblage hybride", str(exc))

    def _browse_project(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Choisir un projet Mio-Kitchen source")
        if d:
            self.proj_edit.setText(d)
            if not self.out_edit.text().strip():
                self.out_edit.setText(f"{d}_miosign")

    def _browse_out(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Choisir le dossier du projet miroir")
        if d:
            self.out_edit.setText(d)

    def _browse_keys(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Choisir le dossier de clés")
        if d:
            self.keys_edit.setText(d)

    def _generate_keys(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Dossier de destination des clés")
        if not d:
            return
        pairs = generate_full_keyset(Path(d))
        self.keys_edit.setText(d)
        self.log.append(f"{len(pairs)} paires par rôle générées dans {d} (permissions 0600 sur .pk8).")

    def _scan_trust(self) -> None:
        path = Path(self.proj_edit.text().strip())
        if not path.is_dir():
            QMessageBox.warning(self, "Projet invalide", "Sélectionne d'abord un projet Mio-Kitchen.")
            return
        parts, macs, _rules, graph, apex_count = scan_trust_graph(
            path,
            _default_sign_cfg(workers=self.spin_workers.value(), page_align_16k=self.chk_16k.isChecked()),
            keep_oem_untouched=self.chk_keep_oem.isChecked(),
        )
        self.log.append(
            f"[TRUST-GRAPH] Partitions={parts} · mac={len(macs)} · APEX={apex_count} · "
            f"rôles={graph.role_counts} · conflits sharedUserId={len(graph.split_shared_uids)}"
        )

    def _scan_art(self) -> None:
        path = Path(self.proj_edit.text().strip())
        if not path.is_dir():
            QMessageBox.warning(self, "Projet invalide", "Sélectionne d'abord un projet Mio-Kitchen.")
            return
        env = discover_art_environment(path, ArtOptions())
        self.log.append(
            f"[SCAN ART] root={env.android_root} · SDK={env.api_level or '?'} ({env.instruction_set}) · "
            f"boot={len(env.boot_images)} · classpaths={len(env.classpath_files)} · oat={env.oat_files_count}"
        )

    def _set_busy(self, busy: bool) -> None:
        self.btn_trust.setEnabled(not busy)
        self.btn_scan_art.setEnabled(not busy)
        self.btn_dry.setEnabled(not busy)
        self.btn_run.setEnabled(not busy)
        self.btn_sync.setEnabled(not busy)
        self.progress.setRange(0, 0 if busy else 1)
        if not busy:
            self.progress.setValue(1)

    def _run_pipeline(self, *, dry_run: bool) -> None:
        project = Path(self.proj_edit.text().strip())
        keys_dir = Path(self.keys_edit.text().strip())
        if not project.is_dir():
            QMessageBox.warning(self, "Projet invalide", "Sélectionne un projet Mio-Kitchen unpacké.")
            return
        if not keys_dir.is_dir():
            QMessageBox.warning(self, "Clés manquantes", "Sélectionne ou génère un dossier de clés.")
            return
        out_raw = self.out_edit.text().strip()
        out_path = Path(out_raw) if out_raw else None
        self._set_busy(True)
        mode = str(self.mode_combo.currentData())
        self.log.append(f"--- Lancement ({'Dry-Run' if dry_run else mode}) ---")
        self.worker = PipelineWorker(
            project,
            keys_dir,
            mode,
            out_path,
            str(self.art_combo.currentData()),
            self.chk_per_role.isChecked(),
            self.chk_keep_oem.isChecked(),
            self.chk_16k.isChecked(),
            self.spin_workers.value(),
            dry_run,
            self.chk_backup.isChecked(),
        )
        self.worker.log_line.connect(self.log.append)
        self.worker.finished_ok.connect(self._on_finished)
        self.worker.start()

    def _on_finished(self, ok: bool, message: str) -> None:
        self._set_busy(False)
        if ok:
            self.log.append(f"[OK] {message}")
            QMessageBox.information(self, "MioSign terminé", message)
        else:
            self.log.append(f"[ERREUR] {message}")
            QMessageBox.warning(self, "Exécution stoppée", message)

    def _sync_only(self) -> None:
        path = Path(self.proj_edit.text().strip())
        try:
            parts = detect_mio_partitions(path)
            for p in parts:
                rep = synchronize_partition(path, p, backup=self.chk_backup.isChecked(), dry_run=False)
                self.log.append(
                    f"[SYNC {p} ({rep.fs_type})] symlinks={rep.preserved_symlinks} (backup={rep.backup_dir or 'aucune'})"
                )
        except Exception as exc:
            QMessageBox.warning(self, "Erreur de synchronisation", str(exc))


def main() -> int:
    app = QApplication(sys.argv)
    win = MioSignWindow()
    win.show()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

export function buildPythonTests(): string {
  return `"""Tests unitaires sécurité, chaîne de confiance, SAR, symlinks dangling, AXML et miroir Mio-Kitchen."""

from pathlib import Path

import pytest

from src.core.art_cache import ArtOptions, discover_art_environment
from src.core.bootloop_guard import run_preflight_guard
from src.core.mac_permissions import find_all_mac_permissions, update_mac_permissions_signatures
from src.core.mio_sync import (
    assemble_hybrid_mio_project,
    create_mio_mirror,
    detect_partition_fs_type,
    escape_file_context_path,
    parse_file_contexts,
    parse_fs_config,
    synchronize_partition,
    verify_mirror_symlinks,
)
from src.core.signer import has_existing_signature
from src.core.trust_chain import (
    build_mac_rule_index,
    load_role_keyset,
    resolve_package_role,
    update_otacerts_zip,
)


def test_escape_special_chars_in_file_contexts() -> None:
    escaped = escape_file_context_path("system/app/MyApp (v2)+test/MyApp.apk")
    assert r"\\(" in escaped
    assert r"\\)" in escaped
    assert r"\\+" in escaped
    assert r"\\." in escaped


def test_parse_spaces_in_fs_config_and_file_contexts() -> None:
    fs = parse_fs_config("system/priv-app/My App/My App.apk 0 0 0644\\n")
    assert "system/priv-app/My App/My App.apk" in fs
    ctx = parse_file_contexts("/system/priv-app/My App/My App\\\\.apk u:object_r:system_file:s0\\n")
    assert ctx[r"/system/priv-app/My App/My App\\.apk"] == "u:object_r:system_file:s0"


def test_sync_reads_real_fs_type_and_cleans_orphan_oat(tmp_path: Path) -> None:
    cfg = tmp_path / "config"
    part = tmp_path / "system" / "priv-app" / "My App"
    cfg.mkdir(parents=True)
    part.mkdir(parents=True)
    (cfg / "system_fs_type").write_text("ext4\\n", encoding="utf-8")
    (part / "My App.apk").write_bytes(b"apk-data")

    (cfg / "system_fs_config").write_text(
        "/ 0 0 0755\\n"
        "system 0 0 0755\\n"
        "system/priv-app/OldApp/oat/arm64/OldApp.odex 0 0 0644\\n",
        encoding="utf-8",
    )
    (cfg / "system_file_contexts").write_text(
        "/ u:object_r:rootfs:s0\\n"
        "/system(/.*)? u:object_r:system_file:s0\\n"
        "/system/priv-app/OldApp/oat/arm64/OldApp\\\\.odex u:object_r:system_file:s0\\n",
        encoding="utf-8",
    )

    assert detect_partition_fs_type(tmp_path, "system") == "ext4"
    rep = synchronize_partition(tmp_path, "system", backup=True, dry_run=False)
    assert rep.fs_type == "ext4"
    assert "system/priv-app/My App/My App.apk" in rep.added_fs
    assert "system/priv-app/OldApp/oat/arm64/OldApp.odex" in rep.removed_fs
    assert "/system(/.*)?" in (cfg / "system_file_contexts").read_text(encoding="utf-8")


def test_mirror_preserves_dangling_absolute_android_symlinks(tmp_path: Path) -> None:
    src = tmp_path / "src_proj"
    dst = tmp_path / "dst_proj"
    (src / "system" / "lib64").mkdir(parents=True)
    dangling = src / "system" / "lib64" / "libart_alias.so"
    dangling.symlink_to("/apex/com.android.art/lib64/libart.so")

    created = create_mio_mirror(src, dst)
    assert created == dst.resolve()
    copied = dst / "system" / "lib64" / "libart_alias.so"
    assert copied.is_symlink()
    assert str(copied.readlink()) == "/apex/com.android.art/lib64/libart.so"
    count, diffs = verify_mirror_symlinks(src, dst)
    assert count == 1
    assert diffs == []


def test_sar_discovery_for_art_mac_permissions_and_otacerts(tmp_path: Path) -> None:
    selinux = tmp_path / "system" / "system" / "etc" / "selinux"
    sec = tmp_path / "system" / "system" / "etc" / "security"
    cp = tmp_path / "system" / "system" / "etc" / "classpaths"
    fw = tmp_path / "system" / "system" / "framework" / "arm64"
    for d in (selinux, sec, cp, fw):
        d.mkdir(parents=True)

    (tmp_path / "system" / "system" / "build.prop").write_text("ro.build.version.sdk=37\\n", encoding="utf-8")
    (cp / "bootclasspath.pb").write_bytes(b"pb")
    (fw / "boot.art").write_bytes(b"art")
    mac = selinux / "plat_mac_permissions.xml"
    mac.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\\n'
        '<policy><!-- keep comment -->\\n'
        '  <signer signature="aaaa"><seinfo value="platform"/></signer>\\n'
        '  <signer><cert signature="bbbb"/><package name="com.demo.shared"><seinfo value="shared"/></package></signer>\\n'
        '</policy>\\n',
        encoding="utf-8",
    )

    found = find_all_mac_permissions(tmp_path, ["system"])
    assert mac in found

    rules = build_mac_rule_index(found)
    assert rules.sig_to_role["aaaa"] == "platform"
    assert rules.pkg_to_role["com.demo.shared"] == "shared"

    updated = update_mac_permissions_signatures(found, {"aaaa": "1111"}, dry_run=False)
    assert updated[str(mac)] == 1
    assert "<!-- keep comment -->" in mac.read_text(encoding="utf-8")

    env = discover_art_environment(tmp_path, ArtOptions(api_level=37, instruction_set="arm64"))
    assert env.api_level == 37
    assert env.android_root == "system/system"
    assert "system/system/etc/classpaths/bootclasspath.pb" in env.classpath_files

    ota = sec / "otacerts.zip"
    ota.write_bytes(b"old")
    cert = tmp_path / "releasekey.x509.pem"
    cert.write_text("FAKE-CERT", encoding="utf-8")
    assert update_otacerts_zip(tmp_path, cert) == ["system/system/etc/security/otacerts.zip"]


def test_load_role_keyset_refuses_silent_collapse(tmp_path: Path) -> None:
    (tmp_path / "platform.x509.pem").write_text("x", encoding="utf-8")
    (tmp_path / "platform.pk8").write_text("k", encoding="utf-8")
    with pytest.raises(FileNotFoundError):
        load_role_keyset(tmp_path, preserve_per_role=True)


def test_unsigned_jar_is_detected(tmp_path: Path) -> None:
    import zipfile
    jar = tmp_path / "core-oj.jar"
    with zipfile.ZipFile(jar, "w") as zf:
        zf.writestr("classes.dex", b"dex")
    assert not has_existing_signature(jar)


def test_trust_chain_and_shared_uid_guard(tmp_path: Path) -> None:
    idx = {"aaa": "platform", "bbb": "shared"}
    assert resolve_package_role("aaa", idx, keep_oem_untouched=True) == "platform"
    assert resolve_package_role("unknown_oem", idx, keep_oem_untouched=True) is None
    assert resolve_package_role("unknown_oem", idx, keep_oem_untouched=False) == "releasekey"

    (tmp_path / "config").mkdir()
    apex = tmp_path / "system" / "apex" / "com.android.art.capex"
    apex.parent.mkdir(parents=True)
    apex.write_bytes(b"fake")
    report = run_preflight_guard(
        tmp_path,
        [apex],
        art_mode="purge_safe",
        v2_enabled=False,
        v3_enabled=False,
        mac_files=[],
        split_shared_uids=["android.uid.system:['platform', 'None']"],
    )
    assert not report.ready
    codes = {i.code for i in report.blockers}
    assert {"APEX_UNSAFE", "MISSING_V2_V3", "NO_MAC_PERMISSIONS", "SHARED_UID_SPLIT"}.issubset(codes)


def test_assemble_hybrid_mio_project_davinci_tucana(tmp_path: Path) -> None:
    davinci = tmp_path / "davinci"
    tucana = tmp_path / "tucana"
    out = tmp_path / "hybrid_out"

    for p in ("system", "system_ext", "product"):
        (davinci / p).mkdir(parents=True)
        (davinci / p / f"{p}.marker").write_text("davinci", encoding="utf-8")
    (davinci / "system" / "lib64").mkdir(parents=True)
    (davinci / "system" / "lib64" / "alias.so").symlink_to("/apex/com.android.art/lib64/libart.so")
    (davinci / "config").mkdir(parents=True)
    (davinci / "config" / "system_fs_config").write_text("/ 0 0 0755\\n", encoding="utf-8")
    (davinci / "config" / "product_fs_type").write_text("erofs\\n", encoding="utf-8")

    for p in ("vendor", "odm"):
        (tucana / p).mkdir(parents=True)
        (tucana / p / f"{p}.marker").write_text("tucana", encoding="utf-8")
    (tucana / "config").mkdir(parents=True)
    (tucana / "config" / "vendor_fs_config").write_text("/ 0 0 0755\\n", encoding="utf-8")
    (tucana / "boot.img").write_bytes(b"tucana-boot")

    manifest = assemble_hybrid_mio_project(
        {
            "system": davinci / "system",
            "system_ext": davinci / "system_ext",
            "product": davinci / "product",
            "vendor": tucana / "vendor",
            "odm": tucana / "odm",
        },
        out,
        base_project=tucana,
    )
    assert (out / "system" / "system.marker").read_text(encoding="utf-8") == "davinci"
    assert (out / "vendor" / "vendor.marker").read_text(encoding="utf-8") == "tucana"
    assert (out / "boot.img").read_bytes() == b"tucana-boot"
    assert (out / "system" / "lib64" / "alias.so").is_symlink()
    assert (out / "config" / "system_fs_config").is_file()
    assert (out / "config" / "vendor_fs_config").is_file()
    assert (out / "config" / "product_fs_type").is_file()
    assert (out / "config" / "miosign_hybrid_manifest.json").is_file()
    assert manifest["symlinks_verified"] == 1
`;
}
