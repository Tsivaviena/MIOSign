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


def _zipalign_env(zipalign_bin: Path) -> dict[str, str]:
    """Ajoute tools/lib64 et tools/lib à LD_LIBRARY_PATH uniquement pour zipalign (libc++.so)."""
    env = os.environ.copy()
    tools_dir = zipalign_bin.resolve().parent
    extra_dirs = [str(tools_dir / "lib64"), str(tools_dir / "lib"), str(tools_dir)]
    existing = env.get("LD_LIBRARY_PATH", "")
    if existing:
        extra_dirs.append(existing)
    env["LD_LIBRARY_PATH"] = ":".join(extra_dirs)
    return env


def _format_size_kb(num_bytes: int) -> str:
    if num_bytes >= 1024 * 1024:
        return f"{num_bytes / (1024 * 1024):.1f} Mo"
    return f"{num_bytes / 1024:.0f} Ko"


@dataclass
class SignResult:
    used_16k: bool
    align_verified: bool
    size_before: int
    size_after: int
    elapsed_ms: int
    schemes: list[str]


def probe_signing_tools(cfg: SignConfig) -> list[str]:
    """Vérifie java, apksigner.jar et zipalign (dont libc++.so) AVANT de cloner le miroir."""
    issues: list[str] = []

    if not cfg.java_bin.is_file():
        issues.append(f"Java introuvable : {cfg.java_bin}")
    else:
        proc = subprocess.run([str(cfg.java_bin), "-version"], capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            issues.append(f"Java inutilisable ({cfg.java_bin}) : {(proc.stderr or proc.stdout).strip()}")

    if not cfg.apksigner_jar.is_file():
        issues.append(f"apksigner.jar introuvable : {cfg.apksigner_jar}")
    elif cfg.java_bin.is_file():
        proc = subprocess.run(
            [str(cfg.java_bin), "-Xmx256m", "-jar", str(cfg.apksigner_jar), "--version"],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            issues.append(f"apksigner.jar inutilisable : {(proc.stderr or proc.stdout).strip()}")

    if cfg.page_align_4k:
        if not cfg.zipalign_bin.is_file():
            issues.append(f"zipalign introuvable : {cfg.zipalign_bin}")
        else:
            proc = subprocess.run(
                [str(cfg.zipalign_bin)],
                capture_output=True,
                text=True,
                env=_zipalign_env(cfg.zipalign_bin),
                check=False,
            )
            combined = f"{proc.stdout}\\n{proc.stderr}"
            if "error while loading shared libraries" in combined or "cannot open shared object file" in combined:
                issues.append(f"zipalign (bibliothèque manquante) : {combined.strip()}")

    return issues


def _run_zipalign(zipalign_bin: Path, src: Path, dst: Path, *, prefer_16k: bool = True) -> bool:
    """Alignement 16 Ko (-P 16) pour Android 15/16/17, repli propre sur -p -f 4. Retourne True si 16K utilisé."""
    env = _zipalign_env(zipalign_bin)
    if prefer_16k:
        cmd_16k = [str(zipalign_bin), "-p", "-P", "16", "-f", "4", str(src), str(dst)]
        proc = subprocess.run(cmd_16k, capture_output=True, text=True, env=env, check=False)
        if proc.returncode == 0 and dst.exists():
            return True
        if "error while loading shared libraries" in proc.stderr:
            raise RuntimeError(f"Échec zipalign sur {src}: {proc.stderr.strip()}")
    cmd_4k = [str(zipalign_bin), "-p", "-f", "4", str(src), str(dst)]
    proc2 = subprocess.run(cmd_4k, capture_output=True, text=True, env=env, check=False)
    if proc2.returncode != 0 or not dst.exists():
        raise RuntimeError(f"Échec zipalign sur {src}: {proc2.stderr.strip() or proc2.stdout.strip()}")
    return False


def verify_zipalign(zipalign_bin: Path, apk_path: Path, *, used_16k: bool) -> bool:
    if not zipalign_bin.is_file():
        return True
    cmd = [str(zipalign_bin), "-c"]
    if used_16k:
        cmd.extend(["-P", "16"])
    cmd.extend(["4", str(apk_path)])
    proc = subprocess.run(cmd, capture_output=True, text=True, env=_zipalign_env(zipalign_bin), check=False)
    return proc.returncode == 0


def sign_package_atomic(
    cfg: SignConfig,
    target_path: Path,
    cert_pem: Path,
    key_pk8: Path,
    *,
    is_jar: bool = False,
) -> SignResult:
    """Aligne, signe et vérifie un APK/JAR dans un dossier temporaire puis remplace de façon atomique."""
    import time

    started = time.monotonic()
    if not cert_pem.is_file() or not key_pk8.is_file():
        raise FileNotFoundError(f"Paire de clés introuvable : {cert_pem} / {key_pk8}")
    if target_path.suffix.lower() in (".apex", ".capex"):
        raise ValueError(
            f"Refus de signer {target_path.name} avec apksigner : risque de bootloop apexd (utiliser apexer + avbtool)."
        )

    size_before = target_path.stat().st_size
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
            lib_paths = f"{cfg.conscrypt_lib_dir}:{cfg.conscrypt_lib_dir.parent / 'lib64'}"
            cmd = [
                str(cfg.java_bin),
                f"-Xmx{max(256, cfg.jvm_heap_mb)}m",
                f"-Djava.library.path={lib_paths}",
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

        align_verified = True
        if not is_jar:
            if cfg.page_align_4k:
                align_verified = verify_zipalign(cfg.zipalign_bin, signed_path, used_16k=used_16k)
                if not align_verified:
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

        size_after = signed_path.stat().st_size
        staged = target_path.with_suffix(target_path.suffix + ".miosign_new")
        shutil.copy2(signed_path, staged)
        os.replace(staged, target_path)

    active_schemes: list[str] = []
    if is_jar:
        active_schemes = ["v1"]
    else:
        if cfg.v1:
            active_schemes.append("v1")
        if cfg.v2:
            active_schemes.append("v2")
        if cfg.v3 or cfg.v3_1:
            active_schemes.append("v3.1" if cfg.v3_1 else "v3")
        if cfg.v4:
            active_schemes.append("v4")
    elapsed_ms = int((time.monotonic() - started) * 1000)
    return SignResult(
        used_16k=used_16k,
        align_verified=align_verified,
        size_before=size_before,
        size_after=size_after,
        elapsed_ms=elapsed_ms,
        schemes=active_schemes,
    )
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
  return `"""Gestion sûre du cache ART (.odex/.vdex/.art), détection rapide multi-sources de dex2oat et régénération atomique (SAR compatible)."""

from __future__ import annotations

import os
import platform
import queue
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import zipfile
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from src.core.mio_sync import resolve_partition_root

ProgressFn = Callable[[int, int, str], None]
LogFn = Callable[[str], None]
_DEBUG_LOG_NAME = "miosign_art_debug.log"
_PROBE_LOG_NAME = "miosign_dex2oat_probe.log"

_DEX2OAT_NAMES = ("dex2oat64", "dex2oat32", "dex2oat", "dex2oat64d", "dex2oat32d")
_SKIP_SCAN_DIRS = frozenset({
    ".git",
    ".hg",
    ".svn",
    "__pycache__",
    "node_modules",
    ".cache",
    "media",
    "fonts",
    "overlay",
    "priv-app",
    "app",
    "product_services",
    "preload",
    "lost+found",
    "proc",
    "sys",
    "dev",
    "run",
    "snap",
    "tmp",
})
_ELF_MACHINE_MAP = {
    0x03: "x86",
    0x28: "arm",
    0x3E: "x86_64",
    0xB7: "arm64",
}
_HOST_ARCH_MAP = {
    "x86_64": "x86_64",
    "amd64": "x86_64",
    "i386": "x86",
    "i686": "x86",
    "aarch64": "arm64",
    "arm64": "arm64",
    "armv7l": "arm",
    "armv8l": "arm",
}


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
    workers: int = 0  # 0 = auto anti-chauffe (~50% des cœurs, max 4)
    eco_mode: bool = True  # -j1 par worker + nice -n 10 + légère pause thermique
    only_existing_oat: bool = False  # True = ne recompile que les paquets ayant déjà un cache oat/
    cool_pause_ms: int = 200  # pause interruptible entre paquets en mode éco


@dataclass
class Dex2OatCandidate:
    path: Path
    source: str  # custom | env | path | system | project | apex_dir | apex_archive
    elf_arch: str  # x86_64 | arm64 | arm | x86 | unknown | invalid
    executable: bool
    needs_qemu: bool
    qemu_bin: Path | None = None
    priority: int = 100
    status: str = "unknown"  # ready_native | ready_qemu | needs_qemu | apex_archive | not_executable | invalid
    detail: str = ""


@dataclass
class ArtEnvironment:
    api_level: int | None
    instruction_set: str
    android_root: str = "system"
    boot_images: list[str] = field(default_factory=list)
    classpath_files: list[str] = field(default_factory=list)
    art_apex_files: list[str] = field(default_factory=list)
    runtime_apex_files: list[str] = field(default_factory=list)
    i18n_apex_files: list[str] = field(default_factory=list)
    profile_files: list[str] = field(default_factory=list)
    oat_files_count: int = 0
    host_dex2oat: str | None = None
    dex2oat_source: str = ""
    dex2oat_arch: str = ""
    qemu_bin: str | None = None
    candidates: list[Dex2OatCandidate] = field(default_factory=list)


@dataclass
class ArtResult:
    mode_used: str
    purged_files: list[str] = field(default_factory=list)
    rebuilt_files: list[str] = field(default_factory=list)
    failed_packages: list[str] = field(default_factory=list)
    validated_files: int = 0
    elapsed_sec: float = 0.0
    dex2oat_used: str | None = None
    execution_mode: str = "none"  # native | qemu | purge_safe
    skipped_packages: int = 0
    workers_used: int = 1
    cancelled: bool = False
    warnings: list[str] = field(default_factory=list)
    logs: list[str] = field(default_factory=list)


def recommended_art_workers(cpu_count: int | None = None) -> int:
    """Calcule un nombre sûr de workers parallèles pour rester fluide et limiter la chauffe CPU."""
    cores = max(1, int(cpu_count if cpu_count is not None else (os.cpu_count() or 1)))
    if cores <= 2:
        return 1
    return max(1, min(4, cores // 2))


def _host_arch() -> str:
    return _HOST_ARCH_MAP.get(platform.machine().lower(), platform.machine().lower())


def inspect_elf_arch(binary: Path) -> str:
    """Lit les 20 premiers octets ELF de manière sûre et retourne l'architecture (x86_64/arm64/arm/x86/invalid)."""
    try:
        with binary.open("rb") as fh:
            header = fh.read(20)
    except OSError:
        return "invalid"
    if len(header) < 20 or header[:4] != b"\\x7fELF":
        return "invalid"
    ei_data = header[5]
    endian = "<" if ei_data == 1 else ">"
    e_machine = struct.unpack(f"{endian}H", header[18:20])[0]
    return _ELF_MACHINE_MAP.get(e_machine, "unknown")


def find_qemu_for_arch(elf_arch: str, search_dirs: list[Path] | None = None) -> Path | None:
    """Localise rapidement qemu-user compatible avec l'architecture ELF cible."""
    if elf_arch == "arm64":
        names = ("qemu-aarch64-static", "qemu-aarch64")
    elif elf_arch == "arm":
        names = ("qemu-arm-static", "qemu-arm")
    elif elf_arch == "x86":
        names = ("qemu-i386-static", "qemu-i386")
    else:
        return None
    extras = [
        Path("/opt/rom-resigner/tools"),
        Path(__file__).resolve().parent.parent.parent / "tools",
    ]
    if search_dirs:
        extras.extend(search_dirs)
    extras.extend([Path("/usr/bin"), Path("/usr/local/bin")])
    for d in extras:
        if not d.is_dir():
            continue
        for name in names:
            cand = d / name
            if cand.is_file() and os.access(cand, os.X_OK):
                return cand
    for name in names:
        hit = shutil.which(name)
        if hit:
            return Path(hit)
    return None


def _fast_walk_for_dex2oat(
    root: Path,
    *,
    source: str,
    max_depth: int,
    max_entries: int,
    visited: set[tuple[int, int]],
    found: dict[Path, Dex2OatCandidate],
    host_arch: str,
    extra_qemu_dirs: list[Path],
) -> None:
    """Parcours borné, rapide et anti-boucle (st_dev, st_ino) à la recherche de binaires dex2oat ELF valides."""
    if not root.exists():
        return
    if root.is_file():
        _register_candidate(root, source, found, host_arch, extra_qemu_dirs)
        return
    if not root.is_dir():
        return

    stack: list[tuple[Path, int]] = [(root, 0)]
    seen_entries = 0
    while stack and seen_entries < max_entries:
        cur, depth = stack.pop()
        try:
            st = cur.stat()
        except OSError:
            continue
        inode_key = (st.st_dev, st.st_ino)
        if inode_key in visited:
            continue
        visited.add(inode_key)
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for entry in entries:
            seen_entries += 1
            if seen_entries > max_entries:
                break
            name = entry.name
            try:
                if entry.is_dir(follow_symlinks=False):
                    if depth < max_depth and name not in _SKIP_SCAN_DIRS:
                        stack.append((Path(entry.path), depth + 1))
                    continue
                if name.lower().startswith("dex2oat") and (entry.is_file(follow_symlinks=True)):
                    _register_candidate(Path(entry.path), source, found, host_arch, extra_qemu_dirs)
            except OSError:
                continue


def _register_candidate(
    path: Path,
    source: str,
    found: dict[Path, Dex2OatCandidate],
    host_arch: str,
    extra_qemu_dirs: list[Path],
) -> None:
    try:
        resolved = path.resolve()
    except OSError:
        return
    if resolved in found or not resolved.is_file():
        return
    # Ignore les .so / .txt / .jar / fichiers nommés dex2oat*.debug
    lower = resolved.name.lower()
    if any(lower.endswith(ext) for ext in (".so", ".jar", ".apk", ".txt", ".md", ".py", ".sh", ".json", ".log", ".rc", ".pb")):
        return
    if lower not in _DEX2OAT_NAMES and not lower.startswith("dex2oat"):
        return

    elf_arch = inspect_elf_arch(resolved)
    if elf_arch == "invalid":
        return

    is_exec = os.access(resolved, os.X_OK)
    needs_qemu = elf_arch not in (host_arch, "unknown")
    qemu_bin = find_qemu_for_arch(elf_arch, extra_qemu_dirs) if needs_qemu else None

    src_rank = {
        "custom": 10,
        "env": 12,
        "path": 18,
        "system": 24,
        "project": 28,
        "apex_dir": 36,
    }.get(source, 50)
    arch_bonus = 0 if not needs_qemu else (15 if qemu_bin else 45)
    exec_bonus = 0 if is_exec else 30
    name_bonus = 0 if lower == "dex2oat64" else (2 if lower == "dex2oat" else 5)
    priority = src_rank + arch_bonus + exec_bonus + name_bonus

    if not needs_qemu and is_exec:
        status = "ready_native"
        detail = f"ELF {elf_arch} natif prêt ({source})"
    elif needs_qemu and qemu_bin is not None:
        status = "ready_qemu"
        detail = f"ELF {elf_arch} via {qemu_bin.name} ({source})"
    elif needs_qemu:
        status = "needs_qemu"
        detail = f"ELF {elf_arch} détecté ({source}) — qemu-{elf_arch} requis sur {host_arch}"
    else:
        status = "not_executable"
        detail = f"ELF {elf_arch} détecté mais non exécutable (chmod +x requis)"

    found[resolved] = Dex2OatCandidate(
        path=resolved,
        source=source,
        elf_arch=elf_arch,
        executable=is_exec,
        needs_qemu=needs_qemu,
        qemu_bin=qemu_bin,
        priority=priority,
        status=status,
        detail=detail,
    )


def _discover_apex_containers(project_root: Path) -> tuple[list[str], list[str], list[str]]:
    """Localise rapidement com.android.art, com.android.runtime et com.android.i18n dans le projet."""
    art_list: list[str] = []
    rt_list: list[str] = []
    i18n_list: list[str] = []
    candidate_dirs = (
        project_root / "system" / "system" / "apex",
        project_root / "system" / "apex",
        project_root / "system_ext" / "apex",
        project_root / "vendor" / "apex",
        project_root / "apex",
    )
    for d in candidate_dirs:
        if not d.is_dir():
            continue
        try:
            entries = sorted(d.iterdir())
        except OSError:
            continue
        for item in entries:
            name = item.name.lower()
            try:
                rel = item.relative_to(project_root).as_posix()
            except ValueError:
                continue
            if name.startswith("com.android.art") and rel not in art_list:
                art_list.append(rel)
            elif name.startswith("com.android.runtime") and rel not in rt_list:
                rt_list.append(rel)
            elif name.startswith("com.android.i18n") and rel not in i18n_list:
                i18n_list.append(rel)
    return art_list, rt_list, i18n_list


def discover_dex2oat_candidates(
    project_root: Path | None = None,
    opts: ArtOptions | None = None,
) -> list[Dex2OatCandidate]:
    """Détection rapide, multi-sources et sans chemin figé de tous les dex2oat exploitables."""
    host_arch = _host_arch()
    found: dict[Path, Dex2OatCandidate] = {}
    visited: set[tuple[int, int]] = set()
    extra_qemu_dirs: list[Path] = []
    if opts and opts.host_art_dir:
        extra_qemu_dirs.append(opts.host_art_dir)
        extra_qemu_dirs.append(opts.host_art_dir / "bin")

    # 1. Variable d'environnement explicite
    env_val = os.environ.get("MIOSIGN_DEX2OAT", "").strip()
    if env_val:
        _fast_walk_for_dex2oat(
            Path(env_val),
            source="env",
            max_depth=3,
            max_entries=250,
            visited=visited,
            found=found,
            host_arch=host_arch,
            extra_qemu_dirs=extra_qemu_dirs,
        )

    # 2. Dossier ou fichier personnalisé indiqué par l'utilisateur
    if opts and opts.host_art_dir and str(opts.host_art_dir).strip() not in ("", "."):
        _fast_walk_for_dex2oat(
            opts.host_art_dir,
            source="custom",
            max_depth=4,
            max_entries=500,
            visited=visited,
            found=found,
            host_arch=host_arch,
            extra_qemu_dirs=extra_qemu_dirs,
        )

    # 3. PATH système
    for name in _DEX2OAT_NAMES:
        hit = shutil.which(name)
        if hit:
            _register_candidate(Path(hit), "path", found, host_arch, extra_qemu_dirs)

    # 4. Emplacements outils Linux / Android courants (bornés et très rapides)
    home = Path.home()
    sys_roots = [
        Path("/opt/rom-resigner/art"),
        Path("/opt/rom-resigner/tools"),
        Path("/opt/miosign/art"),
        Path("/opt/android"),
        Path("/usr/lib/android-sdk"),
        Path("/usr/local/lib/android"),
        home / ".local" / "share" / "miosign" / "art",
        home / "Android" / "art",
    ]
    for sr in sys_roots:
        if sr.exists():
            _fast_walk_for_dex2oat(
                sr,
                source="system",
                max_depth=4,
                max_entries=400,
                visited=visited,
                found=found,
                host_arch=host_arch,
                extra_qemu_dirs=extra_qemu_dirs,
            )

    # 5. Projet Mio-Kitchen (ex: tools/, bin/, apex/ déjà décompressé, sous-dossiers shallow)
    if project_root is not None and project_root.is_dir():
        for rel in (
            "tools",
            "art",
            "system/system/apex",
            "system/apex",
            "apex",
            "system/system/bin",
            "system/bin",
        ):
            sub = project_root / rel
            if sub.is_dir():
                _fast_walk_for_dex2oat(
                    sub,
                    source="apex_dir" if "apex" in rel else "project",
                    max_depth=4,
                    max_entries=500,
                    visited=visited,
                    found=found,
                    host_arch=host_arch,
                    extra_qemu_dirs=extra_qemu_dirs,
                )
        # Fouille shallow supplémentaire du dossier parent du projet (ex: ~/MIO_Projects/tools/)
        parent_tools = project_root.parent
        if parent_tools.is_dir() and parent_tools != project_root:
            for sib_name in ("art", "tools", "dex2oat", "miosign_art"):
                sib = parent_tools / sib_name
                if sib.is_dir():
                    _fast_walk_for_dex2oat(
                        sib,
                        source="project",
                        max_depth=3,
                        max_entries=300,
                        visited=visited,
                        found=found,
                        host_arch=host_arch,
                        extra_qemu_dirs=extra_qemu_dirs,
                    )

        # 6. Conteneurs APEX / CAPEX non décompressés (référencés sans les modifier)
        art_apex, _, _ = _discover_apex_containers(project_root)
        qemu_arm64 = find_qemu_for_arch("arm64", extra_qemu_dirs)
        for rel in art_apex:
            ap = project_root / rel
            if ap.is_file() and ap.suffix.lower() in (".capex", ".apex"):
                found[ap.resolve()] = Dex2OatCandidate(
                    path=ap.resolve(),
                    source="apex_archive",
                    elf_arch="arm64",
                    executable=False,
                    needs_qemu=(host_arch != "arm64"),
                    qemu_bin=qemu_arm64 if host_arch != "arm64" else None,
                    priority=32 if (host_arch == "arm64" or qemu_arm64) else 72,
                    status="ready_qemu" if qemu_arm64 else "apex_archive",
                    detail=(
                        f"Conteneur ART détecté ({ap.name}) — extraction lecture seule + {qemu_arm64.name}"
                        if qemu_arm64
                        else f"Conteneur ART détecté ({ap.name}) — dex2oat64 arm64 interne (qemu-aarch64 requis)"
                    ),
                )

    return sorted(found.values(), key=lambda c: (c.priority, str(c.path)))


def find_dex2oat_binary(opts: ArtOptions, project_root: Path | None = None) -> Path | None:
    """Retourne le meilleur binaire dex2oat directement exécutable (natif ou via QEMU)."""
    for cand in discover_dex2oat_candidates(project_root, opts):
        if cand.source == "apex_archive":
            continue
        if cand.status in ("ready_native", "ready_qemu"):
            return cand.path
    return None


def _safe_symlink(link_path: Path, target: Path) -> None:
    """Crée un lien symbolique propre en lecture seule (aucune copie de données)."""
    link_path.parent.mkdir(parents=True, exist_ok=True)
    if link_path.exists() or link_path.is_symlink():
        try:
            link_path.unlink()
        except OSError:
            return
    try:
        link_path.symlink_to(target)
    except OSError:
        pass


def _find_android_linker(
    elf_arch: str,
    sys_root: Path | None,
    apex_dirs: dict[str, Path] | None = None,
    project_root: Path | None = None,
) -> Path | None:
    """Localise linker64/linker Android réel (pas un lien cassé vers /apex)."""
    linker_names = ("linker64",) if elf_arch == "arm64" else ("linker",)
    candidates: list[Path] = []
    if apex_dirs and "runtime" in apex_dirs:
        rt_dir = apex_dirs["runtime"]
        for name in linker_names:
            candidates.append(rt_dir / "bin" / name)
    if project_root is not None:
        for apex_root in (
            project_root / "system" / "system" / "apex",
            project_root / "system" / "apex",
            project_root / "apex",
        ):
            if not apex_root.is_dir():
                continue
            try:
                for item in sorted(apex_root.iterdir()):
                    if item.is_dir() and item.name.lower().startswith("com.android.runtime"):
                        for name in linker_names:
                            candidates.append(item / "bin" / name)
            except OSError:
                continue
    if sys_root is not None:
        for name in linker_names:
            candidates.append(sys_root / "bin" / name)
            candidates.append(sys_root / "bin" / "bootstrap" / name)
    for cand in candidates:
        try:
            if cand.is_file() and inspect_elf_arch(cand) == elf_arch:
                try:
                    cand.chmod(cand.stat().st_mode | 0o111)
                except OSError:
                    pass
                return cand
        except OSError:
            continue
    return None


def _append_debug_log(line: str) -> None:
    """Écrit la trace complète non tronquée dans /tmp/miosign_art_debug.log."""
    try:
        log_path = Path(tempfile.gettempdir()) / _DEBUG_LOG_NAME
        ts = datetime.now(timezone.utc).strftime("%H:%M:%S")
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(f"[{ts}] {line}\\n")
    except OSError:
        pass


def _count_so_files(root: Path) -> int:
    if not root.is_dir():
        return 0
    try:
        return sum(1 for p in root.rglob("*.so") if p.is_file() or p.is_symlink())
    except OSError:
        return 0


def _select_boot_image(
    project_root: Path,
    sys_root: Path,
    env: ArtEnvironment,
    opts: ArtOptions,
) -> tuple[Path, list[str]]:
    """Sélectionne le boot*.art correspondant à l'architecture cible (arm64/arm)."""
    candidates: list[Path] = [project_root / rel for rel in env.boot_images if (project_root / rel).is_file()]
    if not candidates:
        fallback = sys_root / "framework" / opts.boot_image_name
        return fallback, []
    arch = env.instruction_set.lower()

    def _score(p: Path) -> tuple[int, int, str]:
        parts = [x.lower() for x in p.parts]
        arch_match = 0 if arch in parts else (1 if ("arm64" not in parts and "arm" not in parts) else 2)
        name_rank = 0 if p.name.lower() == "boot.art" else (1 if p.name.lower() == opts.boot_image_name.lower() else 2)
        return (arch_match, name_rank, str(p))

    ordered = sorted(candidates, key=_score)
    labels = [p.relative_to(project_root).as_posix() if p.is_relative_to(project_root) else str(p) for p in ordered]
    return ordered[0], labels


def _compute_device_oat_location(project_root: Path, pkg: Path, instruction_set: str) -> str:
    """Calcule le chemin Android final (/system/.../oat/arm64/Foo.odex) sans .tmp ni chemin hôte."""
    try:
        rel = pkg.relative_to(project_root).as_posix()
    except ValueError:
        return f"/system/app/{pkg.stem}/oat/{instruction_set}/{pkg.stem}.odex"
    if rel.startswith("system/system/"):
        dev_rel = rel[len("system/"):]
    else:
        dev_rel = rel
    parent = "/".join(dev_rel.split("/")[:-1])
    return f"/{parent}/oat/{instruction_set}/{pkg.stem}.odex"


def _filter_noise_lines(text: str) -> list[str]:
    noise_markers = (
        "failed to find generated linker configuration",
        "property value is empty",
        "<jemalloc>:",
    )
    return [
        ln.strip()
        for ln in text.splitlines()
        if ln.strip() and not any(nm in ln for nm in noise_markers)
    ]


def _extract_missing_lib_name(message: str) -> str | None:
    m = re.search(r'library "([^"]+\\.so)" not found', message)
    if m:
        return m.group(1)
    m2 = re.search(r'cannot open shared object file.*?([^\\s:/"]+\\.so)', message)
    return m2.group(1) if m2 else None


def _auto_resolve_missing_lib(
    lib_name: str,
    project_root: Path,
    elf_arch: str,
    extra_lib_dir: Path,
) -> Path | None:
    """Cherche une bibliothèque .so manquante dans toutes les partitions et APEX décompressés."""
    lib_sub = "lib64" if elf_arch == "arm64" else "lib"
    search_roots = (
        project_root / "system" / "system" / lib_sub,
        project_root / "system" / lib_sub,
        project_root / "system_ext" / lib_sub,
        project_root / "product" / lib_sub,
        project_root / "vendor" / lib_sub,
        project_root / "odm" / lib_sub,
        project_root / "system_dlkm" / lib_sub,
        project_root / "vendor_dlkm" / lib_sub,
        project_root / "system" / "system" / "apex",
        project_root / "system" / "apex",
    )
    for root in search_roots:
        if not root.is_dir():
            continue
        direct = root / lib_name
        if direct.is_file():
            extra_lib_dir.mkdir(parents=True, exist_ok=True)
            dst = extra_lib_dir / lib_name
            _safe_symlink(dst, direct)
            return direct
        # Pour les dossiers apex/ décompressés
        if root.name == "apex":
            try:
                for sub in root.iterdir():
                    if not sub.is_dir():
                        continue
                    for cand in (sub / lib_sub / lib_name, sub / lib_sub / "bionic" / lib_name):
                        if cand.is_file():
                            extra_lib_dir.mkdir(parents=True, exist_ok=True)
                            dst = extra_lib_dir / lib_name
                            _safe_symlink(dst, cand)
                            return cand
            except OSError:
                continue
    return None


def _build_qemu_android_sysroot(
    sysroot_dir: Path,
    elf_arch: str,
    sys_root: Path | None,
    project_root: Path | None,
    apex_dirs: dict[str, Path] | None = None,
) -> tuple[Path | None, Path | None, list[str]]:
    """Construit un sysroot virtuel par liens symboliques pour qemu-aarch64-static -L."""
    notes: list[str] = []
    linker = _find_android_linker(elf_arch, sys_root, apex_dirs, project_root)
    if linker is None:
        return None, None, ["linker Android introuvable (com.android.runtime / system/bin)"]

    sysroot_dir.mkdir(parents=True, exist_ok=True)
    linker_name = "linker64" if elf_arch == "arm64" else "linker"
    _safe_symlink(sysroot_dir / "system" / "bin" / linker_name, linker)
    notes.append(f"{linker_name}={linker.name}")

    alt_name = "linker" if linker_name == "linker64" else "linker64"
    alt_cand = linker.parent / alt_name
    if alt_cand.is_file():
        _safe_symlink(sysroot_dir / "system" / "bin" / alt_name, alt_cand)

    if sys_root is not None and sys_root.is_dir():
        for entry in ("lib64", "lib", "framework", "etc", "build.prop"):
            src = sys_root / entry
            if src.exists():
                _safe_symlink(sysroot_dir / "system" / entry, src)
        apex_parent = sys_root / "apex"
        if apex_parent.is_dir():
            try:
                for item in apex_parent.iterdir():
                    if item.is_dir() and item.name.startswith("com.android."):
                        _safe_symlink(sysroot_dir / "apex" / item.name, item)
            except OSError:
                pass

    if project_root is not None:
        for part in ("system_ext", "product", "vendor", "odm"):
            src_part = project_root / part
            if src_part.is_dir():
                _safe_symlink(sysroot_dir / part, src_part)

    apex_map = {
        "art": "com.android.art",
        "runtime": "com.android.runtime",
        "i18n": "com.android.i18n",
        "conscrypt": "com.android.conscrypt",
        "statsd": "com.android.os.statsd",
        "tzdata": "com.android.tzdata",
        "extra": "com.android.extra",
    }
    if apex_dirs:
        for key, apex_name in apex_map.items():
            d = apex_dirs.get(key)
            if d is not None and d.is_dir():
                _safe_symlink(sysroot_dir / "apex" / apex_name, d)
                notes.append(f"apex={apex_name}({_count_so_files(d)}.so)")

    lib_base = "lib64" if elf_arch == "arm64" else "lib"
    search_paths = [
        f"/apex/com.android.art/{lib_base}",
        f"/apex/com.android.runtime/{lib_base}/bionic",
        f"/apex/com.android.runtime/{lib_base}",
        f"/apex/com.android.i18n/{lib_base}",
        f"/apex/com.android.conscrypt/{lib_base}",
        f"/apex/com.android.os.statsd/{lib_base}",
        f"/apex/com.android.extra/{lib_base}",
        f"/system/{lib_base}",
        f"/system_ext/{lib_base}",
        f"/product/{lib_base}",
        f"/vendor/{lib_base}",
    ]
    ld_cfg_path = sysroot_dir / "linkerconfig" / "ld.config.txt"
    ld_cfg_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_prefix = str(sysroot_dir.parent.parent.resolve()).rstrip("/")
    ns_block = [
        "namespace.default.isolated = false",
        "namespace.default.visible = true",
        f"namespace.default.search.paths = {search_paths[0]}",
        *[f"namespace.default.search.paths += {sp}" for sp in search_paths[1:]],
        "namespace.default.permitted.paths = /",
    ]
    ld_lines = [
        *([f"dir.default = {tmp_prefix}"] if tmp_prefix else []),
        "dir.apex = /apex",
        "dir.home = /home",
        "dir.opt = /opt",
        "",
        *([ "[default]", *ns_block, ""] if tmp_prefix else []),
        "[apex]",
        *ns_block,
        "",
        "[home]",
        *ns_block,
        "",
        "[opt]",
        *ns_block,
        "",
    ]
    ld_cfg_path.write_text("\\n".join(ld_lines), encoding="utf-8")
    notes.append("ld.config.txt")

    return sysroot_dir, linker, notes


def _build_android_bootclasspath(
    sys_root: Path | None,
    art_apex_dir: Path | None = None,
) -> tuple[str, set[str]]:
    """Construit le BOOTCLASSPATH minimal validé (RC=0) depuis art/javalib + framework."""
    entries: list[str] = []
    jar_names: set[str] = set()
    art_jars = ("core-oj.jar", "core-libart.jar", "okhttp.jar", "bouncycastle.jar", "apache-xml.jar")
    if art_apex_dir is not None and (art_apex_dir / "javalib").is_dir():
        for name in art_jars:
            if (art_apex_dir / "javalib" / name).is_file():
                entries.append(f"/apex/com.android.art/javalib/{name}")
                jar_names.add(name.lower())
    fw_jars = ("framework.jar", "framework-graphics.jar", "ext.jar", "telephony-common.jar")
    if sys_root is not None and (sys_root / "framework").is_dir():
        for name in fw_jars:
            if (sys_root / "framework" / name).is_file():
                entries.append(f"/system/framework/{name}")
                jar_names.add(name.lower())
    return ":".join(entries), jar_names


def _build_dex2oat_env(
    dex2oat_bin: Path,
    sys_root: Path | None = None,
    extra_lib_dirs: list[Path] | None = None,
    *,
    qemu_sysroot: Path | None = None,
    elf_arch: str = "arm64",
    android_data_dir: Path | None = None,
    bootclasspath: str = "",
) -> dict[str, str]:
    """Construit un environnement isolé pour dex2oat (natif ou Android via qemu -L)."""
    if qemu_sysroot is not None:
        lib_base = "lib64" if elf_arch == "arm64" else "lib"
        android_libs = [
            f"/apex/com.android.art/{lib_base}",
            f"/apex/com.android.runtime/{lib_base}/bionic",
            f"/apex/com.android.runtime/{lib_base}",
            f"/apex/com.android.i18n/{lib_base}",
            f"/apex/com.android.conscrypt/{lib_base}",
            f"/apex/com.android.os.statsd/{lib_base}",
            f"/apex/com.android.extra/{lib_base}",
            f"/system/{lib_base}",
            f"/system_ext/{lib_base}",
            f"/product/{lib_base}",
            f"/vendor/{lib_base}",
        ]
        # Environnement strictement isolé (équivalent env -i) : zéro variable hôte parasite
        env: dict[str, str] = {
            "LD_LIBRARY_PATH": ":".join(android_libs),
            "ANDROID_ROOT": "/system",
            "ANDROID_ART_ROOT": "/apex/com.android.art",
            "ANDROID_RUNTIME_ROOT": "/apex/com.android.runtime",
            "ANDROID_I18N_ROOT": "/apex/com.android.i18n",
            "ANDROID_TZDATA_ROOT": "/apex/com.android.tzdata",
        }
        if android_data_dir is not None:
            (android_data_dir / "dalvik-cache" / "arm64").mkdir(parents=True, exist_ok=True)
            (android_data_dir / "dalvik-cache" / "arm").mkdir(parents=True, exist_ok=True)
            (android_data_dir / "misc" / "apexdata" / "com.android.art").mkdir(parents=True, exist_ok=True)
            env["ANDROID_DATA"] = str(android_data_dir)
        if bootclasspath:
            env["BOOTCLASSPATH"] = bootclasspath
            env["DEX2OATBOOTCLASSPATH"] = bootclasspath
        return env

    env = os.environ.copy()

    lib_dirs: list[str] = []
    candidates = [
        dex2oat_bin.parent.parent / "lib64",
        dex2oat_bin.parent.parent / "lib",
        dex2oat_bin.parent,
    ]
    if extra_lib_dirs:
        candidates.extend(extra_lib_dirs)
    if sys_root is not None:
        candidates.extend([sys_root / "lib64", sys_root / "lib"])
    for d in candidates:
        if d.is_dir():
            s = str(d)
            if s not in lib_dirs:
                lib_dirs.append(s)
    existing = env.get("LD_LIBRARY_PATH", "")
    if existing:
        lib_dirs.append(existing)
    if lib_dirs:
        env["LD_LIBRARY_PATH"] = ":".join(lib_dirs)
    return env


def _probe_dex2oat_runnable(
    candidate: Dex2OatCandidate,
    sys_root: Path | None = None,
    extra_lib_dirs: list[Path] | None = None,
    *,
    qemu_sysroot: Path | None = None,
    android_data_dir: Path | None = None,
) -> tuple[bool, str]:
    """Pré-test fiable (--help puis --version, timeout 25s) avec journalisation complète."""
    if not candidate.path.is_file():
        return False, "fichier introuvable"
    env = _build_dex2oat_env(
        candidate.path,
        sys_root,
        extra_lib_dirs,
        qemu_sysroot=qemu_sysroot if candidate.needs_qemu else None,
        elf_arch=candidate.elf_arch,
        android_data_dir=android_data_dir,
    )
    base_cmd: list[str] = []
    if candidate.needs_qemu:
        if candidate.qemu_bin is None:
            return False, f"binaire {candidate.elf_arch} mais émulateur qemu-{candidate.elf_arch} absent"
        base_cmd.append(str(candidate.qemu_bin))
        if qemu_sysroot is not None:
            base_cmd.extend(["-L", str(qemu_sysroot)])
    base_cmd.append(str(candidate.path))

    link_markers = (
        "CANNOT LINK EXECUTABLE",
        "cannot locate symbol",
        "error while loading shared libraries",
        "cannot open shared object file",
        'library "',
    )
    last_msg = ""
    probe_dump_parts: list[str] = []

    for flag in ("--help", "--version"):
        cmd = [*base_cmd, flag]
        t_start = time.monotonic()
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=25, env=env, check=False)
        except (OSError, subprocess.TimeoutExpired) as exc:
            last_msg = f"{flag}: {exc}"
            probe_dump_parts.append(f"CMD: {' '.join(cmd)}\\nEXC: {exc}\\n")
            _append_debug_log(f"[PROBE-EXC] {last_msg}")
            continue

        elapsed = round(time.monotonic() - t_start, 2)
        combined = (proc.stdout or "") + "\\n" + (proc.stderr or "")
        low = combined.lower()
        meaningful = _filter_noise_lines(combined)
        probe_dump_parts.append(
            f"CMD: {' '.join(cmd)}\\n"
            f"RC: {proc.returncode} ({elapsed}s)\\n"
            f"LD_LIBRARY_PATH: {env.get('LD_LIBRARY_PATH', '')}\\n"
            f"ANDROID_DATA: {env.get('ANDROID_DATA', '')}\\n"
            f"--- STDOUT ---\\n{proc.stdout or ''}\\n"
            f"--- STDERR ---\\n{proc.stderr or ''}\\n"
        )
        _append_debug_log(f"[PROBE-RAW] flag={flag} rc={proc.returncode} ({elapsed}s) lines={len(meaningful)}")

        # IMPORTANT : vérifier le succès AVANT les marqueurs texte (l'aide --help peut contenir 'not found')
        is_usage = (
            ("dex2oat" in low and ("usage:" in low or "--dex-file" in low or "--oat-file" in low))
            or ("usage: dex2oat" in low)
            or ("see log for usage error information" in low)
        )
        if proc.returncode == 0 and (is_usage or flag == "--version"):
            return True, f"OK ({flag}, {elapsed}s)"
        if proc.returncode == 1 and is_usage and not any(mk in combined for mk in link_markers):
            return True, f"OK ({flag}, rc=1 dex2oat actif, {elapsed}s)"

        link_lines = [ln for ln in meaningful if any(mk in ln for mk in link_markers)]
        if link_lines:
            last_msg = f"code={proc.returncode} ({elapsed}s) | " + " | ".join(link_lines[:6])
            break
        tail = meaningful[-10:]
        if tail:
            last_msg = f"code={proc.returncode} ({elapsed}s) | " + " | ".join(tail)
        else:
            last_msg = f"code={proc.returncode} ({elapsed}s) — aucune sortie utile"

    try:
        probe_log = Path(tempfile.gettempdir()) / _PROBE_LOG_NAME
        probe_log.write_text("\\n=== PROBE ===\\n".join(probe_dump_parts), encoding="utf-8")
        _append_debug_log(f"[PROBE-DUMP] écrit dans {probe_log}")
    except OSError:
        pass

    return False, last_msg or "échec inconnu"


def _payload_has_expected_content(out_dir: Path, require_dex2oat: bool) -> bool:
    if require_dex2oat:
        return (out_dir / "bin").is_dir() and any((out_dir / "bin").glob("dex2oat*"))
    return any((out_dir / sub).is_dir() for sub in ("bin", "lib64", "lib", "etc"))


def _extract_payload_img_readonly(payload_img: Path, out_dir: Path, *, require_dex2oat: bool = True) -> bool:
    """Extrait un apex_payload.img (ext4 ou erofs) en lecture seule via 7z, debugfs ou dump.erofs."""
    out_dir.mkdir(parents=True, exist_ok=True)
    # 1. 7z (gère souvent ext4 directement sans root)
    seven_z = shutil.which("7z") or shutil.which("7zz")
    if seven_z:
        try:
            proc = subprocess.run(
                [seven_z, "x", "-y", f"-o{out_dir}", str(payload_img), "bin/*", "lib64/*", "lib/*", "etc/*", "javalib/*"],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            if proc.returncode == 0 and _payload_has_expected_content(out_dir, require_dex2oat):
                return True
        except (OSError, subprocess.TimeoutExpired):
            pass
    # 2. debugfs (ext4 sans montage root — souvent dans /sbin sur Ubuntu)
    debugfs = shutil.which("debugfs")
    if not debugfs:
        for cand_dbg in (Path("/sbin/debugfs"), Path("/usr/sbin/debugfs")):
            if cand_dbg.is_file() and os.access(cand_dbg, os.X_OK):
                debugfs = str(cand_dbg)
                break
    if debugfs:
        try:
            proc = subprocess.run(
                [debugfs, "-R", f"rdump / {out_dir}", str(payload_img)],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            if proc.returncode == 0 and _payload_has_expected_content(out_dir, require_dex2oat):
                return True
        except (OSError, subprocess.TimeoutExpired):
            pass
    # 3. extract.erofs si présent sur la machine (APEX format EROFS)
    extract_erofs = shutil.which("extract.erofs")
    if extract_erofs:
        try:
            proc = subprocess.run(
                [extract_erofs, "-i", str(payload_img), "-x", "-o", str(out_dir)],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            if proc.returncode == 0 and _payload_has_expected_content(out_dir, require_dex2oat):
                return True
        except (OSError, subprocess.TimeoutExpired):
            pass
    return False


def _extract_apex_readonly(apex_path: Path, out_dir: Path, *, require_dex2oat: bool = True) -> Path | None:
    """Extrait com.android.*.capex / .apex vers out_dir en lecture seule sans modifier l'original."""
    if not apex_path.is_file():
        return None
    try:
        with tempfile.TemporaryDirectory(prefix="miosign_apex_zip_") as ztmp:
            ztmp_path = Path(ztmp)
            outer_apex: Path | None = None
            payload_img: Path | None = None
            with zipfile.ZipFile(apex_path, "r") as zf:
                names = set(zf.namelist())
                if "apex_payload.img" in names:
                    zf.extract("apex_payload.img", ztmp_path)
                    payload_img = ztmp_path / "apex_payload.img"
                elif "original_apex" in names:
                    zf.extract("original_apex", ztmp_path)
                    outer_apex = ztmp_path / "original_apex"
            if payload_img is None and outer_apex is not None:
                with zipfile.ZipFile(outer_apex, "r") as zf2:
                    if "apex_payload.img" in zf2.namelist():
                        zf2.extract("apex_payload.img", ztmp_path)
                        payload_img = ztmp_path / "apex_payload.img"
            if payload_img is None or not payload_img.is_file():
                return None
            if _extract_payload_img_readonly(payload_img, out_dir, require_dex2oat=require_dex2oat):
                if not require_dex2oat:
                    for lk in ("linker64", "linker"):
                        lk_path = out_dir / "bin" / lk
                        if lk_path.is_file():
                            try:
                                lk_path.chmod(lk_path.stat().st_mode | 0o111)
                            except OSError:
                                pass
                    return out_dir
                for name in ("dex2oat64", "dex2oat", "dex2oat32"):
                    cand = out_dir / "bin" / name
                    if cand.is_file():
                        try:
                            cand.chmod(cand.stat().st_mode | 0o111)
                        except OSError:
                            pass
                        return cand
    except (zipfile.BadZipFile, OSError):
        return None
    return None


def _verify_art_outputs(odex: Path, vdex: Path) -> tuple[bool, str]:
    """Vérifie strictement que les fichiers générés sont des binaires OAT/ELF et VDEX intègres."""
    try:
        if not odex.is_file() or odex.stat().st_size < 16:
            return False, "fichier .odex vide ou manquant"
        with odex.open("rb") as fh:
            odex_magic = fh.read(4)
        if odex_magic != b"\\x7fELF":
            return False, "en-tête .odex invalide (non-ELF)"

        if not vdex.is_file() or vdex.stat().st_size < 8:
            return False, "fichier .vdex vide ou manquant"
        with vdex.open("rb") as fh:
            vdex_magic = fh.read(4)
        if vdex_magic != b"vdex":
            return False, "en-tête .vdex invalide"
    except OSError as exc:
        return False, str(exc)
    return True, "OK"


def discover_art_environment(project_root: Path, opts: ArtOptions | None = None) -> ArtEnvironment:
    """Fouille le projet Mio-Kitchen (SAR ou classique) et détecte dex2oat sur toutes les sources."""
    effective_opts = opts or ArtOptions()
    arch = effective_opts.instruction_set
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

    art_apex, rt_apex, i18n_apex = _discover_apex_containers(project_root)
    env.art_apex_files = art_apex
    env.runtime_apex_files = rt_apex
    env.i18n_apex_files = i18n_apex

    for prof_root in (sys_root, project_root / "system_ext", project_root / "product"):
        if not prof_root.is_dir():
            continue
        for prof in sorted(prof_root.rglob("*.prof")):
            env.profile_files.append(prof.relative_to(project_root).as_posix())
        for ext in ("*.odex", "*.vdex", "*.art"):
            env.oat_files_count += sum(1 for p in prof_root.rglob(ext) if "oat" in p.parts)

    candidates = discover_dex2oat_candidates(project_root, effective_opts)
    env.candidates = candidates
    qemu_hit = find_qemu_for_arch(env.instruction_set, [effective_opts.host_art_dir])
    env.qemu_bin = str(qemu_hit) if qemu_hit else None
    if candidates:
        best = candidates[0]
        env.host_dex2oat = str(best.path)
        env.dex2oat_source = best.source
        env.dex2oat_arch = best.elf_arch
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


def _run_dex2oat_interruptible(
    cmd: list[str],
    *,
    env: dict[str, str] | None,
    timeout: float,
    cancel_event: threading.Event | None,
) -> subprocess.CompletedProcess[str] | None:
    """Exécute dex2oat sans interblocage de pipe et permet une annulation propre en ~0,25 s."""
    with subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    ) as proc:
        deadline = time.monotonic() + timeout
        while True:
            if cancel_event is not None and cancel_event.is_set():
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2)
                return None
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                proc.kill()
                proc.communicate()
                raise subprocess.TimeoutExpired(cmd, timeout)
            try:
                out_s, err_s = proc.communicate(timeout=min(0.25, remaining))
                return subprocess.CompletedProcess(cmd, proc.returncode, out_s, err_s)
            except subprocess.TimeoutExpired:
                continue


def _pause_interruptible(pause_ms: int, cancel_event: threading.Event | None) -> bool:
    """Pause thermique interruptible. Retourne True si l'annulation a été demandée."""
    if pause_ms <= 0:
        return bool(cancel_event is not None and cancel_event.is_set())
    pause_s = pause_ms / 1000.0
    if cancel_event is not None:
        return cancel_event.wait(pause_s)
    time.sleep(pause_s)
    return False


def process_art_for_packages(
    project_root: Path,
    resigned_packages: list[Path],
    opts: ArtOptions,
    *,
    progress: ProgressFn | None = None,
    log_cb: LogFn | None = None,
    cancel_event: threading.Event | None = None,
) -> ArtResult:
    """Purge ou régénère le cache ART de façon atomique et sûre (repli garanti en purge_safe)."""
    t0 = time.monotonic()
    result = ArtResult(mode_used=opts.mode)
    debug_log_path = Path(tempfile.gettempdir()) / _DEBUG_LOG_NAME
    state_lock = threading.Lock()

    def _log(msg: str) -> None:
        with state_lock:
            result.logs.append(msg)
            _append_debug_log(msg)
            if log_cb is not None:
                log_cb(msg)

    def _emit(done: int, total: int, msg: str) -> None:
        if progress is not None:
            progress(done, max(total, 1), msg)

    if opts.mode == "rebuild_dex2oat":
        try:
            debug_log_path.write_text(f"=== MioSign ART Session ({datetime.now(timezone.utc).isoformat()}) ===\\n", encoding="utf-8")
        except OSError:
            pass

    if opts.mode == "keep_unchanged":
        msg = "Mode keep_unchanged actif : les anciens .odex/.vdex/.art peuvent provoquer un bootloop."
        result.warnings.append(msg)
        _log(f"[WARN] {msg}")
        return result

    env = discover_art_environment(project_root, opts)
    sys_root = project_root / env.android_root
    target_api = env.api_level or opts.api_level
    boot_image, boot_candidates = _select_boot_image(project_root, sys_root, env, opts)
    oat_roots_touched: set[Path] = set()

    if opts.mode == "rebuild_dex2oat":
        dbg_tools = [
            name
            for name in ("7z", "7zz", "debugfs", "extract.erofs")
            if shutil.which(name) or (name == "debugfs" and (Path("/sbin/debugfs").is_file() or Path("/usr/sbin/debugfs").is_file()))
        ]
        _log(
            f"[OUTILS] hôte={_host_arch()} · cible=SDK {target_api} {env.instruction_set} · "
            f"qemu={env.qemu_bin or 'absent'} · extracteurs={','.join(dbg_tools) or 'aucun'} · "
            f"paquets={len(resigned_packages)} · trace={debug_log_path}"
        )
        if boot_candidates:
            _log(f"[BOOT] sélectionné={boot_image} (parmi {len(boot_candidates)} : {', '.join(boot_candidates[:4])})")
        else:
            _log(f"[BOOT] aucun boot*.art trouvé (attendu : {boot_image})")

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

    active_candidate: Dex2OatCandidate | None = None
    active_sysroot: Path | None = None
    active_data_dir: Path | None = None
    extra_lib_dirs: list[Path] = []
    temp_apex_ctx: tempfile.TemporaryDirectory[str] | None = None

    def _ensure_temp_ctx() -> Path:
        nonlocal temp_apex_ctx
        if temp_apex_ctx is None:
            temp_apex_ctx = tempfile.TemporaryDirectory(prefix="miosign_art_apex_")
        return Path(temp_apex_ctx.name)

    def _prepare_support_apexes(base_tmp: Path) -> dict[str, Path]:
        extracted: dict[str, Path] = {}
        targets: list[tuple[str, str]] = [
            *[(r, "runtime") for r in env.runtime_apex_files[:1]],
            *[(r, "i18n") for r in env.i18n_apex_files[:1]],
        ]
        seen_labels = {lbl for _, lbl in targets}
        for apex_root in (
            project_root / "system" / "system" / "apex",
            project_root / "system" / "apex",
            project_root / "system_ext" / "apex",
            project_root / "apex",
        ):
            if not apex_root.is_dir():
                continue
            try:
                items = sorted(apex_root.iterdir())
            except OSError:
                continue
            for item in items:
                lname = item.name.lower()
                for prefix, label in (
                    ("com.android.os.statsd", "statsd"),
                    ("com.android.conscrypt", "conscrypt"),
                ):
                    if label not in seen_labels and lname.startswith(prefix):
                        targets.append((item.relative_to(project_root).as_posix(), label))
                        seen_labels.add(label)
        for extra_rel, label in targets:
            extra_ap = project_root / extra_rel
            out_sub = base_tmp / label
            if extra_ap.is_dir():
                extracted[label] = extra_ap
                _log(f"[APEX-OK] {label} (dossier) · {_count_so_files(extra_ap)} .so")
                continue
            if extra_ap.is_file():
                if (out_sub / "lib64").is_dir() or (out_sub / "bin").is_dir():
                    extracted[label] = out_sub
                    continue
                _log(f"[APEX] Extraction lecture seule de {extra_ap.name} (linker/libs)…")
                if _extract_apex_readonly(extra_ap, out_sub, require_dex2oat=False) is not None:
                    extracted[label] = out_sub
                    _log(f"[APEX-OK] {extra_ap.name} · {_count_so_files(out_sub)} .so")
                else:
                    _log(f"[APEX] Impossible d'extraire {extra_ap.name} (7z/debugfs/extract.erofs).")
        return extracted

    def _probe_with_auto_libs(
        cand_obj: Dex2OatCandidate,
        base_tmp: Path,
        apex_dirs: dict[str, Path],
    ) -> tuple[bool, Path | None, Path | None, str]:
        cand_sysroot: Path | None = None
        cand_data_dir: Path | None = None
        if not cand_obj.needs_qemu:
            ok_p, msg_p = _probe_dex2oat_runnable(cand_obj, sys_root, extra_lib_dirs)
            return ok_p, None, None, msg_p

        cand_data_dir = base_tmp / "android_data"
        lib_base = "lib64" if cand_obj.elf_arch == "arm64" else "lib"
        extra_so_dir = base_tmp / "extra_apex" / lib_base
        tried_missing: set[str] = set()
        for attempt in range(4):
            cand_sysroot, _, sys_notes = _build_qemu_android_sysroot(
                base_tmp / "sysroot",
                cand_obj.elf_arch,
                sys_root,
                project_root,
                apex_dirs,
            )
            if attempt == 0 and sys_notes:
                _log(f"[SYSROOT] {' · '.join(sys_notes)}")
            if cand_sysroot is None:
                return False, None, None, "sysroot linker introuvable"
            ok_p, msg_p = _probe_dex2oat_runnable(
                cand_obj,
                sys_root,
                extra_lib_dirs,
                qemu_sysroot=cand_sysroot,
                android_data_dir=cand_data_dir,
            )
            if ok_p:
                return True, cand_sysroot, cand_data_dir, msg_p
            missing = _extract_missing_lib_name(msg_p)
            if missing and missing not in tried_missing:
                tried_missing.add(missing)
                found_so = _auto_resolve_missing_lib(missing, project_root, cand_obj.elf_arch, extra_so_dir)
                if found_so is not None:
                    apex_dirs["extra"] = base_tmp / "extra_apex"
                    _log(f"[AUTO-LIB] {missing} résolue → {found_so}")
                    continue
                _log(f"[AUTO-LIB] {missing} introuvable dans les partitions/APEX décompressés")
            return False, cand_sysroot, cand_data_dir, msg_p
        return False, cand_sysroot, cand_data_dir, "nombre maximal de tentatives AUTO-LIB atteint"

    try:
        if opts.mode == "rebuild_dex2oat":
            _log(f"[DETECT] {len(env.candidates)} source(s) dex2oat analysée(s)")
            for cand in env.candidates[:8]:
                _log(f"[CANDIDAT] [{cand.status}] {cand.path} — {cand.detail}")

            for cand in env.candidates:
                if cand.source == "apex_archive":
                    if cand.needs_qemu and cand.qemu_bin is None:
                        continue
                    base_tmp = _ensure_temp_ctx()
                    _log(f"[APEX] Extraction lecture seule de {cand.path.name}…")
                    art_dir = base_tmp / "art"
                    extracted_bin = _extract_apex_readonly(cand.path, art_dir, require_dex2oat=True)
                    if extracted_bin is None:
                        _log(f"[APEX] Échec extraction {cand.path.name} (7z/debugfs/extract.erofs requis pour apex_payload.img).")
                        continue
                    _log(f"[APEX-OK] {cand.path.name} · {_count_so_files(art_dir)} .so · bin={extracted_bin.name}")
                    apex_dirs = _prepare_support_apexes(base_tmp)
                    apex_dirs["art"] = art_dir
                    for sub in ("art/lib64", "runtime/lib64/bionic", "runtime/lib64", "i18n/lib64"):
                        lib_d = base_tmp / sub
                        if lib_d.is_dir():
                            extra_lib_dirs.append(lib_d)
                    extracted_cand = Dex2OatCandidate(
                        path=extracted_bin,
                        source="apex_archive",
                        elf_arch=inspect_elf_arch(extracted_bin),
                        executable=True,
                        needs_qemu=cand.needs_qemu,
                        qemu_bin=cand.qemu_bin,
                        status="ready_qemu" if cand.needs_qemu else "ready_native",
                        detail=f"Extrait en lecture seule depuis {cand.path.name}",
                    )
                    ok_probe, cand_sysroot, cand_data_dir, probe_msg = _probe_with_auto_libs(
                        extracted_cand, base_tmp, apex_dirs
                    )
                    if ok_probe:
                        active_candidate = extracted_cand
                        active_sysroot = cand_sysroot
                        active_data_dir = cand_data_dir
                        _log(f"[PROBE] OK sur {extracted_cand.path} — {probe_msg}")
                        break
                    _log(f"[PROBE] Rejeté ({extracted_cand.path.name}) : {probe_msg}")
                    _log(f"[DETAIL] Sortie complète enregistrée dans {Path(tempfile.gettempdir()) / _PROBE_LOG_NAME}")
                    continue

                if cand.status in ("ready_native", "ready_qemu"):
                    base_tmp = _ensure_temp_ctx()
                    apex_dirs = _prepare_support_apexes(base_tmp) if cand.needs_qemu else {}
                    if cand.needs_qemu and cand.path.parent.name == "bin" and (cand.path.parent.parent / "lib64").is_dir():
                        apex_dirs["art"] = cand.path.parent.parent
                    ok_probe, cand_sysroot, cand_data_dir, probe_msg = _probe_with_auto_libs(
                        cand, base_tmp, apex_dirs
                    )
                    if ok_probe:
                        active_candidate = cand
                        active_sysroot = cand_sysroot
                        active_data_dir = cand_data_dir
                        _log(f"[PROBE] OK sur {cand.path} — {probe_msg}")
                        break
                    _log(f"[PROBE] Rejeté ({cand.path}) : {probe_msg}")
                    _log(f"[DETAIL] Sortie complète enregistrée dans {Path(tempfile.gettempdir()) / _PROBE_LOG_NAME}")

            if active_candidate is None:
                if env.art_apex_files and not env.qemu_bin:
                    warn = (
                        f"dex2oat64 détecté dans {env.art_apex_files[0]} (arm64), mais aucun émulateur qemu-aarch64 "
                        "ou dex2oat x86_64 exécutable n'a été trouvé : bascule automatique en purge_safe "
                        "(zéro risque de bootloop). Vérifie la présence de /opt/rom-resigner/tools/qemu-aarch64-static."
                    )
                else:
                    warn = (
                        f"Aucun dex2oat exécutable validé ({len(env.art_apex_files)} conteneur(s) ART scanné(s)) : "
                        f"bascule automatique en purge_safe. Détails complets : {Path(tempfile.gettempdir()) / _PROBE_LOG_NAME}"
                    )
                result.warnings.append(warn)
                _log(f"[FALLBACK] {warn}")
                result.mode_used = "purge_safe"
                result.execution_mode = "purge_safe"
            else:
                result.dex2oat_used = str(active_candidate.path)
                result.execution_mode = "qemu" if active_candidate.needs_qemu else "native"

        total = len(resigned_packages)
        bcp_str = ""
        bcp_jar_names: set[str] = set()
        if active_candidate is not None and active_sysroot is not None:
            art_apex_dir = active_candidate.path.parent.parent if active_candidate.path.parent.name == "bin" else None
            bcp_str, bcp_jar_names = _build_android_bootclasspath(sys_root, art_apex_dir)
            if bcp_str:
                _log(f"[BCP] {len(bcp_jar_names)} jar(s) bootclasspath configuré(s)")
        sub_env = (
            _build_dex2oat_env(
                active_candidate.path,
                sys_root,
                extra_lib_dirs,
                qemu_sysroot=active_sysroot,
                elf_arch=active_candidate.elf_arch,
                android_data_dir=active_data_dir,
                bootclasspath=bcp_str,
            )
            if active_candidate is not None
            else None
        )

        consecutive_failures = 0
        circuit_tripped = False
        is_rebuild_active = result.mode_used == "rebuild_dex2oat" and active_candidate is not None

        if not is_rebuild_active:
            for idx, pkg in enumerate(resigned_packages, start=1):
                if cancel_event is not None and cancel_event.is_set():
                    result.cancelled = True
                    _log(f"[ANNULÉ] Traitement interrompu avant {pkg.name} ({idx - 1}/{total}).")
                    break
                old_files = find_oat_artifacts_for_package(pkg)
                if old_files:
                    oat_roots_touched.add(pkg.parent / "oat")
                for old_f in old_files:
                    old_f.unlink(missing_ok=True)
                    result.purged_files.append(str(old_f.relative_to(project_root)))
                _emit(idx, total, f"Purge ({idx}/{total}) : {pkg.name}")
        else:
            assert active_candidate is not None
            max_allowed = max(1, os.cpu_count() or 1)
            workers = max(1, min(max_allowed, opts.workers)) if opts.workers > 0 else recommended_art_workers()
            result.workers_used = workers
            use_single_thread_flag = bool(workers > 1 or opts.eco_mode)
            nice_bin = shutil.which("nice") if opts.eco_mode else None
            pause_ms = max(0, int(opts.cool_pause_ms)) if opts.eco_mode else 0
            _log(
                f"[PERF] workers={workers}/{max_allowed} · filtre={opts.compiler_filter} · "
                f"-j1={'oui' if use_single_thread_flag else 'non'} · "
                f"eco={'oui' if opts.eco_mode else 'non'}"
                f"{(' (nice -n 10' + (f', pause {pause_ms}ms' if pause_ms else '') + ')') if nice_bin else (f' (pause {pause_ms}ms)' if pause_ms else '')} · "
                f"uniquement_oat={'oui' if opts.only_existing_oat else 'non'}"
            )

            # Pré-filtrage rapide avant le pool pour garder un décompte précis et éviter tout travail inutile
            work_items: list[tuple[int, Path, str, list[Path]]] = []
            for idx, pkg in enumerate(resigned_packages, start=1):
                if cancel_event is not None and cancel_event.is_set():
                    result.cancelled = True
                    _log(f"[ANNULÉ] Interrompu pendant la préparation ({idx - 1}/{total}).")
                    break
                rel_pkg = pkg.relative_to(project_root).as_posix() if pkg.is_relative_to(project_root) else str(pkg)
                old_files = find_oat_artifacts_for_package(pkg)

                if not boot_image.is_file():
                    msg = f"boot-image absent ({boot_image}) : {pkg.name} laissé sans oat/ pour régénération au boot."
                    with state_lock:
                        result.warnings.append(msg)
                        result.skipped_packages += 1
                    _log(f"[SKIP] {rel_pkg} — boot-image absent")
                    _emit(idx, total, f"Ignoré ({idx}/{total}) : {pkg.name}")
                    continue

                if pkg.suffix.lower() == ".jar" and pkg.name.lower() in bcp_jar_names:
                    with state_lock:
                        result.skipped_packages += 1
                    _log(f"[SKIP-BCP] {rel_pkg} — inclus dans boot.art")
                    _emit(idx, total, f"BCP ({idx}/{total}) : {pkg.name}")
                    continue

                if opts.only_existing_oat and not old_files:
                    with state_lock:
                        result.skipped_packages += 1
                    _log(f"[SKIP-NO-OAT] {rel_pkg} — aucun cache oat/ d'origine")
                    _emit(idx, total, f"Sans oat/ ({idx}/{total}) : {pkg.name}")
                    continue

                has_dex = False
                try:
                    with zipfile.ZipFile(pkg, "r") as zf:
                        has_dex = any(n.endswith(".dex") for n in zf.namelist())
                except (zipfile.BadZipFile, OSError):
                    has_dex = False
                if not has_dex:
                    with state_lock:
                        result.skipped_packages += 1
                    _emit(idx, total, f"Sans .dex ({idx}/{total}) : {pkg.name}")
                    continue

                work_items.append((idx, pkg, rel_pkg, old_files))

            if work_items and not result.cancelled:
                effective_workers = min(workers, len(work_items))
                result.workers_used = effective_workers
                work_total = len(work_items)
                done_count = 0
                slot_pool: queue.SimpleQueue[tuple[Path | None, dict[str, str] | None]] = queue.SimpleQueue()
                if effective_workers == 1:
                    slot_pool.put((active_data_dir, sub_env))
                elif active_data_dir is None:
                    for _slot_idx in range(effective_workers):
                        slot_pool.put((None, sub_env))
                else:
                    base_slot_root = active_data_dir.parent
                    for slot_idx in range(effective_workers):
                        slot_data = base_slot_root / f"android_data_w{slot_idx}"
                        slot_env = _build_dex2oat_env(
                            active_candidate.path,
                            sys_root,
                            extra_lib_dirs,
                            qemu_sysroot=active_sysroot,
                            elf_arch=active_candidate.elf_arch,
                            android_data_dir=slot_data,
                            bootclasspath=bcp_str,
                        )
                        slot_pool.put((slot_data, slot_env))

                def _compile_one(item: tuple[int, Path, str, list[Path]]) -> None:
                    nonlocal consecutive_failures, circuit_tripped, done_count
                    orig_idx, pkg, rel_pkg, old_files = item

                    if cancel_event is not None and cancel_event.is_set():
                        with state_lock:
                            result.cancelled = True
                        return

                    # Suppression atomique des anciens artefacts uniquement juste avant traitement
                    with state_lock:
                        tripped_now = circuit_tripped
                        if old_files:
                            oat_roots_touched.add(pkg.parent / "oat")
                        for old_f in old_files:
                            old_f.unlink(missing_ok=True)
                            result.purged_files.append(str(old_f.relative_to(project_root)))
                    if tripped_now:
                        with state_lock:
                            done_count += 1
                            cur_done = done_count
                        _emit(cur_done, work_total, f"Purge sûre ({cur_done}/{work_total}) : {pkg.name}")
                        return

                    oat_dir = pkg.parent / "oat" / env.instruction_set
                    oat_dir.mkdir(parents=True, exist_ok=True)
                    odex = oat_dir / f"{pkg.stem}.odex"
                    vdex = oat_dir / f"{pkg.stem}.vdex"
                    safe_ext = pkg.suffix.lstrip(".").lower() or "pkg"
                    odex_tmp = oat_dir / f"._tmp_{pkg.stem}_{safe_ext}.odex"
                    vdex_tmp = oat_dir / f"._tmp_{pkg.stem}_{safe_ext}.vdex"
                    art_tmp = oat_dir / f"._tmp_{pkg.stem}_{safe_ext}.art"
                    art_final = oat_dir / f"{pkg.stem}.art"
                    dev_oat_loc = _compute_device_oat_location(project_root, pkg, env.instruction_set)
                    pkg_prof = pkg.with_name(f"{pkg.name}.prof")
                    has_prof = bool(opts.use_project_profiles and pkg_prof.is_file())
                    effective_filter = (
                        opts.compiler_filter
                        if (has_prof or opts.compiler_filter != "speed-profile")
                        else "verify"
                    )
                    boot_img_arg = "/system/framework/boot.art" if active_sysroot is not None else str(boot_image)
                    android_root_arg = "/system" if active_sysroot is not None else str(sys_root)

                    cmd: list[str] = []
                    if nice_bin is not None:
                        cmd.extend([nice_bin, "-n", "10"])
                    if active_candidate.needs_qemu and active_candidate.qemu_bin is not None:
                        cmd.append(str(active_candidate.qemu_bin))
                        if active_sysroot is not None:
                            cmd.extend(["-L", str(active_sysroot)])
                    cmd.extend([
                        str(active_candidate.path),
                        f"--dex-file={pkg}",
                        f"--oat-file={odex_tmp}",
                        f"--oat-location={dev_oat_loc}",
                        f"--output-vdex={vdex_tmp}",
                        f"--instruction-set={env.instruction_set}",
                        "--instruction-set-features=default",
                        f"--compiler-filter={effective_filter}",
                        f"--boot-image={boot_img_arg}",
                        f"--android-root={android_root_arg}",
                        "--runtime-arg", "-Xms64m",
                        "--runtime-arg", "-Xmx512m",
                    ])
                    if use_single_thread_flag:
                        cmd.append("-j1")
                    if has_prof:
                        cmd.append(f"--profile-file={pkg_prof}")
                        if opts.generate_art_image:
                            cmd.append(f"--app-image-file={art_tmp}")
                    if opts.avoid_storing_invocation:
                        cmd.append("--avoid-storing-invocation")

                    _, worker_env = slot_pool.get()
                    try:
                        pkg_t0 = time.monotonic()
                        with state_lock:
                            _append_debug_log(f"[COMPILE-CMD {orig_idx}/{total}] {' '.join(cmd)}")
                        try:
                            proc = _run_dex2oat_interruptible(
                                cmd,
                                env=worker_env,
                                timeout=180,
                                cancel_event=cancel_event,
                            )
                        except (OSError, subprocess.TimeoutExpired) as exc:
                            for tf in (odex_tmp, vdex_tmp, art_tmp):
                                tf.unlink(missing_ok=True)
                            with state_lock:
                                result.failed_packages.append(rel_pkg)
                                consecutive_failures += 1
                                msg = f"dex2oat timeout/erreur pour {pkg.name} ({exc}) : laissé sans oat/ (repli sûr)."
                                result.warnings.append(msg)
                                done_count += 1
                                cur_done = done_count
                                should_trip = result.validated_files == 0 and consecutive_failures >= 5 and not circuit_tripped
                                if should_trip:
                                    circuit_tripped = True
                                    result.mode_used = "purge_safe"
                            _log(f"[FALLBACK {cur_done}/{work_total}] {rel_pkg} — {exc}")
                            _emit(cur_done, work_total, f"Repli sûr ({cur_done}/{work_total}) : {pkg.name}")
                            if should_trip:
                                warn = (
                                    "5 échecs consécutifs de dex2oat64 avec 0 fichier compilé : arrêt rapide et "
                                    "bascule en purge_safe sur le reste du projet (voir /tmp/miosign_art_debug.log)."
                                )
                                with state_lock:
                                    result.warnings.append(warn)
                                _log(f"[FALLBACK] {warn}")
                            return

                        if proc is None:
                            for tf in (odex_tmp, vdex_tmp, art_tmp):
                                tf.unlink(missing_ok=True)
                            with state_lock:
                                result.cancelled = True
                            return

                        pkg_dt = round(time.monotonic() - pkg_t0, 2)
                        ok_valid, valid_reason = _verify_art_outputs(odex_tmp, vdex_tmp)
                        should_trip = False
                        if proc.returncode != 0 or not ok_valid:
                            for tf in (odex_tmp, vdex_tmp, art_tmp):
                                tf.unlink(missing_ok=True)
                            err_lines = _filter_noise_lines((proc.stdout or "") + "\\n" + (proc.stderr or ""))
                            detail_err = " | ".join(err_lines[-4:])
                            reason = valid_reason if proc.returncode == 0 else f"code {proc.returncode}"
                            msg = f"dex2oat a échoué pour {pkg.name} ({reason}) : laissé en purge sûre."
                            with state_lock:
                                result.failed_packages.append(rel_pkg)
                                consecutive_failures += 1
                                result.warnings.append(msg)
                                done_count += 1
                                cur_done = done_count
                                _append_debug_log(f"[COMPILE-ERR {cur_done}/{work_total}] {rel_pkg} rc={proc.returncode} {pkg_dt}s\\n{proc.stderr or ''}")
                                if result.validated_files == 0 and consecutive_failures >= 5 and not circuit_tripped:
                                    circuit_tripped = True
                                    result.mode_used = "purge_safe"
                                    should_trip = True
                            _log(f"[FALLBACK {cur_done}/{work_total}] {rel_pkg} — {reason} ({pkg_dt}s){(' | ' + detail_err) if detail_err else ''}")
                        else:
                            os.replace(odex_tmp, odex)
                            os.replace(vdex_tmp, vdex)
                            odex_sz = odex.stat().st_size
                            vdex_sz = vdex.stat().st_size
                            rebuilt_local = [
                                str(odex.relative_to(project_root)),
                                str(vdex.relative_to(project_root)),
                            ]
                            validated_add = 2
                            if opts.generate_art_image and art_tmp.is_file() and art_tmp.stat().st_size > 16:
                                os.replace(art_tmp, art_final)
                                rebuilt_local.append(str(art_final.relative_to(project_root)))
                                validated_add += 1
                            else:
                                art_tmp.unlink(missing_ok=True)
                            with state_lock:
                                consecutive_failures = 0
                                result.rebuilt_files.extend(rebuilt_local)
                                result.validated_files += validated_add
                                done_count += 1
                                cur_done = done_count
                            _log(f"[COMPILÉ {cur_done}/{work_total}] {rel_pkg} · odex={odex_sz}o vdex={vdex_sz}o ({pkg_dt}s) OK")

                        _emit(cur_done, work_total, f"Traitement ({cur_done}/{work_total}) : {pkg.name}")

                        if should_trip:
                            warn = (
                                "5 échecs consécutifs de dex2oat64 avec 0 fichier compilé : arrêt rapide et "
                                "bascule en purge_safe sur le reste du projet (voir /tmp/miosign_art_debug.log)."
                            )
                            with state_lock:
                                result.warnings.append(warn)
                            _log(f"[FALLBACK] {warn}")
                    finally:
                        slot_pool.put((_, worker_env))

                    if pause_ms > 0:
                        if _pause_interruptible(pause_ms, cancel_event):
                            with state_lock:
                                result.cancelled = True

                if effective_workers == 1:
                    for item in work_items:
                        if cancel_event is not None and cancel_event.is_set():
                            result.cancelled = True
                            break
                        _compile_one(item)
                else:
                    with ThreadPoolExecutor(max_workers=effective_workers) as pool:
                        futures = [pool.submit(_compile_one, item) for item in work_items]
                        for fut in as_completed(futures):
                            fut.result()
                            if cancel_event is not None and cancel_event.is_set():
                                result.cancelled = True
                                for pending in futures:
                                    pending.cancel()

                if result.cancelled:
                    _log(f"[ANNULÉ] Compilation interrompue proprement ({done_count}/{work_total} traité(s)).")
    finally:
        if temp_apex_ctx is not None:
            temp_apex_ctx.cleanup()

    for oat_root in oat_roots_touched:
        _cleanup_empty_dirs(oat_root)

    result.elapsed_sec = round(time.monotonic() - t0, 2)
    return result


def collect_project_packages(project_root: Path, partitions: list[str]) -> list[Path]:
    """Liste tous les .apk/.jar du projet sans suivre les liens symboliques."""
    found: list[Path] = []
    for part in partitions:
        root = project_root / part
        if not root.is_dir():
            continue
        for pkg in root.rglob("*"):
            if pkg.is_symlink() or not pkg.is_file():
                continue
            if pkg.suffix.lower() in (".apk", ".jar"):
                found.append(pkg)
    return found


def run_art_maintenance(
    project_root: Path,
    opts: ArtOptions,
    *,
    action: str = "purge",
    include_boot_images: bool = False,
    sync_mio: bool = True,
    backup: bool = True,
    progress: ProgressFn | None = None,
    log_cb: LogFn | None = None,
    cancel_event: threading.Event | None = None,
) -> ArtResult:
    """Travaille directement sur place dans le projet cible (miroir ou projet sélectionné)."""
    from src.core.mio_sync import detect_mio_partitions, detect_partition_fs_type, synchronize_partition

    partitions = detect_mio_partitions(project_root)
    mode = "purge_safe" if action == "purge" else "rebuild_dex2oat"
    effective_opts = ArtOptions(
        mode=mode,
        api_level=opts.api_level,
        instruction_set=opts.instruction_set,
        compiler_filter=opts.compiler_filter,
        boot_image_name=opts.boot_image_name,
        generate_art_image=opts.generate_art_image,
        avoid_storing_invocation=opts.avoid_storing_invocation,
        use_project_profiles=opts.use_project_profiles,
        host_art_dir=opts.host_art_dir,
        workers=opts.workers,
        eco_mode=opts.eco_mode,
        only_existing_oat=opts.only_existing_oat,
        cool_pause_ms=opts.cool_pause_ms,
    )
    pkgs = collect_project_packages(project_root, partitions)
    res = process_art_for_packages(
        project_root,
        pkgs,
        effective_opts,
        progress=progress,
        log_cb=log_cb,
        cancel_event=cancel_event,
    )

    if action == "purge":
        # Purge aussi les résidus oat/ orphelins qui ne correspondent plus à un APK/JAR présent
        for part in partitions:
            p_root = project_root / part
            if not p_root.is_dir():
                continue
            for ext in ("*.odex", "*.vdex", "*.art"):
                for artifact in list(p_root.rglob(ext)):
                    if "oat" not in artifact.parts or artifact.is_symlink():
                        continue
                    artifact.unlink(missing_ok=True)
                    rel = artifact.relative_to(project_root).as_posix()
                    if rel not in res.purged_files:
                        res.purged_files.append(rel)
            for oat_dir in sorted(p_root.rglob("oat"), key=lambda p: len(p.parts), reverse=True):
                if oat_dir.is_dir():
                    _cleanup_empty_dirs(oat_dir)

    if include_boot_images:
        sys_root = resolve_partition_root(project_root, "system")
        fw_dir = sys_root / "framework"
        for arch_dir in (fw_dir / "arm64", fw_dir / "arm"):
            if not arch_dir.is_dir():
                continue
            for boot_file in arch_dir.glob("boot*.*"):
                if boot_file.suffix in (".art", ".oat", ".vdex") and not boot_file.is_symlink():
                    boot_file.unlink(missing_ok=True)
                    rel = boot_file.relative_to(project_root).as_posix()
                    if rel not in res.purged_files:
                        res.purged_files.append(rel)

    if sync_mio:
        for part in partitions:
            synchronize_partition(
                project_root,
                part,
                fs_type=detect_partition_fs_type(project_root, part),
                backup=backup,
                dry_run=False,
            )

    return res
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
    sha256_to_sig: dict[str, str] = field(default_factory=dict)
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


def load_role_keyset(
    keys_source: Path,
    *,
    preserve_per_role: bool = True,
    extract_dir: Path | None = None,
) -> dict[str, RoleKeyPair]:
    """Charge un trousseau depuis un fichier .key (sans mot de passe) OU un dossier .pk8/.x509.pem."""
    keys_dir = keys_source
    if keys_source.is_file():
        from src.core.keystore import extract_key_bundle_to_dir

        if extract_dir is None:
            raise ValueError("extract_dir requis pour charger un fichier .key.")
        keys_dir, bundle_mode = extract_key_bundle_to_dir(keys_source, extract_dir)
        if bundle_mode == "single":
            preserve_per_role = False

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
                        rules.sha256_to_sig[sha] = sig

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
  return `"""Mise à jour sécurisée de TOUS les mac_permissions.xml (defusedxml, multi-partitions, SAR & conservation ciblée par paquet)."""

from __future__ import annotations

import html
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from defusedxml import ElementTree as SafeET

from src.core.manifest_inspector import inspect_apk_manifest
from src.core.mio_sync import resolve_partition_root
from src.core.signer import SignConfig, extract_primary_cert_identity, extract_v1_cert_der_hex, has_existing_signature

SIG_ATTR_RE = re.compile(r'(signature\\s*=\\s*["\\'])([0-9a-fA-F]+)(["\\'])')
SIGNER_BLOCK_RE = re.compile(r"<signer\\b[^>]*>.*?</signer>", re.DOTALL)


def _xml_attr(value: str) -> str:
    return html.escape(value, quote=True)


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


def _extract_apex_apks_readonly(apex_path: Path, out_dir: Path) -> tuple[list[Path], bool]:
    """Extrait les APK contenus dans un .apex/.capex en lecture seule. Retourne (apks, extracted_ok)."""
    if not apex_path.is_file() or not zipfile.is_zipfile(apex_path):
        return [], False
    with tempfile.TemporaryDirectory(prefix="miosign_apex_mac_") as ztmp:
        ztmp_path = Path(ztmp)
        payload_img: Path | None = None
        outer_apex: Path | None = None
        try:
            with zipfile.ZipFile(apex_path, "r") as zf:
                names = set(zf.namelist())
                if "apex_payload.img" in names:
                    zf.extract("apex_payload.img", ztmp_path)
                    payload_img = ztmp_path / "apex_payload.img"
                elif "original_apex" in names:
                    zf.extract("original_apex", ztmp_path)
                    outer_apex = ztmp_path / "original_apex"
            if payload_img is None and outer_apex is not None and zipfile.is_zipfile(outer_apex):
                with zipfile.ZipFile(outer_apex, "r") as zf2:
                    if "apex_payload.img" in zf2.namelist():
                        zf2.extract("apex_payload.img", ztmp_path)
                        payload_img = ztmp_path / "apex_payload.img"
        except (OSError, zipfile.BadZipFile):
            return [], False

        if payload_img is None or not payload_img.is_file():
            return [], False

        out_dir.mkdir(parents=True, exist_ok=True)
        extracted = False

        # 1. 7z / 7zz (extrait ext4 sans root)
        seven_z = shutil.which("7z") or shutil.which("7zz")
        if seven_z:
            try:
                proc = subprocess.run(
                    [seven_z, "x", "-y", f"-o{out_dir}", str(payload_img), "priv-app/*", "app/*", "overlay/*"],
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )
                if proc.returncode == 0:
                    extracted = True
            except (OSError, subprocess.TimeoutExpired):
                pass

        # 2. debugfs (ext4 sans montage root)
        if not extracted:
            debugfs = shutil.which("debugfs")
            if not debugfs:
                for cand in (Path("/sbin/debugfs"), Path("/usr/sbin/debugfs")):
                    if cand.is_file() and os.access(cand, os.X_OK):
                        debugfs = str(cand)
                        break
            if debugfs:
                try:
                    proc = subprocess.run(
                        [debugfs, "-R", f"rdump / {out_dir}", str(payload_img)],
                        capture_output=True,
                        text=True,
                        timeout=60,
                        check=False,
                    )
                    if proc.returncode == 0:
                        extracted = True
                except (OSError, subprocess.TimeoutExpired):
                    pass

        # 3. extract.erofs (APEX au format EROFS)
        if not extracted:
            extract_erofs = shutil.which("extract.erofs")
            if extract_erofs:
                try:
                    proc = subprocess.run(
                        [extract_erofs, "-i", str(payload_img), "-x", "-o", str(out_dir)],
                        capture_output=True,
                        text=True,
                        timeout=60,
                        check=False,
                    )
                    if proc.returncode == 0:
                        extracted = True
                except (OSError, subprocess.TimeoutExpired):
                    pass

        if not extracted:
            return [], False

        apks = sorted(p for p in out_dir.rglob("*.apk") if p.is_file() and not p.is_symlink())
        return apks, True


def scan_preserved_apk_identities(
    project_root: Path,
    partitions: list[str],
    preserved_nodes: list,
    mac_rules,
    sign_cfg: SignConfig | None = None,
) -> tuple[dict[str, list[dict[str, str]]], list[str]]:
    """Recense les APK intacts (OEM + internes APEX/CAPEX) dont la signature figure dans mac_permissions.xml.

    Retourne (preserved_by_sig, warnings) où preserved_by_sig[old_der_hex] = [{"package": ..., "source": ...}, ...].
    """
    sig_set = {k.lower().strip() for k in mac_rules.sig_to_role.keys()}
    sha_to_sig = {k.lower().strip(): v.lower().strip() for k, v in getattr(mac_rules, "sha256_to_sig", {}).items()}
    collected: dict[str, dict[str, str]] = {}
    warnings: list[str] = []

    def _record(old_sig: str | None, sha_list: list[str], pkg_name: str, source_label: str) -> None:
        if not pkg_name:
            return
        matched_sig: str | None = None
        if old_sig and old_sig.lower().strip() in sig_set:
            matched_sig = old_sig.lower().strip()
        else:
            for sha in sha_list:
                cand = sha_to_sig.get(sha.lower().strip())
                if cand and cand in sig_set:
                    matched_sig = cand
                    break
        if matched_sig:
            collected.setdefault(matched_sig, {})[pkg_name] = source_label

    # 1. APK OEM / système conservés intacts (non re-signés)
    for node in preserved_nodes:
        if getattr(node, "is_jar", False) or not getattr(node, "is_signed", False):
            continue
        pkg_name = getattr(getattr(node, "manifest", None), "package_name", "") or ""
        _record(
            getattr(node, "old_der_hex", None),
            list(getattr(node, "old_sha256_list", ()) or ()),
            pkg_name,
            getattr(node, "rel_path", "oem"),
        )

    # 2. APK embarqués dans les .apex / .capex (lecture seule stricte)
    apex_files: list[Path] = []
    seen_apex: set[Path] = set()
    for part in partitions:
        roots = [project_root / part / "apex"]
        if part == "system":
            roots.insert(0, resolve_partition_root(project_root, "system") / "apex")
        for apex_dir in roots:
            if not apex_dir.is_dir():
                continue
            for item in sorted(apex_dir.iterdir()):
                if item.is_symlink() or not item.is_file():
                    continue
                if item.suffix.lower() in (".apex", ".capex"):
                    res = item.resolve()
                    if res not in seen_apex:
                        seen_apex.add(res)
                        apex_files.append(item)

    unreadable_apex: list[str] = []
    for apex_path in apex_files:
        with tempfile.TemporaryDirectory(prefix="miosign_apex_scan_") as tmp_dir:
            apks, ok = _extract_apex_apks_readonly(apex_path, Path(tmp_dir))
            if not ok:
                unreadable_apex.append(apex_path.name)
                continue
            rel_apex = apex_path.relative_to(project_root).as_posix()
            for apk in apks:
                if not has_existing_signature(apk):
                    continue
                old_hex: str | None = None
                sha_list: list[str] = []
                try:
                    old_hex = extract_v1_cert_der_hex(apk)
                except Exception:
                    old_hex = None
                if old_hex is None and sign_cfg is not None:
                    try:
                        old_hex, sha_list, _schemes = extract_primary_cert_identity(sign_cfg, apk)
                    except Exception:
                        sha_list = []
                elif old_hex is None:
                    sha_list = []
                else:
                    try:
                        from cryptography import x509
                        from cryptography.hazmat.primitives import hashes
                        cert = x509.load_der_x509_certificate(bytes.fromhex(old_hex))
                        sha_list = [cert.fingerprint(hashes.SHA256()).hex()]
                    except Exception:
                        sha_list = []
                pkg_name = inspect_apk_manifest(apk).package_name
                if pkg_name:
                    _record(old_hex, sha_list, pkg_name, rel_apex)

    if unreadable_apex:
        sample = ", ".join(unreadable_apex[:5])
        warnings.append(
            f"{len(unreadable_apex)} APEX/CAPEX non inspecté(s) ({sample}) : vérifie la présence de 7z, debugfs ou extract.erofs."
        )

    preserved_by_sig: dict[str, list[dict[str, str]]] = {}
    for sig_hex, pkg_map in sorted(collected.items()):
        preserved_by_sig[sig_hex] = [
            {"package": pkg, "source": src} for pkg, src in sorted(pkg_map.items())
        ]
    return preserved_by_sig, warnings


def update_mac_permissions_detailed(
    xml_files: list[Path],
    cert_hex_map: dict[str, str],
    *,
    preserved_by_sig: dict[str, list[dict[str, str]]] | None = None,
    dry_run: bool = False,
) -> tuple[dict[str, int], list[dict[str, str]]]:
    """Met à jour mac_permissions.xml en donnant priorité absolue aux nouvelles clés MioSign.

    Si un certificat d'origine reste utilisé par un module intact (ex: APEX com.android.mediaprovider.capex),
    l'ancienne clé n'est JAMAIS laissée ouverte globalement : elle est restreinte au(x) seul(s) nom(s) de paquet
    exact(s) via <signer signature="OLD"><package name="..."><seinfo value="..."/></package></signer>.
    """
    normalized_map = {k.lower().strip(): v.lower().strip() for k, v in cert_hex_map.items()}
    norm_preserved: dict[str, dict[str, str]] = {}
    if preserved_by_sig:
        for sig_k, items in preserved_by_sig.items():
            sk = sig_k.lower().strip()
            bucket = norm_preserved.setdefault(sk, {})
            for entry in items:
                pkg = str(entry.get("package", "")).strip()
                src = str(entry.get("source", "")).strip()
                if pkg:
                    bucket[pkg] = src

    updates: dict[str, int] = {}
    retained_rules: list[dict[str, str]] = []

    for xml_path in xml_files:
        # Validation structurelle préalable anti-XXE et repérage des règles déjà restreintes (idempotence)
        parsed_root = SafeET.parse(xml_path).getroot()
        existing_scoped_pairs: set[tuple[str, str]] = set()
        for s_el in parsed_root.findall(".//signer"):
            s_top = s_el.get("signature", "").lower().strip()
            s_has_global_seinfo = s_el.find("seinfo") is not None
            if s_top and not s_has_global_seinfo:
                for p_el in s_el.findall("package"):
                    pname = p_el.get("name", "").strip()
                    if pname:
                        existing_scoped_pairs.add((s_top, pname))

        raw_text = xml_path.read_text(encoding="utf-8")
        count = 0

        def _rewrite_signer(block_match: re.Match[str]) -> str:
            nonlocal count
            block_text = block_match.group(0)
            try:
                signer_el = SafeET.fromstring(block_text.encode("utf-8"))
            except Exception:
                return block_text

            sigs_in_block: list[str] = []
            top_sig = signer_el.get("signature", "").lower().strip()
            if top_sig:
                sigs_in_block.append(top_sig)
            for cert_el in signer_el.findall("cert"):
                csig = cert_el.get("signature", "").lower().strip()
                if csig and csig not in sigs_in_block:
                    sigs_in_block.append(csig)

            matched_olds = [s for s in sigs_in_block if s in normalized_map and normalized_map[s] != s]
            if not matched_olds:
                return block_text

            seinfo_el = signer_el.find("seinfo")
            top_role = (seinfo_el.get("value", "") if seinfo_el is not None else "").strip()
            pkg_roles: dict[str, str] = {}
            for pkg_el in signer_el.findall("package"):
                pname = pkg_el.get("name", "").strip()
                pse = pkg_el.find("seinfo")
                prole = (pse.get("value", "") if pse is not None else top_role).strip()
                if pname and prole:
                    pkg_roles[pname] = prole

            # Idempotence : si ce bloc est déjà un bloc restreint réservé aux paquets intacts (APEX/OEM), ne pas le réécrire
            if not top_role and pkg_roles and top_sig and top_sig in norm_preserved:
                if all(p in norm_preserved[top_sig] for p in pkg_roles):
                    return block_text

            # 1. Bloc principal : la NOUVELLE clé MioSign remplace l'ancienne (règle globale pour ROM & futures MAJ APK)
            def _replace_attr(attr_match: re.Match[str]) -> str:
                nonlocal count
                prefix, sig_val, suffix = attr_match.group(1), attr_match.group(2).lower(), attr_match.group(3)
                new_sig = normalized_map.get(sig_val)
                if new_sig and new_sig != sig_val:
                    count += 1
                    return f"{prefix}{new_sig}{suffix}"
                return attr_match.group(0)

            new_block = SIG_ATTR_RE.sub(_replace_attr, block_text)

            # 2. Bloc(s) restreint(s) : uniquement pour les paquets intacts (APEX/OEM) utilisant encore l'ancienne clé

            scoped_blocks: list[str] = []
            for old_sig in matched_olds:
                pres_map = norm_preserved.get(old_sig)
                if not pres_map:
                    continue
                kept_items: list[tuple[str, str, str]] = []
                for pname, src_label in sorted(pres_map.items()):
                    if (old_sig, pname) in existing_scoped_pairs:
                        continue
                    role_val = pkg_roles.get(pname) or top_role
                    if not role_val:
                        continue
                    kept_items.append((pname, role_val, src_label))
                    existing_scoped_pairs.add((old_sig, pname))
                if not kept_items:
                    continue
                inner = "".join(
                    f'<package name="{_xml_attr(pname)}"><seinfo value="{_xml_attr(role_val)}"/></package>'
                    for pname, role_val, _src in kept_items
                )
                scoped_blocks.append(f'<signer signature="{old_sig}">{inner}</signer>')
                for pname, role_val, src_label in kept_items:
                    retained_rules.append(
                        {
                            "role": role_val,
                            "package": pname,
                            "source": src_label,
                            "old_sig": old_sig[:12],
                            "xml": xml_path.name,
                        }
                    )

            if not scoped_blocks:
                return new_block
            sep = "\\n  " if "\\n" in block_text else ""
            return new_block + sep + sep.join(scoped_blocks)

        new_text = SIGNER_BLOCK_RE.sub(_rewrite_signer, raw_text)
        updates[str(xml_path)] = count
        if count > 0 and not dry_run:
            # Re-validation XML avant écriture atomique
            SafeET.fromstring(new_text.encode("utf-8"))
            tmp = xml_path.with_suffix(".xml.miosign_tmp")
            tmp.write_text(new_text, encoding="utf-8")
            os.replace(tmp, xml_path)

    return updates, retained_rules


def update_mac_permissions_signatures(
    xml_files: list[Path],
    cert_hex_map: dict[str, str],
    *,
    preserved_by_sig: dict[str, list[dict[str, str]]] | None = None,
    dry_run: bool = False,
) -> dict[str, int]:
    """Compatibilité simple : retourne uniquement le nombre d'empreintes remplacées par fichier."""
    updates, _retained = update_mac_permissions_detailed(
        xml_files,
        cert_hex_map,
        preserved_by_sig=preserved_by_sig,
        dry_run=dry_run,
    )
    return updates
`;
}

export function buildPipelinePy(): string {
  return `"""Pipeline complet MioSign : Probe outils -> Miroir -> Graphe de confiance -> Garde-fou -> Signature parallèle -> SELinux/otacerts -> ART -> Sync Mio-Kitchen."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable

from src.core.art_cache import ArtOptions, discover_art_environment, process_art_for_packages
from src.core.bootloop_guard import run_preflight_guard
from src.core.keystore import generate_full_keyset, inspect_key_bundle
from src.core.mac_permissions import (
    find_all_mac_permissions,
    scan_preserved_apk_identities,
    update_mac_permissions_detailed,
)
from src.core.manifest_inspector import ManifestInfo, inspect_apk_manifest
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
    probe_signing_tools,
    sign_package_atomic,
)
from src.core.trust_chain import (
    TRUST_ROLES,
    PackageNode,
    build_mac_rule_index,
    build_trust_graph,
    load_role_keyset,
    update_otacerts_zip,
)

LogFn = Callable[[str], None]
ProgressFn = Callable[[int, int, str, dict[str, int]], None]


def _fmt_bytes(num: int) -> str:
    if num >= 1024 * 1024:
        return f"{num / (1024 * 1024):.1f} Mo"
    return f"{num / 1024:.0f} Ko"


@dataclass
class PipelineSummary:
    dry_run: bool
    output_mode: str = "mirror"
    source_project: str = ""
    working_project: str = ""
    partitions: list[str] = field(default_factory=list)
    partition_fs_types: dict[str, str] = field(default_factory=dict)
    signed_count: int = 0
    failed_count: int = 0
    skipped_unsigned_jars: int = 0
    skipped_apex_count: int = 0
    skipped_oem_count: int = 0
    elapsed_sec: float = 0.0
    role_counts: dict[str, int] = field(default_factory=dict)
    split_shared_uids: list[str] = field(default_factory=list)
    broken_sig_perm_links: list[str] = field(default_factory=list)
    symlinks_verified: int = 0
    mac_updates: dict[str, int] = field(default_factory=dict)
    retained_mac_rules: list[dict[str, str]] = field(default_factory=list)
    otacerts_updated: list[str] = field(default_factory=list)
    resigned_list_path: str = ""
    art_mode_used: str = ""
    art_purged: int = 0
    art_rebuilt: int = 0
    art_skipped: int = 0
    art_cancelled: bool = False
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

    def _inspect_one(pkg: Path) -> PackageNode:
        is_jar = pkg.suffix.lower() == ".jar"
        signed = has_existing_signature(pkg)
        old_hex: str | None = None
        sha_list: list[str] = []
        schemes: list[str] = []
        if signed:
            old_hex, sha_list, schemes = extract_primary_cert_identity(sign_cfg, pkg)
        manifest = ManifestInfo() if is_jar else inspect_apk_manifest(pkg)
        return PackageNode(
            path=pkg,
            rel_path=pkg.relative_to(project_root).as_posix(),
            is_jar=is_jar,
            is_signed=signed,
            old_der_hex=old_hex,
            old_sha256_list=sha_list,
            schemes=schemes,
            manifest=manifest,
        )

    workers = max(1, min(sign_cfg.workers, 6, len(candidates) or 1))
    if workers == 1:
        nodes = [_inspect_one(pkg) for pkg in candidates]
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            nodes = list(pool.map(_inspect_one, candidates))

    graph = build_trust_graph(nodes, mac_rules, keep_oem_untouched=keep_oem_untouched)
    return partitions, mac_files, mac_rules, graph, apex_count


def run_full_pipeline(
    project_root: Path,
    keys_source: Path | None,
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
    verbose_oem: bool = False,
    log: LogFn = print,
    progress: ProgressFn | None = None,
    cancel_event: threading.Event | None = None,
) -> PipelineSummary:
    t_start = time.monotonic()

    def _emit_progress(done: int, total: int, phase: str, summary_obj: PipelineSummary) -> None:
        if progress is not None:
            progress(
                done,
                total,
                phase,
                {
                    "signed": summary_obj.signed_count,
                    "oem": summary_obj.skipped_oem_count,
                    "apex": summary_obj.skipped_apex_count,
                    "errors": summary_obj.failed_count + len(summary_obj.errors),
                    "elapsed": int(time.monotonic() - t_start),
                },
            )

    summary = PipelineSummary(
        dry_run=dry_run,
        output_mode=output_mode,
        source_project=str(project_root),
        working_project=str(project_root),
    )

    log("[ÉTAPE 1/6] Vérification des outils de signature (java, apksigner.jar, zipalign / libc++.so)…")
    _emit_progress(2, 100, "Vérification des outils", summary)
    tool_issues = probe_signing_tools(sign_cfg)
    if tool_issues and not dry_run:
        for issue in tool_issues:
            summary.errors.append(issue)
            log(f"[BLOCAGE] {issue}")
        summary.elapsed_sec = round(time.monotonic() - t_start, 2)
        _emit_progress(100, 100, "Arrêté (outil manquant)", summary)
        return summary
    if tool_issues and dry_run:
        for issue in tool_issues:
            summary.warnings.append(issue)
            log(f"[ALERTE] {issue}")
    else:
        log("[OK] Outils vérifiés : java, apksigner.jar et zipalign opérationnels.")

    target_root = project_root
    mirror_created = False
    if output_mode == "mirror" and not dry_run:
        mirror_dst = output_project or project_root.with_name(f"{project_root.name}_miosign")
        log(f"[ÉTAPE 2/6] Création du projet miroir vers {mirror_dst}…")
        _emit_progress(8, 100, "Clonage du miroir", summary)
        target_root = create_mio_mirror(project_root, mirror_dst, overwrite=overwrite_mirror)
        mirror_created = True
        summary.working_project = str(target_root)
        log(f"[MIROIR] Projet Mio-Kitchen cloné (100% symlinks vérifiés) : {target_root}")
    else:
        log("[ÉTAPE 2/6] Mode simulation / sur place (pas de clonage miroir).")

    log("[ÉTAPE 3/6] Analyse de la chaîne de confiance (partitions, mac_permissions, AXML, certificats)…")
    _emit_progress(15, 100, "Analyse chaîne de confiance", summary)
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
        f"[SCAN] Partitions={', '.join(partitions)} · mac_permissions={len(mac_files)} · "
        f"APEX protégés={apex_count} · SDK={art_env.api_level or '?'} ({art_env.instruction_set}) · oat={art_env.oat_files_count}"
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
        summary.elapsed_sec = round(time.monotonic() - t_start, 2)
        _emit_progress(100, 100, "Bloqué par garde-fou", summary)
        return summary

    with tempfile.TemporaryDirectory(prefix="miosign_keys_") as key_tmp:
        key_tmp_path = Path(key_tmp)
        if keys_source is None:
            log("[CLÉ] Génération de clés aléatoires par rôle pour cette signature…")
            generate_full_keyset(key_tmp_path)
            role_keys = load_role_keyset(key_tmp_path, preserve_per_role=preserve_per_role)
        else:
            log(f"[CLÉ] Chargement du trousseau : {keys_source}")
            role_keys = load_role_keyset(
                keys_source,
                preserve_per_role=preserve_per_role,
                extract_dir=key_tmp_path,
            )

        cert_map: dict[str, str] = {}
        to_sign: list[PackageNode] = []

        for node in graph.nodes:
            if node.is_jar and not node.is_signed:
                summary.skipped_unsigned_jars += 1
                continue
            if node.resolved_role is None:
                summary.skipped_oem_count += 1
                if verbose_oem:
                    log(f"[OEM] Conservé intact (non mappé) : {node.rel_path}")
                continue
            if node.is_jar and not sign_cfg.signapk_jar.is_file():
                summary.warnings.append(
                    f"signapk.jar absent : {node.rel_path} conservé intact (déposer signapk.jar dans vendor_tools/)."
                )
                log(f"[ALERTE] signapk.jar absent — JAR conservé intact : {node.rel_path}")
                continue
            pair = role_keys[node.resolved_role]
            if node.old_der_hex:
                cert_map[node.old_der_hex] = pair.cert_der_hex
            to_sign.append(node)

        total_sign = len(to_sign)
        log(
            f"[PLAN] {total_sign} paquet(s) à re-signer · {summary.skipped_oem_count} OEM/GMS conservé(s) · "
            f"{apex_count} APEX protégé(s) · {summary.skipped_unsigned_jars} JAR non signé(s)"
        )
        if not verbose_oem and summary.skipped_oem_count > 0:
            log("[INFO] Détails individuels [OEM] masqués (active « Journal détaillé » pour tous les voir).")

        log(f"[ÉTAPE 4/6] Signature ({'Simulation Dry-Run' if dry_run else f'{total_sign} paquet(s)'})…")
        _emit_progress(20, 100, f"Signature 0/{total_sign}", summary)

        if dry_run:
            for idx, node in enumerate(to_sign, start=1):
                summary.signed_count += 1
                log(f"[DRY-RUN {idx}/{total_sign}] [{node.resolved_role}] {node.rel_path}")
                pct = 20 + int((idx / max(1, total_sign)) * 60)
                _emit_progress(pct, 100, f"Simulation {idx}/{total_sign}", summary)
        else:
            def _log_signed(idx: int, node: PackageNode, sr) -> None:
                align_lbl = "16Ko" if sr.used_16k else "4Ko"
                schemes_lbl = "/".join(sr.schemes)
                log(
                    f"[SIGNÉ {idx}/{total_sign}] [{node.resolved_role}] {node.rel_path} · "
                    f"{schemes_lbl} · {align_lbl} OK · {_fmt_bytes(sr.size_before)}→{_fmt_bytes(sr.size_after)} · {sr.elapsed_ms} ms"
                )

            completed = 0
            max_workers = max(1, min(sign_cfg.workers, total_sign or 1))
            if max_workers == 1:
                for node in to_sign:
                    completed += 1
                    pair = role_keys[node.resolved_role]  # type: ignore[index]
                    try:
                        sr = sign_package_atomic(sign_cfg, node.path, pair.cert_pem, pair.key_pk8, is_jar=node.is_jar)
                        summary.signed_count += 1
                        _log_signed(completed, node, sr)
                    except Exception as exc:
                        summary.failed_count += 1
                        summary.errors.append(f"{node.rel_path}: {exc}")
                        log(f"[ERREUR {completed}/{total_sign}] {node.rel_path} → {exc}")
                    pct = 20 + int((completed / max(1, total_sign)) * 60)
                    _emit_progress(pct, 100, f"Signature {completed}/{total_sign}", summary)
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
                        completed += 1
                        node = futs[fut]
                        try:
                            sr = fut.result()
                            summary.signed_count += 1
                            _log_signed(completed, node, sr)
                        except Exception as exc:
                            summary.failed_count += 1
                            summary.errors.append(f"{node.rel_path}: {exc}")
                            log(f"[ERREUR {completed}/{total_sign}] {node.rel_path} → {exc}")
                        pct = 20 + int((completed / max(1, total_sign)) * 60)
                        _emit_progress(pct, 100, f"Signature {completed}/{total_sign}", summary)

        resigned = [n.path for n in to_sign]
        preserved_nodes = [
            n for n in graph.nodes
            if not (n.is_jar and not n.is_signed) and n.resolved_role is None
        ]

        if not dry_run:
            cfg_dir = target_root / "config"
            cfg_dir.mkdir(parents=True, exist_ok=True)
            resigned_file = cfg_dir / "miosign_resigned_packages.json"
            rel_resigned = [
                n.path.relative_to(target_root).as_posix() for n in to_sign
            ]
            resigned_file.write_text(
                json.dumps(rel_resigned, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            summary.resigned_list_path = str(resigned_file)
            log(f"[LISTE] {len(rel_resigned)} paquet(s) resigné(s) enregistré(s) dans {resigned_file}")

        log("[ÉTAPE 5/6] Mise à jour SELinux mac_permissions.xml (clés globales MioSign + APEX ciblés) & otacerts.zip…")
        _emit_progress(84, 100, "Mise à jour SELinux / OTA", summary)
        for old_sig, role in mac_rules.sig_to_role.items():
            if role in role_keys:
                cert_map[old_sig] = role_keys[role].cert_der_hex

        preserved_by_sig, apex_scan_warnings = scan_preserved_apk_identities(
            target_root, partitions, preserved_nodes, mac_rules, sign_cfg
        )
        for aw in apex_scan_warnings:
            summary.warnings.append(f"[APEX-MAC] {aw}")
            log(f"[ALERTE] {aw}")

        summary.mac_updates, summary.retained_mac_rules = update_mac_permissions_detailed(
            mac_files,
            cert_map,
            preserved_by_sig=preserved_by_sig,
            dry_run=dry_run,
        )
        total_mac_repl = sum(summary.mac_updates.values())
        log(
            f"[SELINUX] {len(summary.mac_updates)} fichier(s) mac_permissions.xml · "
            f"{total_mac_repl} empreinte(s) remplacée(s) · {len(summary.retained_mac_rules)} exception(s) ciblée(s)"
        )
        for rule in summary.retained_mac_rules:
            log(
                f"[SELINUX-SCOPED] {rule['role']} <- {rule['package']} "
                f"(source={rule['source']}, clé origine={rule['old_sig']}…)"
            )
        if not summary.retained_mac_rules:
            log("[SELINUX] Aucune clé d'origine conservée : 100% des rôles basculés sur tes clés MioSign.")

        summary.otacerts_updated = update_otacerts_zip(target_root, role_keys["releasekey"].cert_pem, dry_run=dry_run)
        if summary.otacerts_updated:
            log(f"[OTA] otacerts.zip mis à jour : {', '.join(summary.otacerts_updated)}")

    log("[ÉTAPE 6/6] Maintenance du cache ART & synchronisation Mio-Kitchen…")
    _emit_progress(88, 100, "Cache ART & Sync Mio-Kitchen", summary)
    if not dry_run:
        def _art_prog(done: int, total: int, msg: str) -> None:
            pct = 88 + int((done / max(1, total)) * 11)
            _emit_progress(min(99, pct), 100, f"ART : {msg}", summary)

        art_res = process_art_for_packages(
            target_root,
            resigned,
            art_opts,
            progress=_art_prog,
            log_cb=log,
            cancel_event=cancel_event,
        )
        summary.art_mode_used = art_res.mode_used
        summary.art_purged = len(art_res.purged_files)
        summary.art_rebuilt = len(art_res.rebuilt_files)
        summary.art_skipped = art_res.skipped_packages
        summary.art_cancelled = art_res.cancelled
        summary.warnings.extend(art_res.warnings)
        log(
            f"[ART] mode={art_res.mode_used} · workers={art_res.workers_used} · "
            f"purgés={summary.art_purged} · recompilés={summary.art_rebuilt} · "
            f"ignorés={summary.art_skipped}{' · ANNULÉ' if art_res.cancelled else ''}"
        )
        for w in art_res.warnings:
            log(f"[ALERTE] ART : {w}")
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
            f"symlinks={rep.preserved_symlinks} · size={_fmt_bytes(rep.new_size_bytes)}"
        )

    if mirror_created:
        count, diffs = verify_mirror_symlinks(project_root, target_root)
        summary.symlinks_verified = count
        if diffs:
            summary.errors.append(f"Divergence symlinks détectée : {diffs[:5]}")
            log(f"[ERREUR] Divergence symlinks détectée : {diffs[:5]}")
        elif summary.failed_count == 0:
            marker = target_root / ".miosign_incomplete"
            marker.unlink(missing_ok=True)
            log(f"[OK] Intégrité du miroir vérifiée : {count} liens symboliques intacts.")
        else:
            log(f"[ALERTE] Marqueur .miosign_incomplete conservé ({summary.failed_count} erreur(s) de signature).")

    summary.elapsed_sec = round(time.monotonic() - t_start, 2)
    if not dry_run:
        report_path = target_root / "config" / "miosign_last_report.json"
        report_path.write_text(json.dumps(asdict(summary), indent=2, ensure_ascii=False), encoding="utf-8")
        log(f"[RAPPORT] Enregistré dans {report_path}")

    log(
        f"[RÉSUMÉ] {summary.signed_count} signé(s) · {summary.skipped_oem_count} OEM/GMS conservé(s) · "
        f"{summary.skipped_apex_count} APEX · {summary.failed_count} erreur(s) · {summary.elapsed_sec}s · vbmeta intact"
    )
    _emit_progress(100, 100, "Terminé" if not summary.errors else "Terminé avec erreurs", summary)
    return summary


_SHARED_UID_TO_ROLE = {
    "android.uid.system": "platform",
    "android.uid.shared": "shared",
    "android.media": "media",
    "android.uid.networkstack": "networkstack",
    "android.uid.bluetooth": "bluetooth",
    "android.uid.nfc": "nfc",
    "android.uid.sdk_sandbox": "sdk_sandbox",
}


def detect_role_for_single_apk(
    apk_path: Path,
    keys_source: Path,
    sign_cfg: SignConfig,
    *,
    project_root: Path | None = None,
) -> dict:
    """Identifie automatiquement quel rôle/clé d'un fichier .key doit signer cet APK individuel."""
    if not apk_path.is_file():
        raise FileNotFoundError(f"APK introuvable : {apk_path}")
    if apk_path.suffix.lower() in (".apex", ".capex"):
        raise ValueError("Refus de signer un fichier .apex/.capex avec apksigner (risque de bootloop apexd).")

    bundle = inspect_key_bundle(keys_source) if keys_source.is_file() else None
    key_mode = str(bundle.get("mode", "role_set")) if bundle else "role_set"
    bundle_keys = bundle.get("keys", {}) if bundle else {}

    old_hex: str | None = None
    sha_list: list[str] = []
    schemes: list[str] = []
    if has_existing_signature(apk_path):
        old_hex, sha_list, schemes = extract_primary_cert_identity(sign_cfg, apk_path)
    manifest = inspect_apk_manifest(apk_path)

    detected_role: str | None = None
    reason = ""

    # 1. Correspondance directe avec le trousseau .key (idéal pour les futures mises à jour d'un APK déjà signé)
    if bundle_keys:
        if key_mode == "single":
            detected_role = "releasekey"
            reason = "Trousseau en mode clé unique (tous les rôles partagent la même clé)"
        else:
            norm_old = (old_hex or "").lower().strip()
            norm_shas = {s.lower().strip() for s in sha_list}
            for role in TRUST_ROLES:
                entry = bundle_keys.get(role) or {}
                b_der = str(entry.get("certDerHex", "")).lower().strip()
                b_sha = str(entry.get("sha256", "")).lower().strip()
                if (norm_old and b_der and norm_old == b_der) or (b_sha and b_sha in norm_shas):
                    detected_role = role
                    reason = f"L'APK est déjà signé avec la clé « {role} » de ce fichier .key"
                    break

    # 2. Correspondance via les mac_permissions.xml du projet ROM (si fourni)
    if detected_role is None and project_root is not None and project_root.is_dir():
        try:
            parts = detect_mio_partitions(project_root)
            mac_files = find_all_mac_permissions(project_root, parts)
        except FileNotFoundError:
            mac_files = []
        if mac_files:
            rules = build_mac_rule_index(mac_files)
            norm_old = (old_hex or "").lower().strip()
            if norm_old and norm_old in rules.sig_to_role:
                detected_role = rules.sig_to_role[norm_old]
                reason = f"Correspondance certificat dans mac_permissions.xml ({detected_role})"
            if detected_role is None:
                for sha in sha_list:
                    r = rules.sha256_to_role.get(sha.lower().strip())
                    if r:
                        detected_role = r
                        reason = f"Correspondance SHA-256 dans mac_permissions.xml ({detected_role})"
                        break
            if detected_role is None and manifest.package_name and manifest.package_name in rules.pkg_to_role:
                detected_role = rules.pkg_to_role[manifest.package_name]
                reason = f"Correspondance règle <package> pour {manifest.package_name}"

    # 3. Heuristique sharedUserId standard Android
    if detected_role is None and manifest.shared_user_id in _SHARED_UID_TO_ROLE:
        detected_role = _SHARED_UID_TO_ROLE[manifest.shared_user_id]
        reason = f"Détecté via sharedUserId={manifest.shared_user_id}"

    # 4. Repli sûr : releasekey
    if detected_role is None:
        detected_role = "releasekey"
        reason = "Aucune correspondance système détectée — clé par défaut : releasekey (modifiable)"

    target_sha = str((bundle_keys.get(detected_role) or {}).get("sha256", ""))
    return {
        "apk_path": str(apk_path),
        "package_name": manifest.package_name,
        "shared_user_id": manifest.shared_user_id,
        "apk_schemes": schemes,
        "apk_sha256": sha_list[0] if sha_list else "",
        "detected_role": detected_role,
        "reason": reason,
        "key_mode": key_mode,
        "target_key_sha256": target_sha,
        "available_roles": list(TRUST_ROLES),
    }


def sign_single_apk_with_bundle(
    apk_path: Path,
    keys_source: Path,
    out_path: Path,
    sign_cfg: SignConfig,
    *,
    role: str | None = None,
    project_root: Path | None = None,
) -> dict:
    """Signe un APK individuel avec la clé adaptée depuis un fichier .key (ou dossier de clés)."""
    info = detect_role_for_single_apk(apk_path, keys_source, sign_cfg, project_root=project_root)
    chosen_role = (role or "").strip().lower()
    if not chosen_role or chosen_role == "auto":
        chosen_role = info["detected_role"]
        reason = info["reason"]
    else:
        if chosen_role not in TRUST_ROLES:
            raise ValueError(f"Rôle invalide : {chosen_role}")
        reason = f"Rôle forcé manuellement : {chosen_role}"

    tool_issues = probe_signing_tools(sign_cfg)
    if tool_issues:
        raise RuntimeError("; ".join(tool_issues))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.resolve() != apk_path.resolve():
        shutil.copy2(apk_path, out_path)

    with tempfile.TemporaryDirectory(prefix="miosign_single_key_") as key_tmp:
        role_keys = load_role_keyset(
            keys_source,
            preserve_per_role=(info["key_mode"] != "single"),
            extract_dir=Path(key_tmp),
        )
        pair = role_keys[chosen_role]
        sr = sign_package_atomic(sign_cfg, out_path, pair.cert_pem, pair.key_pk8, is_jar=False)
        from src.core.signer import read_pem_cert_sha256_hex
        cert_sha = read_pem_cert_sha256_hex(pair.cert_pem)

    return {
        "output_path": str(out_path),
        "package_name": info["package_name"],
        "role": chosen_role,
        "reason": reason,
        "cert_sha256": cert_sha,
        "schemes": list(sr.schemes),
        "used_16k": sr.used_16k,
        "size_before": sr.size_before,
        "size_after": sr.size_after,
        "elapsed_ms": sr.elapsed_ms,
    }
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


BUNDLE_FORMAT = "miosign-key-bundle/v1"
BUNDLE_ROLES = (
    "platform",
    "shared",
    "media",
    "networkstack",
    "bluetooth",
    "nfc",
    "sdk_sandbox",
    "releasekey",
)


def _generate_bundle_entry(
    key_name: str,
    *,
    algorithm: str,
    common_name: str,
    validity_days: int,
) -> dict[str, str]:
    import base64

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
    cert_pem = cert.public_bytes(serialization.Encoding.PEM).decode("ascii")
    cert_der = cert.public_bytes(serialization.Encoding.DER)
    pk8_der = private_key.private_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    return {
        "certPem": cert_pem,
        "keyPk8B64": base64.b64encode(pk8_der).decode("ascii"),
        "certDerHex": cert_der.hex(),
        "sha256": cert.fingerprint(hashes.SHA256()).hex(),
    }


def generate_key_bundle(
    out_file: Path,
    *,
    name: str | None = None,
    mode: str = "role_set",
    algorithm: str = ${pyStr(state.keystore.keyAlgorithm)},
    common_name: str = ${pyStr(state.keystore.subjectCn)},
    validity_days: int = ${state.keystore.validityDays},
) -> dict:
    """Crée un fichier .key réutilisable sans mot de passe (format miosign-key-bundle/v1)."""
    import json

    bundle_path = out_file if out_file.suffix == ".key" else out_file.with_suffix(".key")
    bundle_path.parent.mkdir(parents=True, exist_ok=True)
    keys: dict[str, dict[str, str]] = {}
    if mode == "single":
        entry = _generate_bundle_entry(
            "releasekey", algorithm=algorithm, common_name=common_name, validity_days=validity_days
        )
        for role in BUNDLE_ROLES:
            keys[role] = entry
    else:
        for role in BUNDLE_ROLES:
            keys[role] = _generate_bundle_entry(
                role, algorithm=algorithm, common_name=common_name, validity_days=validity_days
            )

    bundle = {
        "format": BUNDLE_FORMAT,
        "name": name or bundle_path.stem,
        "mode": "single" if mode == "single" else "role_set",
        "algorithm": algorithm,
        "subjectCn": common_name,
        "validityDays": validity_days,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "keys": keys,
    }
    bundle_path.write_text(json.dumps(bundle, indent=2) + "\\n", encoding="utf-8")
    bundle_path.chmod(0o600)
    return bundle


def inspect_key_bundle(bundle_path: Path) -> dict:
    """Lit et valide un fichier .key sans jamais demander de mot de passe."""
    import json

    data = json.loads(bundle_path.read_text(encoding="utf-8"))
    if data.get("format") != BUNDLE_FORMAT:
        raise ValueError(f"Format .key non reconnu (attendu : {BUNDLE_FORMAT})")
    keys = data.get("keys")
    if not isinstance(keys, dict):
        raise ValueError("Fichier .key invalide : section keys absente.")
    for role in BUNDLE_ROLES:
        entry = keys.get(role)
        if not isinstance(entry, dict) or not entry.get("certPem") or not entry.get("keyPk8B64"):
            raise ValueError(f"Fichier .key incomplet : rôle manquant ({role}).")
    return data


def extract_key_bundle_to_dir(bundle_path: Path, dest_dir: Path) -> tuple[Path, str]:
    """Extrait un .key dans un dossier temporaire (mode 0600 sur .pk8)."""
    import base64

    data = inspect_key_bundle(bundle_path)
    dest_dir.mkdir(parents=True, exist_ok=True)
    for role in BUNDLE_ROLES:
        entry = data["keys"][role]
        cert_file = dest_dir / f"{role}.x509.pem"
        key_file = dest_dir / f"{role}.pk8"
        cert_file.write_text(entry["certPem"], encoding="utf-8")
        key_file.write_bytes(base64.b64decode(entry["keyPk8B64"]))
        key_file.chmod(0o600)
    return dest_dir, str(data.get("mode", "role_set"))
`;
}

export function buildCliPy(): string {
  return `"""Interface en ligne de commande MioSign (/usr/bin/rom-resigner) avec support miosign.config.json."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from src.core.art_cache import ArtOptions, discover_art_environment, run_art_maintenance
from src.core.keystore import generate_full_keyset, generate_key_bundle, inspect_key_bundle
from src.core.mac_permissions import find_all_mac_permissions
from src.core.mio_sync import assemble_hybrid_mio_project, detect_mio_partitions, synchronize_partition
from src.core.pipeline import (
    detect_role_for_single_apk,
    run_full_pipeline,
    scan_trust_graph,
    sign_single_apk_with_bundle,
)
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
        description="Resignature Android 12–17 (sans toucher vbmeta), clés .key sans MDP, miroir Mio-Kitchen & ART",
    )
    parser.add_argument("--config", type=Path, default=None, help="Fichier miosign.config.json")
    sub = parser.add_subparsers(dest="command", required=True)

    p_scan = sub.add_parser("scan", help="Analyse un projet Mio-Kitchen unpacké")
    p_scan.add_argument("project", type=Path)

    p_graph = sub.add_parser("trust-graph", help="VERIFY : chaîne de confiance (rôles, sharedUserId, SELinux, v1/v2/v3)")
    p_graph.add_argument("project", type=Path)
    p_graph.add_argument("--resign-oem", action="store_true")

    p_scan_art = sub.add_parser("scan-art", help="Fouille le projet pour lister les éléments ART/dex2oat (SAR compatible)")
    p_scan_art.add_argument("project", type=Path)

    p_run = sub.add_parser("run", help="Exécute le pipeline complet (miroir par défaut)")
    p_run.add_argument("project", type=Path)
    key_group = p_run.add_mutually_exclusive_group(required=True)
    key_group.add_argument("--keys", type=Path, help="Dossier de clés (.pk8/.x509.pem) ou fichier .key")
    key_group.add_argument("--key-file", type=Path, help="Fichier .key sans mot de passe (miosign-key-bundle/v1)")
    key_group.add_argument("--random-keys", action="store_true", help="Génère des clés aléatoires éphémères")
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

    p_kb = sub.add_parser("keygen-bundle", help="Génère un fichier .key réutilisable sans mot de passe")
    p_kb.add_argument("out_file", type=Path)
    p_kb.add_argument("--algo", choices=("RSA-2048", "RSA-4096", "EC-P256"), default="RSA-4096")
    p_kb.add_argument("--mode", choices=("role_set", "single"), default="role_set")
    p_kb.add_argument("--name", type=str, default=None)
    p_kb.add_argument("--cn", type=str, default="MioSign Local")
    p_kb.add_argument("--days", type=int, default=9125)

    p_kbi = sub.add_parser("inspect-key", help="Inspecte un fichier .key sans mot de passe")
    p_kbi.add_argument("key_file", type=Path)

    p_sapk = sub.add_parser("sign-apk", help="Signe un APK individuel avec auto-détection du rôle depuis un .key")
    p_sapk.add_argument("apk", type=Path)
    p_sapk.add_argument("--key-file", type=Path, required=True, help="Fichier .key sans mot de passe")
    p_sapk.add_argument("--out", type=Path, default=None, help="APK de sortie (défaut : <nom>_signed.apk)")
    p_sapk.add_argument("--role", type=str, default="auto", help="auto ou un rôle précis (platform, media, releasekey...)")
    p_sapk.add_argument("--project", type=Path, default=None, help="Projet ROM optionnel pour consulter mac_permissions.xml")
    p_sapk.add_argument("--detect-only", action="store_true", help="Afficher uniquement la clé détectée sans signer")

    p_art = sub.add_parser("art", help="Maintenance ART sur place (purge ou régénération dex2oat)")
    p_art.add_argument("project", type=Path)
    p_art.add_argument("--mode", choices=("purge_safe", "rebuild_dex2oat"), default="purge_safe")
    p_art.add_argument("--include-boot-images", action="store_true")
    p_art.add_argument("--no-sync", action="store_true")
    p_art.add_argument("--no-backup", action="store_true")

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
        keys_source: Path | None = None if args.random_keys else (args.key_file or args.keys)
        summary = run_full_pipeline(
            args.project,
            keys_source,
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

    if args.command == "keygen-bundle":
        bundle = generate_key_bundle(
            args.out_file,
            name=args.name,
            mode=args.mode,
            algorithm=args.algo,
            common_name=args.cn,
            validity_days=args.days,
        )
        out_path = args.out_file if args.out_file.suffix == ".key" else args.out_file.with_suffix(".key")
        print(f"Clé .key sans MDP créée : {out_path} (mode={bundle['mode']}, algo={bundle['algorithm']})")
        return 0

    if args.command == "inspect-key":
        data = inspect_key_bundle(args.key_file)
        print(f"Nom={data.get('name')} · mode={data.get('mode')} · algo={data.get('algorithm')} · CN={data.get('subjectCn')}")
        for role, entry in data["keys"].items():
            print(f"  - {role}: sha256={entry.get('sha256', '')[:24]}...")
        return 0

    if args.command == "sign-apk":
        sign_cfg = _build_sign_cfg(cfg_data)
        if args.detect_only:
            info = detect_role_for_single_apk(args.apk, args.key_file, sign_cfg, project_root=args.project)
            print(f"Paquet={info['package_name'] or '?'} · sharedUserId={info['shared_user_id'] or '-'}")
            print(f"Rôle détecté : {info['detected_role']} ({info['reason']})")
            print(f"SHA-256 clé cible : {info['target_key_sha256']}")
            return 0
        out_apk = args.out or args.apk.with_name(f"{args.apk.stem}_signed.apk")
        res = sign_single_apk_with_bundle(
            args.apk,
            args.key_file,
            out_apk,
            sign_cfg,
            role=args.role,
            project_root=args.project,
        )
        print(
            f"Signé : {res['output_path']} · rôle={res['role']} · {'/'.join(res['schemes'])} · "
            f"{'16Ko' if res['used_16k'] else '4Ko'} · {res['elapsed_ms']} ms"
        )
        print(f"Raison : {res['reason']}")
        print(f"SHA-256 : {res['cert_sha256']}")
        return 0

    if args.command == "art":
        action = "purge" if args.mode == "purge_safe" else "rebuild"
        res = run_art_maintenance(
            args.project,
            _build_art_opts(cfg_data, mode_override=args.mode),
            action=action,
            include_boot_images=args.include_boot_images,
            sync_mio=not args.no_sync,
            backup=not args.no_backup,
        )
        print(f"Action={action} · mode={res.mode_used} · purgés={len(res.purged_files)} · compilés={len(res.rebuilt_files)}")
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
  return `"""Interface graphique Linux PySide6 épurée à 4 onglets pour MioSign (/usr/bin/rom-resigner-gui)."""

from __future__ import annotations

import html
import os
import sys
import threading
from pathlib import Path

from PySide6.QtCore import Qt, QThread, QUrl, Signal
from PySide6.QtGui import QDesktopServices, QFont, QTextCursor
from PySide6.QtWidgets import (
    QApplication,
    QButtonGroup,
    QCheckBox,
    QComboBox,
    QFileDialog,
    QFormLayout,
    QFrame,
    QHBoxLayout,
    QHeaderView,
    QLabel,
    QLineEdit,
    QMainWindow,
    QMessageBox,
    QProgressBar,
    QPushButton,
    QSpinBox,
    QStackedWidget,
    QTableWidget,
    QTableWidgetItem,
    QTabWidget,
    QTextEdit,
    QVBoxLayout,
    QWidget,
)

from src.core.art_cache import (
    ArtOptions,
    discover_art_environment,
    recommended_art_workers,
    run_art_maintenance,
)
from src.core.keystore import generate_key_bundle, inspect_key_bundle
from src.core.mac_permissions import scan_preserved_apk_identities
from src.core.mio_sync import detect_mio_partitions, detect_partition_fs_type
from src.core.pipeline import (
    detect_role_for_single_apk,
    run_full_pipeline,
    scan_trust_graph,
    sign_single_apk_with_bundle,
)
from src.core.signer import SignConfig
from src.core.trust_chain import TRUST_ROLES

DEFAULT_BASE = Path("/opt/rom-resigner")

APP_QSS = """
QMainWindow, QWidget#contentArea {
    background-color: #f6f7f9;
    color: #0f172a;
    font-size: 13px;
}
QFrame#sidebar {
    background-color: #ffffff;
    border-right: 1px solid #e2e8f0;
}
QFrame#topBar {
    background-color: #ffffff;
    border-bottom: 1px solid #e2e8f0;
}
QFrame#card {
    background-color: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 10px;
}
QLabel#brandTitle {
    font-size: 16px;
    font-weight: 700;
    color: #0f172a;
}
QLabel#pageTitle {
    font-size: 20px;
    font-weight: 700;
    color: #0f172a;
}
QLabel#sectionTitle {
    font-size: 14px;
    font-weight: 600;
    color: #0f172a;
}
QLabel#muted {
    color: #64748b;
    font-size: 12px;
}
QLabel#breadcrumb {
    color: #475569;
    font-size: 13px;
    font-weight: 500;
}
QPushButton#navBtn {
    text-align: left;
    padding: 10px 14px;
    border: none;
    border-radius: 8px;
    background-color: transparent;
    color: #475569;
    font-weight: 500;
    font-size: 13px;
}
QPushButton#navBtn:hover {
    background-color: #f1f5f9;
    color: #0f172a;
}
QPushButton#navBtn:checked {
    background-color: #eff6ff;
    color: #1d4ed8;
    font-weight: 600;
}
QPushButton {
    min-height: 36px;
    padding: 0 14px;
    border-radius: 8px;
    border: 1px solid #cbd5e1;
    background-color: #ffffff;
    color: #0f172a;
    font-weight: 500;
}
QPushButton:hover {
    background-color: #f8fafc;
    border-color: #94a3b8;
}
QPushButton:disabled {
    background-color: #f1f5f9;
    color: #94a3b8;
    border-color: #e2e8f0;
}
QPushButton#primaryBtn {
    background-color: #1d4ed8;
    border: 1px solid #1d4ed8;
    color: #ffffff;
    font-weight: 600;
}
QPushButton#primaryBtn:hover {
    background-color: #1e40af;
    border-color: #1e40af;
}
QPushButton#primaryBtn:disabled {
    background-color: #93c5fd;
    border-color: #93c5fd;
    color: #ffffff;
}
QPushButton#dangerBtn {
    background-color: #ffffff;
    border: 1px solid #fca5a5;
    color: #b91c1c;
    font-weight: 600;
}
QPushButton#dangerBtn:hover {
    background-color: #fef2f2;
}
QLineEdit, QComboBox, QSpinBox {
    min-height: 36px;
    padding: 0 10px;
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    background-color: #ffffff;
    color: #0f172a;
}
QLineEdit:focus, QComboBox:focus, QSpinBox:focus {
    border-color: #1d4ed8;
}
QTableWidget {
    background-color: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    gridline-color: #f1f5f9;
    selection-background-color: #eff6ff;
    selection-color: #1e3a8a;
}
QHeaderView::section {
    background-color: #f8fafc;
    color: #475569;
    font-weight: 600;
    font-size: 12px;
    border: none;
    border-bottom: 1px solid #e2e8f0;
    padding: 8px 10px;
}
QTextEdit#logBox {
    background-color: #0f172a;
    color: #e2e8f0;
    border: 1px solid #1e293b;
    border-radius: 8px;
    padding: 8px;
    font-family: monospace;
    font-size: 12px;
}
QProgressBar {
    border: none;
    border-radius: 4px;
    background-color: #e2e8f0;
    height: 6px;
    text-align: center;
}
QProgressBar::chunk {
    background-color: #1d4ed8;
    border-radius: 4px;
}
QTabWidget::pane {
    border: none;
    background-color: transparent;
}
QTabBar::tab {
    padding: 8px 16px;
    margin-right: 4px;
    border: 1px solid #e2e8f0;
    border-bottom: none;
    border-top-left-radius: 8px;
    border-top-right-radius: 8px;
    background-color: #f1f5f9;
    color: #475569;
    font-weight: 500;
}
QTabBar::tab:selected {
    background-color: #ffffff;
    color: #1d4ed8;
    font-weight: 600;
    border-color: #cbd5e1;
}
QTabBar::tab:hover:!selected {
    background-color: #e2e8f0;
    color: #0f172a;
}
"""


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


def _valid_dir(raw: str) -> Path | None:
    cleaned = raw.strip()
    if not cleaned:
        return None
    p = Path(cleaned)
    return p if p.is_dir() else None


def _make_card() -> tuple[QFrame, QVBoxLayout]:
    frame = QFrame()
    frame.setObjectName("card")
    lay = QVBoxLayout(frame)
    lay.setContentsMargins(20, 18, 20, 18)
    lay.setSpacing(12)
    return frame, lay


def _scan_project_partitions(project_root: Path) -> list[dict]:
    rows: list[dict] = []
    for part in detect_mio_partitions(project_root):
        p_root = project_root / part
        apk_count = 0
        jar_count = 0
        apex_count = 0
        oat_count = 0
        for dirpath, _dirnames, filenames in os.walk(p_root, followlinks=False):
            in_oat = "oat" in Path(dirpath).parts
            for fname in filenames:
                suf = Path(fname).suffix.lower()
                if suf == ".apk":
                    apk_count += 1
                elif suf == ".jar":
                    jar_count += 1
                elif suf in (".apex", ".capex"):
                    apex_count += 1
                elif in_oat and suf in (".odex", ".vdex", ".art"):
                    oat_count += 1
        rows.append(
            {
                "name": part,
                "fs_type": detect_partition_fs_type(project_root, part),
                "apk": apk_count,
                "jar": jar_count,
                "apex": apex_count,
                "oat": oat_count,
            }
        )
    return rows


class SyncProjectWorker(QThread):
    done = Signal(bool, object, str)

    def __init__(self, project_root: Path) -> None:
        super().__init__()
        self.project_root = project_root

    def run(self) -> None:
        try:
            rows = _scan_project_partitions(self.project_root)
            self.done.emit(True, rows, "")
        except Exception as exc:
            self.done.emit(False, [], str(exc))


class VerifyWorker(QThread):
    done = Signal(bool, object, str)

    def __init__(self, project_root: Path, keep_oem: bool = True) -> None:
        super().__init__()
        self.project_root = project_root
        self.keep_oem = keep_oem

    def run(self) -> None:
        try:
            sign_cfg = _default_sign_cfg(workers=4, page_align_16k=True)
            parts, macs, rules, graph, apex_count = scan_trust_graph(
                self.project_root,
                sign_cfg,
                keep_oem_untouched=self.keep_oem,
            )
            preserved_nodes = [
                n for n in graph.nodes
                if not (n.is_jar and not n.is_signed) and n.resolved_role is None
            ]
            preserved_by_sig, apex_warnings = scan_preserved_apk_identities(
                self.project_root, parts, preserved_nodes, rules, sign_cfg
            )
            retained_preview: list[str] = []
            for sig_hex, items in preserved_by_sig.items():
                role = rules.sig_to_role.get(sig_hex, "?")
                for item in items:
                    retained_preview.append(f"{role} <- {item['package']} ({item['source']})")
            payload = {
                "partitions": parts,
                "mac_files": [str(p.relative_to(self.project_root)) for p in macs],
                "apex_count": apex_count,
                "role_counts": dict(graph.role_counts),
                "shared_uid_groups": {k: len(v) for k, v in graph.shared_uid_groups.items()},
                "split_shared_uids": list(graph.split_shared_uids),
                "broken_sig_perm_links": list(graph.broken_sig_perm_links),
                "retained_preview": retained_preview,
                "apex_warnings": apex_warnings,
                "nodes_total": len(graph.nodes),
            }
            self.done.emit(True, payload, "")
        except Exception as exc:
            self.done.emit(False, {}, str(exc))


class KeygenWorker(QThread):
    done = Signal(bool, object, str)

    def __init__(
        self,
        out_file: Path,
        name: str,
        mode: str,
        algorithm: str,
        common_name: str,
        validity_days: int,
    ) -> None:
        super().__init__()
        self.out_file = out_file
        self.name = name
        self.mode = mode
        self.algorithm = algorithm
        self.common_name = common_name
        self.validity_days = validity_days

    def run(self) -> None:
        try:
            bundle = generate_key_bundle(
                self.out_file,
                name=self.name,
                mode=self.mode,
                algorithm=self.algorithm,
                common_name=self.common_name,
                validity_days=self.validity_days,
            )
            final_path = self.out_file if self.out_file.suffix == ".key" else self.out_file.with_suffix(".key")
            self.done.emit(True, {"path": str(final_path), "bundle": bundle}, "")
        except Exception as exc:
            self.done.emit(False, {}, str(exc))


class PipelineWorker(QThread):
    log_line = Signal(str)
    progress_update = Signal(int, int, str, object)
    done = Signal(bool, str, str)

    def __init__(
        self,
        project: Path,
        keys_source: Path | None,
        output_mode: str,
        output_project: Path | None,
        art_mode: str,
        preserve_per_role: bool,
        keep_oem_untouched: bool,
        page_align_16k: bool,
        workers: int,
        dry_run: bool,
        verbose_oem: bool = False,
    ) -> None:
        super().__init__()
        self.project = project
        self.keys_source = keys_source
        self.output_mode = output_mode
        self.output_project = output_project
        self.art_mode = art_mode
        self.preserve_per_role = preserve_per_role
        self.keep_oem_untouched = keep_oem_untouched
        self.page_align_16k = page_align_16k
        self.workers = workers
        self.dry_run = dry_run
        self.verbose_oem = verbose_oem
        self._cancel_event = threading.Event()

    def request_cancel(self) -> None:
        self._cancel_event.set()

    def run(self) -> None:
        try:
            summary = run_full_pipeline(
                self.project,
                self.keys_source,
                _default_sign_cfg(workers=self.workers, page_align_16k=self.page_align_16k),
                ArtOptions(mode=self.art_mode, eco_mode=True),
                output_mode=self.output_mode,
                output_project=self.output_project,
                preserve_per_role=self.preserve_per_role,
                keep_oem_untouched=self.keep_oem_untouched,
                dry_run=self.dry_run,
                backup=True,
                verbose_oem=self.verbose_oem,
                log=self.log_line.emit,
                progress=self.progress_update.emit,
                cancel_event=self._cancel_event,
            )
            if summary.errors:
                head = "\\n".join(summary.errors[:6])
                if len(summary.errors) > 6:
                    head += f"\\n… (+{len(summary.errors) - 6} autre(s) erreur(s) dans le journal)"
                self.done.emit(False, head, summary.working_project)
            else:
                extra = " · ART annulé" if summary.art_cancelled else ""
                msg = (
                    f"Terminé ({'Simulation' if self.dry_run else summary.output_mode}) en {summary.elapsed_sec}s : "
                    f"{summary.signed_count} signé(s) · {summary.skipped_oem_count} OEM/GMS · "
                    f"exceptions SELinux={len(summary.retained_mac_rules)} · "
                    f"symlinks={summary.symlinks_verified} · ART={summary.art_mode_used}{extra}"
                )
                self.done.emit(True, msg, summary.working_project)
        except Exception as exc:
            self.done.emit(False, str(exc), "")


class SingleApkWorker(QThread):
    done = Signal(bool, object, str)

    def __init__(
        self,
        action: str,
        apk_path: Path,
        keys_source: Path,
        *,
        out_path: Path | None = None,
        role: str = "auto",
        project_root: Path | None = None,
        page_align_16k: bool = True,
    ) -> None:
        super().__init__()
        self.action = action
        self.apk_path = apk_path
        self.keys_source = keys_source
        self.out_path = out_path
        self.role = role
        self.project_root = project_root
        self.page_align_16k = page_align_16k

    def run(self) -> None:
        try:
            cfg = _default_sign_cfg(workers=1, page_align_16k=self.page_align_16k)
            if self.action == "detect":
                info = detect_role_for_single_apk(
                    self.apk_path, self.keys_source, cfg, project_root=self.project_root
                )
                self.done.emit(True, {"kind": "detect", "data": info}, "")
            else:
                assert self.out_path is not None
                res = sign_single_apk_with_bundle(
                    self.apk_path,
                    self.keys_source,
                    self.out_path,
                    cfg,
                    role=self.role,
                    project_root=self.project_root,
                )
                self.done.emit(True, {"kind": "sign", "data": res}, "")
        except Exception as exc:
            self.done.emit(False, {}, str(exc))


class ArtWorker(QThread):
    done = Signal(bool, object, str)
    progress = Signal(int, int, str)
    log_line = Signal(str)

    def __init__(
        self,
        project_root: Path,
        action: str,
        include_boot: bool,
        custom_dex2oat: str = "",
        *,
        workers: int = 0,
        compiler_filter: str = "speed-profile",
        eco_mode: bool = True,
        only_existing_oat: bool = False,
    ) -> None:
        super().__init__()
        self.project_root = project_root
        self.action = action
        self.include_boot = include_boot
        self.custom_dex2oat = custom_dex2oat.strip()
        self.workers = workers
        self.compiler_filter = compiler_filter
        self.eco_mode = eco_mode
        self.only_existing_oat = only_existing_oat
        self._cancel_event = threading.Event()

    def request_cancel(self) -> None:
        self._cancel_event.set()

    def run(self) -> None:
        try:
            opts = ArtOptions(
                mode="purge_safe" if self.action == "purge" else "rebuild_dex2oat",
                compiler_filter=self.compiler_filter,
                workers=self.workers,
                eco_mode=self.eco_mode,
                only_existing_oat=self.only_existing_oat,
            )
            if self.custom_dex2oat:
                opts.host_art_dir = Path(self.custom_dex2oat)
            if self.action == "scan":
                env = discover_art_environment(self.project_root, opts)
                self.done.emit(True, {"kind": "scan", "env": env}, "")
            else:
                res = run_art_maintenance(
                    self.project_root,
                    opts,
                    action=self.action,
                    include_boot_images=self.include_boot,
                    sync_mio=True,
                    backup=True,
                    progress=lambda d, t, m: self.progress.emit(d, t, m),
                    log_cb=lambda line: self.log_line.emit(line),
                    cancel_event=self._cancel_event,
                )
                self.done.emit(True, {"kind": self.action, "res": res}, "")
        except Exception as exc:
            self.done.emit(False, {}, str(exc))


class MioSignWindow(QMainWindow):
    def __init__(self) -> None:
        super().__init__()
        self.setWindowTitle("MioSign Studio")
        self.resize(1120, 740)
        self.setMinimumSize(900, 600)

        self._active_project: Path | None = None
        self._active_worker: QThread | None = None
        self._last_bundle_path: str = ""

        root = QWidget()
        root_lay = QHBoxLayout(root)
        root_lay.setContentsMargins(0, 0, 0, 0)
        root_lay.setSpacing(0)

        # Barre latérale (4 onglets : Accueil, Key Maker, Signer, Cache ART)
        sidebar = QFrame()
        sidebar.setObjectName("sidebar")
        sidebar.setFixedWidth(210)
        side_lay = QVBoxLayout(sidebar)
        side_lay.setContentsMargins(14, 18, 14, 16)
        side_lay.setSpacing(6)

        brand = QLabel("MioSign Studio")
        brand.setObjectName("brandTitle")
        side_lay.addWidget(brand)
        sub_brand = QLabel("ROM Resigner · sans vbmeta")
        sub_brand.setObjectName("muted")
        side_lay.addWidget(sub_brand)
        side_lay.addSpacing(14)

        self.nav_group = QButtonGroup(self)
        self.nav_group.setExclusive(True)
        self.nav_buttons: list[QPushButton] = []
        for idx, label in enumerate(("Accueil", "Key Maker", "Signer", "Cache ART")):
            btn = QPushButton(label)
            btn.setObjectName("navBtn")
            btn.setCheckable(True)
            btn.setCursor(Qt.CursorShape.PointingHandCursor)
            if idx == 0:
                btn.setChecked(True)
            btn.clicked.connect(lambda _c=False, i=idx, lbl=label: self._switch_tab(i, lbl))
            self.nav_group.addButton(btn, idx)
            self.nav_buttons.append(btn)
            side_lay.addWidget(btn)

        side_lay.addStretch(1)
        self.sidebar_status = QLabel("Aucun projet sélectionné")
        self.sidebar_status.setObjectName("muted")
        self.sidebar_status.setWordWrap(True)
        side_lay.addWidget(self.sidebar_status)
        root_lay.addWidget(sidebar)

        # Zone principale
        right = QWidget()
        right.setObjectName("contentArea")
        right_lay = QVBoxLayout(right)
        right_lay.setContentsMargins(0, 0, 0, 0)
        right_lay.setSpacing(0)

        topbar = QFrame()
        topbar.setObjectName("topBar")
        topbar.setFixedHeight(56)
        top_lay = QHBoxLayout(topbar)
        top_lay.setContentsMargins(24, 0, 24, 0)
        self.breadcrumb = QLabel("MioSign  /  Accueil")
        self.breadcrumb.setObjectName("breadcrumb")
        top_lay.addWidget(self.breadcrumb)
        top_lay.addStretch(1)
        self.busy_bar = QProgressBar()
        self.busy_bar.setFixedWidth(160)
        self.busy_bar.setRange(0, 1)
        self.busy_bar.setValue(0)
        self.busy_bar.setTextVisible(False)
        self.busy_bar.setVisible(False)
        top_lay.addWidget(self.busy_bar)
        right_lay.addWidget(topbar)

        self.stack = QStackedWidget()
        self.stack.addWidget(self._build_home_page())
        self.stack.addWidget(self._build_keymaker_page())
        self.stack.addWidget(self._build_signer_page())
        self.stack.addWidget(self._build_art_page())
        right_lay.addWidget(self.stack, 1)

        root_lay.addWidget(right, 1)
        self.setCentralWidget(root)

    def _switch_tab(self, idx: int, label: str) -> None:
        self.stack.setCurrentIndex(idx)
        self.breadcrumb.setText(f"MioSign  /  {label}")
        if idx == 2:
            self._refresh_signer_header()
            if self._last_bundle_path and not self.single_key_edit.text().strip():
                self.single_key_edit.setText(self._last_bundle_path)
            if self._active_project is not None and not self.single_proj_edit.text().strip():
                self.single_proj_edit.setText(str(self._active_project))

    def _set_busy(self, busy: bool) -> None:
        self.busy_bar.setVisible(busy)
        self.busy_bar.setRange(0, 0 if busy else 1)
        for btn in (
            self.btn_sync_proj,
            self.btn_verify,
            self.btn_gen_key,
            self.btn_open_key,
            self.btn_dry_run,
            self.btn_sign_run,
            self.btn_single_detect,
            self.btn_single_sign,
            self.btn_art_scan,
            self.btn_art_purge,
            self.btn_art_rebuild,
            self.art_workers,
            self.art_filter_combo,
            self.art_eco_mode,
            self.art_only_existing_oat,
        ):
            btn.setEnabled(not busy)
        self.btn_sign_cancel.setEnabled(busy and isinstance(self._active_worker, PipelineWorker))
        self.btn_art_cancel.setEnabled(busy and isinstance(self._active_worker, ArtWorker))

    # ------------------------------------------------------------------ ACCUEIL
    def _build_home_page(self) -> QWidget:
        page = QWidget()
        page.setObjectName("contentArea")
        lay = QVBoxLayout(page)
        lay.setContentsMargins(24, 22, 24, 22)
        lay.setSpacing(16)

        title = QLabel("Accueil")
        title.setObjectName("pageTitle")
        lay.addWidget(title)
        desc = QLabel("Sélectionne un projet Mio-Kitchen unpacké pour synchroniser les partitions et vérifier la chaîne de confiance.")
        desc.setObjectName("muted")
        lay.addWidget(desc)

        card_proj, c_lay = _make_card()
        lbl_p = QLabel("Projet Mio-Kitchen")
        lbl_p.setObjectName("sectionTitle")
        c_lay.addWidget(lbl_p)
        row = QHBoxLayout()
        row.setSpacing(10)
        self.home_proj_edit = QLineEdit()
        self.home_proj_edit.setPlaceholderText("/chemin/vers/projet_mio_kitchen")
        btn_browse = QPushButton("Parcourir…")
        btn_browse.clicked.connect(self._browse_home_project)
        self.btn_sync_proj = QPushButton("Synchroniser")
        self.btn_sync_proj.clicked.connect(self._start_sync_project)
        self.btn_verify = QPushButton("VERIFY")
        self.btn_verify.setObjectName("primaryBtn")
        self.btn_verify.clicked.connect(self._start_verify)
        row.addWidget(self.home_proj_edit, 1)
        row.addWidget(btn_browse)
        row.addWidget(self.btn_sync_proj)
        row.addWidget(self.btn_verify)
        c_lay.addLayout(row)
        lay.addWidget(card_proj)

        card_parts, cp_lay = _make_card()
        lbl_pt = QLabel("Partitions unpackées détectées")
        lbl_pt.setObjectName("sectionTitle")
        cp_lay.addWidget(lbl_pt)
        self.part_table = QTableWidget(0, 6)
        self.part_table.setHorizontalHeaderLabels(["Partition", "FS", "APK", "JAR", "APEX", "Cache oat/"])
        self.part_table.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
        self.part_table.verticalHeader().setVisible(False)
        self.part_table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        self.part_table.setMinimumHeight(180)
        cp_lay.addWidget(self.part_table)
        lay.addWidget(card_parts, 1)

        card_ver, cv_lay = _make_card()
        lbl_vt = QLabel("Résultat VERIFY — Chaîne de confiance détectée")
        lbl_vt.setObjectName("sectionTitle")
        cv_lay.addWidget(lbl_vt)
        self.verify_summary = QLabel("Clique sur VERIFY pour analyser les clés, rôles, sharedUserId et mac_permissions.xml.")
        self.verify_summary.setObjectName("muted")
        self.verify_summary.setWordWrap(True)
        cv_lay.addWidget(self.verify_summary)
        self.verify_table = QTableWidget(0, 2)
        self.verify_table.setHorizontalHeaderLabels(["Rôle / Groupe détecté", "Détail / Paquets"])
        self.verify_table.horizontalHeader().setSectionResizeMode(0, QHeaderView.ResizeMode.ResizeToContents)
        self.verify_table.horizontalHeader().setSectionResizeMode(1, QHeaderView.ResizeMode.Stretch)
        self.verify_table.verticalHeader().setVisible(False)
        self.verify_table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        self.verify_table.setMinimumHeight(170)
        cv_lay.addWidget(self.verify_table)
        lay.addWidget(card_ver, 1)
        return page

    def _browse_home_project(self) -> None:
        chosen = QFileDialog.getExistingDirectory(self, "Sélectionner un projet Mio-Kitchen")
        if chosen:
            self.home_proj_edit.setText(chosen)
            self._start_sync_project()

    def _start_sync_project(self) -> None:
        proj = _valid_dir(self.home_proj_edit.text())
        if proj is None:
            QMessageBox.warning(self, "Dossier introuvable", "Sélectionne un dossier de projet Mio-Kitchen valide.")
            return
        self._active_project = proj
        self.sidebar_status.setText(f"Projet : {proj.name}")
        if not self.art_proj_edit.text().strip():
            self.art_proj_edit.setText(str(proj.with_name(f"{proj.name}_miosign")))
        self._set_busy(True)
        worker = SyncProjectWorker(proj)
        self._active_worker = worker
        worker.done.connect(self._on_sync_done)
        worker.start()

    def _on_sync_done(self, ok: bool, rows: list, err: str) -> None:
        self._set_busy(False)
        if not ok:
            QMessageBox.warning(self, "Erreur de synchronisation", err)
            return
        self.part_table.setRowCount(len(rows))
        for i, row in enumerate(rows):
            for c, val in enumerate((row["name"], row["fs_type"], row["apk"], row["jar"], row["apex"], row["oat"])):
                item = QTableWidgetItem(str(val))
                if c >= 2:
                    item.setTextAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
                self.part_table.setItem(i, c, item)
        self._refresh_signer_header()

    def _start_verify(self) -> None:
        proj = _valid_dir(self.home_proj_edit.text())
        if proj is None:
            QMessageBox.warning(self, "Dossier introuvable", "Sélectionne d'abord un projet Mio-Kitchen valide.")
            return
        self._active_project = proj
        self.sidebar_status.setText(f"Projet : {proj.name}")
        self.verify_summary.setText("Analyse en cours (certificats, sharedUserId, mac_permissions.xml)…")
        self._set_busy(True)
        worker = VerifyWorker(proj, keep_oem=self.sign_keep_oem.isChecked())
        self._active_worker = worker
        worker.done.connect(self._on_verify_done)
        worker.start()

    def _on_verify_done(self, ok: bool, data: dict, err: str) -> None:
        self._set_busy(False)
        if not ok:
            self.verify_summary.setText(f"Erreur : {err}")
            QMessageBox.warning(self, "Erreur VERIFY", err)
            return
        parts = ", ".join(data.get("partitions", [])) or "aucune"
        mac_n = len(data.get("mac_files", []))
        conflicts = len(data.get("split_shared_uids", []))
        apex_n = data.get("apex_count", 0)
        self.verify_summary.setText(
            f"Partitions : {parts}  ·  Paquets : {data.get('nodes_total', 0)}  ·  "
            f"mac_permissions : {mac_n}  ·  APEX protégés : {apex_n}  ·  "
            f"Conflits sharedUserId : {conflicts}  ·  vbmeta : non modifié"
        )
        entries: list[tuple[str, str]] = []
        for role, count in sorted(data.get("role_counts", {}).items()):
            entries.append((f"Rôle : {role}", f"{count} paquet(s)"))
        for uid, count in sorted(data.get("shared_uid_groups", {}).items()):
            entries.append((f"sharedUserId : {uid}", f"{count} paquet(s) liés"))
        for conflict in data.get("split_shared_uids", []):
            entries.append(("ALERTE conflit UID", str(conflict)))
        for link in data.get("broken_sig_perm_links", [])[:10]:
            entries.append(("ALERTE permission signature", str(link)))
        for ret in data.get("retained_preview", []):
            entries.append(("SELinux ciblé (APEX/OEM)", str(ret)))
        for aw in data.get("apex_warnings", []):
            entries.append(("INFO inspection APEX", str(aw)))
        self.verify_table.setRowCount(len(entries))
        for i, (k, v) in enumerate(entries):
            self.verify_table.setItem(i, 0, QTableWidgetItem(k))
            self.verify_table.setItem(i, 1, QTableWidgetItem(v))

    # ------------------------------------------------------------------ KEY MAKER
    def _build_keymaker_page(self) -> QWidget:
        page = QWidget()
        page.setObjectName("contentArea")
        lay = QVBoxLayout(page)
        lay.setContentsMargins(24, 22, 24, 22)
        lay.setSpacing(16)

        title = QLabel("Key Maker")
        title.setObjectName("pageTitle")
        lay.addWidget(title)
        desc = QLabel("Crée ou inspecte un fichier .key réutilisable sans mot de passe (compatible Web Studio et Ubuntu).")
        desc.setObjectName("muted")
        lay.addWidget(desc)

        card_gen, cg_lay = _make_card()
        lbl_g = QLabel("Créer un nouveau fichier .key")
        lbl_g.setObjectName("sectionTitle")
        cg_lay.addWidget(lbl_g)
        form = QFormLayout()
        form.setSpacing(10)
        self.km_name = QLineEdit("miosign_keys")
        self.km_mode = QComboBox()
        self.km_mode.addItem("Trousseau par rôle (8 clés distinctes recommandé)", "role_set")
        self.km_mode.addItem("Clé unique partagée", "single")
        self.km_algo = QComboBox()
        self.km_algo.addItem("RSA-4096 (recommandé)", "RSA-4096")
        self.km_algo.addItem("RSA-2048", "RSA-2048")
        self.km_algo.addItem("EC-P256", "EC-P256")
        self.km_cn = QLineEdit("MioSign Local")
        self.km_days = QSpinBox()
        self.km_days.setRange(365, 18250)
        self.km_days.setValue(9125)
        form.addRow("Nom du fichier :", self.km_name)
        form.addRow("Structure :", self.km_mode)
        form.addRow("Algorithme :", self.km_algo)
        form.addRow("Common Name (CN) :", self.km_cn)
        form.addRow("Validité (jours) :", self.km_days)
        cg_lay.addLayout(form)

        row_btn = QHBoxLayout()
        self.btn_gen_key = QPushButton("Générer et enregistrer .key")
        self.btn_gen_key.setObjectName("primaryBtn")
        self.btn_gen_key.clicked.connect(self._start_keygen)
        self.btn_open_key = QPushButton("Inspecter un .key existant…")
        self.btn_open_key.clicked.connect(self._inspect_existing_key)
        row_btn.addWidget(self.btn_gen_key)
        row_btn.addWidget(self.btn_open_key)
        row_btn.addStretch(1)
        cg_lay.addLayout(row_btn)
        lay.addWidget(card_gen)

        card_info, ci_lay = _make_card()
        lbl_i = QLabel("Fichier .key actif (aucun mot de passe requis)")
        lbl_i.setObjectName("sectionTitle")
        ci_lay.addWidget(lbl_i)
        self.km_status = QLabel("Aucun fichier .key chargé.")
        self.km_status.setObjectName("muted")
        self.km_status.setWordWrap(True)
        ci_lay.addWidget(self.km_status)
        self.km_table = QTableWidget(0, 2)
        self.km_table.setHorizontalHeaderLabels(["Rôle Android", "Empreinte SHA-256"])
        self.km_table.horizontalHeader().setSectionResizeMode(0, QHeaderView.ResizeMode.ResizeToContents)
        self.km_table.horizontalHeader().setSectionResizeMode(1, QHeaderView.ResizeMode.Stretch)
        self.km_table.verticalHeader().setVisible(False)
        self.km_table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        ci_lay.addWidget(self.km_table)
        lay.addWidget(card_info, 1)
        return page

    def _display_bundle(self, path_str: str, bundle: dict) -> None:
        self._last_bundle_path = path_str
        self.sign_key_edit.setText(path_str)
        if hasattr(self, "single_key_edit"):
            self.single_key_edit.setText(path_str)
        self.km_status.setText(
            f"{path_str}  ·  mode={bundle.get('mode')}  ·  algo={bundle.get('algorithm')}  ·  CN={bundle.get('subjectCn')}"
        )
        keys = bundle.get("keys", {})
        self.km_table.setRowCount(len(keys))
        mono = QFont("monospace", 10)
        for i, (role, entry) in enumerate(keys.items()):
            self.km_table.setItem(i, 0, QTableWidgetItem(role))
            fp_item = QTableWidgetItem(str(entry.get("sha256", "")))
            fp_item.setFont(mono)
            self.km_table.setItem(i, 1, fp_item)

    def _start_keygen(self) -> None:
        default_name = (self.km_name.text().strip() or "miosign_keys")
        if not default_name.endswith(".key"):
            default_name = f"{default_name}.key"
        save_path, _ = QFileDialog.getSaveFileName(self, "Enregistrer le fichier .key", default_name, "Clé MioSign (*.key)")
        if not save_path:
            return
        self._set_busy(True)
        worker = KeygenWorker(
            Path(save_path),
            name=self.km_name.text().strip() or "miosign_keys",
            mode=str(self.km_mode.currentData()),
            algorithm=str(self.km_algo.currentData()),
            common_name=self.km_cn.text().strip() or "MioSign Local",
            validity_days=int(self.km_days.value()),
        )
        self._active_worker = worker
        worker.done.connect(self._on_keygen_done)
        worker.start()

    def _on_keygen_done(self, ok: bool, payload: dict, err: str) -> None:
        self._set_busy(False)
        if not ok:
            QMessageBox.warning(self, "Erreur Key Maker", err)
            return
        self._display_bundle(payload["path"], payload["bundle"])
        QMessageBox.information(self, "Clé créée", f"Fichier .key prêt à l'emploi (sans mot de passe) :\\n{payload['path']}")

    def _inspect_existing_key(self) -> None:
        path_str, _ = QFileDialog.getOpenFileName(self, "Ouvrir un fichier .key", "", "Clé MioSign (*.key)")
        if not path_str:
            return
        try:
            bundle = inspect_key_bundle(Path(path_str))
            self._display_bundle(path_str, bundle)
        except Exception as exc:
            QMessageBox.warning(self, "Fichier .key invalide", str(exc))

    # ------------------------------------------------------------------ SIGNER
    def _build_signer_page(self) -> QWidget:
        page = QWidget()
        page.setObjectName("contentArea")
        lay = QVBoxLayout(page)
        lay.setContentsMargins(24, 22, 24, 22)
        lay.setSpacing(16)

        title = QLabel("Signer")
        title.setObjectName("pageTitle")
        lay.addWidget(title)
        self.sign_project_label = QLabel("Projet actif : aucun (sélectionne-le dans Accueil)")
        self.sign_project_label.setObjectName("muted")
        lay.addWidget(self.sign_project_label)

        self.signer_tabs = QTabWidget()

        rom_tab = QWidget()
        rom_lay = QVBoxLayout(rom_tab)
        rom_lay.setContentsMargins(0, 12, 0, 0)
        rom_lay.setSpacing(14)

        card_opts, co_lay = _make_card()
        form = QFormLayout()
        form.setSpacing(10)

        self.sign_key_source = QComboBox()
        self.sign_key_source.addItem("Importer un fichier .key (sans mot de passe)", "import")
        self.sign_key_source.addItem("Générer un nouveau trousseau par rôle (.key)", "new_role")
        self.sign_key_source.addItem("Clés aléatoires éphémères", "random")
        self.sign_key_source.currentIndexChanged.connect(self._toggle_key_row)
        form.addRow("Source des clés :", self.sign_key_source)

        key_row = QHBoxLayout()
        self.sign_key_edit = QLineEdit()
        self.sign_key_edit.setPlaceholderText("/chemin/vers/cles.key")
        self.btn_browse_key = QPushButton("Parcourir .key…")
        self.btn_browse_key.clicked.connect(self._browse_sign_key)
        key_row.addWidget(self.sign_key_edit, 1)
        key_row.addWidget(self.btn_browse_key)
        self.key_row_widget = QWidget()
        self.key_row_widget.setLayout(key_row)
        form.addRow("Fichier .key :", self.key_row_widget)

        self.sign_out_mode = QComboBox()
        self.sign_out_mode.addItem("Projet miroir (<projet>_miosign — recommandé)", "mirror")
        self.sign_out_mode.addItem("Sur place (sauvegarde config/)", "in_place")
        form.addRow("Sortie :", self.sign_out_mode)

        self.sign_art_mode = QComboBox()
        self.sign_art_mode.addItem("purge_safe (supprimer les caches ART obsolètes)", "purge_safe")
        self.sign_art_mode.addItem("rebuild_dex2oat (tenter la régénération)", "rebuild_dex2oat")
        form.addRow("Cache ART auto :", self.sign_art_mode)

        co_lay.addLayout(form)

        checks_row = QHBoxLayout()
        self.sign_keep_oem = QCheckBox("Protéger OEM / GMS")
        self.sign_keep_oem.setChecked(True)
        self.sign_align_16k = QCheckBox("Alignement 16 Ko")
        self.sign_align_16k.setChecked(True)
        self.sign_verbose = QCheckBox("Journal détaillé")
        self.sign_verbose.setChecked(False)
        self.sign_workers = QSpinBox()
        self.sign_workers.setRange(1, 16)
        self.sign_workers.setValue(4)
        checks_row.addWidget(self.sign_keep_oem)
        checks_row.addWidget(self.sign_align_16k)
        checks_row.addWidget(self.sign_verbose)
        checks_row.addStretch(1)
        checks_row.addWidget(QLabel("Workers :"))
        checks_row.addWidget(self.sign_workers)
        co_lay.addLayout(checks_row)

        act_row = QHBoxLayout()
        self.btn_dry_run = QPushButton("Simulation (Dry-Run)")
        self.btn_dry_run.clicked.connect(lambda: self._start_pipeline(dry_run=True))
        self.btn_sign_run = QPushButton("Signer le projet")
        self.btn_sign_run.setObjectName("primaryBtn")
        self.btn_sign_run.clicked.connect(lambda: self._start_pipeline(dry_run=False))
        self.btn_sign_cancel = QPushButton("Annuler")
        self.btn_sign_cancel.setEnabled(False)
        self.btn_sign_cancel.clicked.connect(self._cancel_pipeline)
        self.btn_open_mirror = QPushButton("Ouvrir dossier cible")
        self.btn_open_mirror.setEnabled(False)
        self.btn_open_mirror.clicked.connect(self._open_target_folder)
        self.btn_copy_log = QPushButton("Copier log")
        self.btn_copy_log.clicked.connect(self._copy_sign_log)
        self.btn_export_log = QPushButton("Exporter .log")
        self.btn_export_log.clicked.connect(self._export_sign_log)
        act_row.addWidget(self.btn_dry_run)
        act_row.addWidget(self.btn_sign_run)
        act_row.addWidget(self.btn_sign_cancel)
        act_row.addStretch(1)
        act_row.addWidget(self.btn_open_mirror)
        act_row.addWidget(self.btn_copy_log)
        act_row.addWidget(self.btn_export_log)
        co_lay.addLayout(act_row)
        rom_lay.addWidget(card_opts)

        # Barre de progression & compteurs live
        stats_row = QHBoxLayout()
        self.sign_phase_label = QLabel("En attente")
        self.sign_phase_label.setObjectName("sectionTitle")
        self.sign_stats_label = QLabel("Signés : 0  ·  OEM/GMS : 0  ·  APEX : 0  ·  Erreurs : 0  ·  0s")
        self.sign_stats_label.setObjectName("muted")
        stats_row.addWidget(self.sign_phase_label)
        stats_row.addStretch(1)
        stats_row.addWidget(self.sign_stats_label)
        rom_lay.addLayout(stats_row)

        self.sign_progress = QProgressBar()
        self.sign_progress.setRange(0, 100)
        self.sign_progress.setValue(0)
        self.sign_progress.setFixedHeight(8)
        rom_lay.addWidget(self.sign_progress)

        self._sign_raw_logs: list[str] = []
        self._last_target_dir: str = ""
        self.sign_log = QTextEdit()
        self.sign_log.setObjectName("logBox")
        self.sign_log.setReadOnly(True)
        rom_lay.addWidget(self.sign_log, 1)

        self.signer_tabs.addTab(rom_tab, "ROM complète")
        self.signer_tabs.addTab(self._build_single_apk_tab(), "APK individuel")
        lay.addWidget(self.signer_tabs, 1)
        return page

    def _append_sign_log(self, line: str) -> None:
        self._sign_raw_logs.append(line)
        esc = html.escape(line)
        if line.startswith(("[ERREUR", "[BLOCAGE")):
            color = "#f87171"
        elif line.startswith(("[OK]", "[SIGNÉ", "[RÉSUMÉ")):
            color = "#4ade80"
        elif line.startswith(("[ÉTAPE", "[PLAN", "[MIROIR")):
            color = "#60a5fa"
        elif line.startswith(("[ALERTE", "[OEM")):
            color = "#fbbf24"
        else:
            color = "#e2e8f0"
        self.sign_log.append(f'<span style="color:{color};">{esc}</span>')
        cursor = self.sign_log.textCursor()
        cursor.movePosition(QTextCursor.MoveOperation.End)
        self.sign_log.setTextCursor(cursor)

    def _on_pipeline_progress(self, done: int, total: int, phase: str, stats: dict) -> None:
        self.sign_progress.setRange(0, max(1, total))
        self.sign_progress.setValue(done)
        self.sign_phase_label.setText(f"{phase} ({done}%)")
        self.sign_stats_label.setText(
            f"Signés : {stats.get('signed', 0)}  ·  OEM/GMS : {stats.get('oem', 0)}  ·  "
            f"APEX : {stats.get('apex', 0)}  ·  Erreurs : {stats.get('errors', 0)}  ·  "
            f"{stats.get('elapsed', 0)}s"
        )

    def _copy_sign_log(self) -> None:
        QApplication.clipboard().setText("\\n".join(self._sign_raw_logs))

    def _export_sign_log(self) -> None:
        if not self._sign_raw_logs:
            return
        save_path, _ = QFileDialog.getSaveFileName(self, "Exporter le journal", "miosign.log", "Journal (*.log *.txt)")
        if save_path:
            Path(save_path).write_text("\\n".join(self._sign_raw_logs) + "\\n", encoding="utf-8")

    def _open_target_folder(self) -> None:
        if self._last_target_dir and Path(self._last_target_dir).is_dir():
            QDesktopServices.openUrl(QUrl.fromLocalFile(self._last_target_dir))

    def _toggle_key_row(self) -> None:
        self.key_row_widget.setVisible(self.sign_key_source.currentData() == "import")

    def _refresh_signer_header(self) -> None:
        if self._active_project is not None:
            self.sign_project_label.setText(f"Projet actif : {self._active_project}  ·  vbmeta non modifié")
        else:
            self.sign_project_label.setText("Projet actif : aucun (sélectionne-le dans Accueil)")

    def _browse_sign_key(self) -> None:
        p, _ = QFileDialog.getOpenFileName(self, "Choisir un fichier .key", "", "Clé MioSign (*.key)")
        if p:
            self.sign_key_edit.setText(p)

    def _start_pipeline(self, *, dry_run: bool) -> None:
        proj = self._active_project or _valid_dir(self.home_proj_edit.text())
        if proj is None:
            QMessageBox.warning(self, "Projet manquant", "Sélectionne d'abord un projet Mio-Kitchen dans l'onglet Accueil.")
            return
        src_mode = str(self.sign_key_source.currentData())
        keys_source: Path | None = None
        preserve_per_role = True

        if src_mode == "import":
            raw_key = self.sign_key_edit.text().strip()
            if not raw_key or not Path(raw_key).is_file():
                QMessageBox.warning(self, "Fichier .key manquant", "Importe un fichier .key valide (sans mot de passe).")
                return
            try:
                bundle = inspect_key_bundle(Path(raw_key))
                preserve_per_role = bundle.get("mode", "role_set") != "single"
            except Exception as exc:
                QMessageBox.warning(self, "Fichier .key invalide", str(exc))
                return
            keys_source = Path(raw_key)
        elif src_mode == "new_role" and not dry_run:
            save_path, _ = QFileDialog.getSaveFileName(
                self,
                "Enregistrer le nouveau trousseau .key",
                str(proj.with_name(f"{proj.name}.key")),
                "Clé MioSign (*.key)",
            )
            if not save_path:
                return
            try:
                generate_key_bundle(Path(save_path), mode="role_set", algorithm="RSA-4096")
                keys_source = Path(save_path) if save_path.endswith(".key") else Path(f"{save_path}.key")
                self.sign_key_edit.setText(str(keys_source))
            except Exception as exc:
                QMessageBox.warning(self, "Erreur de génération", str(exc))
                return

        out_mode = str(self.sign_out_mode.currentData())
        out_project = proj.with_name(f"{proj.name}_miosign") if out_mode == "mirror" else None
        self._sign_raw_logs = []
        self.sign_log.clear()
        self.sign_progress.setValue(0)
        self.sign_phase_label.setText("Démarrage…")
        self.sign_stats_label.setText("Signés : 0  ·  OEM/GMS : 0  ·  APEX : 0  ·  Erreurs : 0  ·  0s")
        self._append_sign_log(f"--- Lancement ({'Dry-Run' if dry_run else out_mode}) sur {proj} ---")
        self._set_busy(True)
        worker = PipelineWorker(
            proj,
            keys_source,
            out_mode,
            out_project,
            str(self.sign_art_mode.currentData()),
            preserve_per_role,
            self.sign_keep_oem.isChecked(),
            self.sign_align_16k.isChecked(),
            int(self.sign_workers.value()),
            dry_run,
            verbose_oem=self.sign_verbose.isChecked(),
        )
        self._active_worker = worker
        worker.log_line.connect(self._append_sign_log)
        worker.progress_update.connect(self._on_pipeline_progress)
        worker.done.connect(self._on_pipeline_done)
        worker.start()

    def _cancel_pipeline(self) -> None:
        if isinstance(self._active_worker, PipelineWorker):
            self._active_worker.request_cancel()
            self.btn_sign_cancel.setEnabled(False)
            self._append_sign_log("[ANNULATION] Arrêt propre demandé…")

    def _on_pipeline_done(self, ok: bool, msg: str, working_project: str) -> None:
        self._set_busy(False)
        if working_project:
            self._last_target_dir = working_project
            self.art_proj_edit.setText(working_project)
            if hasattr(self, "single_proj_edit"):
                self.single_proj_edit.setText(working_project)
            self.btn_open_mirror.setEnabled(Path(working_project).is_dir())
        if ok:
            self._append_sign_log(f"[OK] {msg}")
            QMessageBox.information(self, "MioSign terminé", msg)
        else:
            self._append_sign_log(f"[ERREUR] {msg}")
            QMessageBox.warning(self, "Exécution stoppée", msg)

    # ------------------------------------------------------------------ APK INDIVIDUEL (sous-onglet de Signer)
    def _build_single_apk_tab(self) -> QWidget:
        page = QWidget()
        lay = QVBoxLayout(page)
        lay.setContentsMargins(0, 12, 0, 0)
        lay.setSpacing(14)

        desc = QLabel(
            "Signe ou met à jour un seul APK avec ton fichier .key. "
            "MioSign détecte automatiquement le bon rôle (clé déjà utilisée, mac_permissions.xml ou sharedUserId)."
        )
        desc.setObjectName("muted")
        desc.setWordWrap(True)
        lay.addWidget(desc)

        card, c_lay = _make_card()
        form = QFormLayout()
        form.setSpacing(10)

        apk_row = QHBoxLayout()
        self.single_apk_edit = QLineEdit()
        self.single_apk_edit.setPlaceholderText("/chemin/vers/app.apk")
        btn_apk = QPushButton("Parcourir APK…")
        btn_apk.clicked.connect(self._browse_single_apk)
        apk_row.addWidget(self.single_apk_edit, 1)
        apk_row.addWidget(btn_apk)
        form.addRow("APK source :", apk_row)

        key_row = QHBoxLayout()
        self.single_key_edit = QLineEdit()
        self.single_key_edit.setPlaceholderText("/chemin/vers/cles.key")
        btn_key = QPushButton("Parcourir .key…")
        btn_key.clicked.connect(self._browse_single_key)
        key_row.addWidget(self.single_key_edit, 1)
        key_row.addWidget(btn_key)
        form.addRow("Fichier .key :", key_row)

        proj_row = QHBoxLayout()
        self.single_proj_edit = QLineEdit()
        self.single_proj_edit.setPlaceholderText("Optionnel : projet Mio-Kitchen pour lire mac_permissions.xml")
        btn_proj = QPushButton("Dossier ROM…")
        btn_proj.clicked.connect(self._browse_single_project)
        proj_row.addWidget(self.single_proj_edit, 1)
        proj_row.addWidget(btn_proj)
        form.addRow("Projet ROM :", proj_row)

        out_row = QHBoxLayout()
        self.single_out_edit = QLineEdit()
        self.single_out_edit.setPlaceholderText("Laisser vide pour créer <nom>_signed.apk à côté de la source")
        btn_out = QPushButton("Enregistrer sous…")
        btn_out.clicked.connect(self._browse_single_out)
        out_row.addWidget(self.single_out_edit, 1)
        out_row.addWidget(btn_out)
        form.addRow("APK de sortie :", out_row)

        self.single_role_combo = QComboBox()
        self.single_role_combo.addItem("Auto-détection (recommandé)", "auto")
        for role in TRUST_ROLES:
            self.single_role_combo.addItem(f"Forcer : {role}", role)
        form.addRow("Clé / rôle :", self.single_role_combo)

        self.single_align_16k = QCheckBox("Alignement 16 Ko (Android 15/16+)")
        self.single_align_16k.setChecked(True)
        form.addRow("Options :", self.single_align_16k)
        c_lay.addLayout(form)

        act_row = QHBoxLayout()
        self.btn_single_detect = QPushButton("Analyser la clé")
        self.btn_single_detect.clicked.connect(lambda: self._start_single_apk("detect"))
        self.btn_single_sign = QPushButton("Signer cet APK")
        self.btn_single_sign.setObjectName("primaryBtn")
        self.btn_single_sign.clicked.connect(lambda: self._start_single_apk("sign"))
        act_row.addWidget(self.btn_single_detect)
        act_row.addWidget(self.btn_single_sign)
        act_row.addStretch(1)
        c_lay.addLayout(act_row)
        lay.addWidget(card)

        self.single_log = QTextEdit()
        self.single_log.setObjectName("logBox")
        self.single_log.setReadOnly(True)
        self.single_log.setPlaceholderText("Clique sur « Analyser la clé » ou « Signer cet APK ».")
        lay.addWidget(self.single_log, 1)
        return page

    def _browse_single_apk(self) -> None:
        p, _ = QFileDialog.getOpenFileName(self, "Choisir un APK", "", "Applications Android (*.apk)")
        if p:
            self.single_apk_edit.setText(p)
            src = Path(p)
            self.single_out_edit.setText(str(src.with_name(f"{src.stem}_signed.apk")))

    def _browse_single_key(self) -> None:
        p, _ = QFileDialog.getOpenFileName(self, "Choisir un fichier .key", "", "Clé MioSign (*.key)")
        if p:
            self.single_key_edit.setText(p)

    def _browse_single_project(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Projet Mio-Kitchen (optionnel)")
        if d:
            self.single_proj_edit.setText(d)

    def _browse_single_out(self) -> None:
        p, _ = QFileDialog.getSaveFileName(self, "APK signé de sortie", self.single_out_edit.text(), "APK (*.apk)")
        if p:
            self.single_out_edit.setText(p if p.endswith(".apk") else f"{p}.apk")

    def _start_single_apk(self, action: str) -> None:
        raw_apk = self.single_apk_edit.text().strip()
        raw_key = self.single_key_edit.text().strip()
        if not raw_apk or not Path(raw_apk).is_file():
            QMessageBox.warning(self, "APK manquant", "Sélectionne un fichier .apk valide.")
            return
        if not raw_key or not Path(raw_key).is_file():
            QMessageBox.warning(self, "Fichier .key manquant", "Sélectionne un fichier .key valide.")
            return
        apk_path = Path(raw_apk)
        raw_out = self.single_out_edit.text().strip()
        out_path = Path(raw_out) if raw_out else apk_path.with_name(f"{apk_path.stem}_signed.apk")
        proj_root = _valid_dir(self.single_proj_edit.text())

        self._set_busy(True)
        worker = SingleApkWorker(
            action,
            apk_path,
            Path(raw_key),
            out_path=out_path,
            role=str(self.single_role_combo.currentData() or "auto"),
            project_root=proj_root,
            page_align_16k=self.single_align_16k.isChecked(),
        )
        self._active_worker = worker
        worker.done.connect(self._on_single_apk_done)
        worker.start()

    def _on_single_apk_done(self, ok: bool, payload: dict, err: str) -> None:
        self._set_busy(False)
        if not ok:
            self.single_log.append(f"[ERREUR] {err}")
            QMessageBox.warning(self, "Erreur APK individuel", err)
            return
        data = payload.get("data", {})
        if payload.get("kind") == "detect":
            self.single_log.append(
                f"[ANALYSE] paquet={data.get('package_name') or '?'} · "
                f"sharedUserId={data.get('shared_user_id') or '-'} · "
                f"schémas={'/'.join(data.get('apk_schemes', [])) or 'aucun'}"
            )
            self.single_log.append(
                f"[CLÉ DÉTECTÉE] rôle={data.get('detected_role')} · {data.get('reason')}"
            )
            self.single_log.append(f"  SHA-256 clé cible : {data.get('target_key_sha256')}")
        else:
            self.single_log.append(
                f"[SIGNÉ] {data.get('output_path')} · rôle={data.get('role')} · "
                f"{'/'.join(data.get('schemes', []))} · {'16Ko' if data.get('used_16k') else '4Ko'} · "
                f"{data.get('elapsed_ms')} ms"
            )
            self.single_log.append(f"  Raison : {data.get('reason')}")
            self.single_log.append(f"  SHA-256 : {data.get('cert_sha256')}")
            QMessageBox.information(
                self,
                "APK signé",
                f"APK signé avec le rôle « {data.get('role')} » :\\n{data.get('output_path')}",
            )

    # ------------------------------------------------------------------ CACHE ART
    def _build_art_page(self) -> QWidget:
        page = QWidget()
        page.setObjectName("contentArea")
        lay = QVBoxLayout(page)
        lay.setContentsMargins(24, 22, 24, 22)
        lay.setSpacing(16)

        title = QLabel("Cache ART")
        title.setObjectName("pageTitle")
        lay.addWidget(title)
        desc = QLabel("Travaille directement sur place dans le projet indiqué (pré-rempli avec le projet miroir après signature).")
        desc.setObjectName("muted")
        lay.addWidget(desc)

        card_p, cp_lay = _make_card()
        lbl_p = QLabel("Projet concerné (modification sur place)")
        lbl_p.setObjectName("sectionTitle")
        cp_lay.addWidget(lbl_p)
        row = QHBoxLayout()
        self.art_proj_edit = QLineEdit()
        self.art_proj_edit.setPlaceholderText("/chemin/vers/projet_miosign")
        btn_b = QPushButton("Parcourir…")
        btn_b.clicked.connect(self._browse_art_project)
        self.btn_art_scan = QPushButton("Scanner")
        self.btn_art_scan.clicked.connect(lambda: self._start_art("scan"))
        row.addWidget(self.art_proj_edit, 1)
        row.addWidget(btn_b)
        row.addWidget(self.btn_art_scan)
        cp_lay.addLayout(row)

        self.art_include_boot = QCheckBox("Inclure les images boot-*.{art,oat,vdex}")
        cp_lay.addWidget(self.art_include_boot)

        d2o_row = QHBoxLayout()
        self.art_dex2oat_edit = QLineEdit()
        self.art_dex2oat_edit.setPlaceholderText("Auto-détection multi-sources (optionnel : chemin vers dex2oat ou dossier ART)")
        btn_d2o = QPushButton("Choisir dex2oat…")
        btn_d2o.clicked.connect(self._browse_custom_dex2oat)
        d2o_row.addWidget(self.art_dex2oat_edit, 1)
        d2o_row.addWidget(btn_d2o)
        cp_lay.addLayout(d2o_row)

        perf_row = QHBoxLayout()
        perf_row.addWidget(QLabel("Parallélisme (anti-chauffe) :"))
        self.art_workers = QSpinBox()
        self.art_workers.setRange(1, max(2, os.cpu_count() or 2))
        self.art_workers.setValue(recommended_art_workers())
        self.art_workers.setToolTip(
            "Recommandé : ~50 % des cœurs (max 4). Chaque worker utilise -j1 pour éviter la surchauffe CPU."
        )
        perf_row.addWidget(self.art_workers)
        perf_row.addSpacing(12)
        perf_row.addWidget(QLabel("Filtre :"))
        self.art_filter_combo = QComboBox()
        self.art_filter_combo.addItem("speed-profile (recommandé)", "speed-profile")
        self.art_filter_combo.addItem("verify (ultra-rapide / frais)", "verify")
        perf_row.addWidget(self.art_filter_combo)
        perf_row.addSpacing(12)
        self.art_eco_mode = QCheckBox("Mode éco (nice -n 10 + pause 200 ms)")
        self.art_eco_mode.setChecked(True)
        perf_row.addWidget(self.art_eco_mode)
        perf_row.addStretch(1)
        cp_lay.addLayout(perf_row)

        self.art_only_existing_oat = QCheckBox("Uniquement les paquets ayant déjà un cache oat/ (plus rapide)")
        self.art_only_existing_oat.setChecked(False)
        cp_lay.addWidget(self.art_only_existing_oat)

        act_row = QHBoxLayout()
        self.btn_art_purge = QPushButton("Supprimer les caches ART")
        self.btn_art_purge.setObjectName("dangerBtn")
        self.btn_art_purge.clicked.connect(lambda: self._start_art("purge"))
        self.btn_art_rebuild = QPushButton("Régénérer via dex2oat")
        self.btn_art_rebuild.setObjectName("primaryBtn")
        self.btn_art_rebuild.clicked.connect(lambda: self._start_art("rebuild"))
        self.btn_art_cancel = QPushButton("Annuler")
        self.btn_art_cancel.setEnabled(False)
        self.btn_art_cancel.clicked.connect(self._cancel_art)
        self.btn_art_copy = QPushButton("Copier log")
        self.btn_art_copy.clicked.connect(lambda: QApplication.clipboard().setText(self.art_log.toPlainText()))
        self.btn_art_export = QPushButton("Exporter .log")
        self.btn_art_export.clicked.connect(self._export_art_log)
        act_row.addWidget(self.btn_art_purge)
        act_row.addWidget(self.btn_art_rebuild)
        act_row.addWidget(self.btn_art_cancel)
        act_row.addStretch(1)
        act_row.addWidget(self.btn_art_copy)
        act_row.addWidget(self.btn_art_export)
        cp_lay.addLayout(act_row)

        self.art_progress = QProgressBar()
        self.art_progress.setRange(0, 100)
        self.art_progress.setValue(0)
        self.art_progress.setFormat("Prêt")
        cp_lay.addWidget(self.art_progress)
        lay.addWidget(card_p)

        self.art_log = QTextEdit()
        self.art_log.setObjectName("logBox")
        self.art_log.setReadOnly(True)
        lay.addWidget(self.art_log, 1)
        return page

    def _browse_art_project(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Choisir le projet Mio-Kitchen pour Cache ART")
        if d:
            self.art_proj_edit.setText(d)
            self._start_art("scan")

    def _browse_custom_dex2oat(self) -> None:
        d = QFileDialog.getExistingDirectory(self, "Dossier contenant dex2oat (optionnel)")
        if d:
            self.art_dex2oat_edit.setText(d)
            if _valid_dir(self.art_proj_edit.text()) is not None:
                self._start_art("scan")

    def _export_art_log(self) -> None:
        out, _ = QFileDialog.getSaveFileName(self, "Exporter le log Cache ART", "miosign-art.log", "Logs (*.log *.txt)")
        if out:
            Path(out).write_text(self.art_log.toPlainText(), encoding="utf-8")

    def _append_art_log(self, line: str) -> None:
        self.art_log.append(line)
        bar = self.art_log.verticalScrollBar()
        if bar is not None:
            bar.setValue(bar.maximum())

    def _start_art(self, action: str) -> None:
        proj = _valid_dir(self.art_proj_edit.text())
        if proj is None:
            QMessageBox.warning(self, "Dossier introuvable", "Sélectionne un projet Mio-Kitchen valide pour Cache ART.")
            return
        self._art_streamed = action != "scan"
        self.art_progress.setValue(0)
        self.art_progress.setFormat("Analyse en cours…" if action == "scan" else "Traitement ART en cours…")
        if action == "rebuild":
            self._append_art_log(f"--- Démarrage régénération ART ({proj.name}) ---")
        worker = ArtWorker(
            proj,
            action,
            self.art_include_boot.isChecked(),
            self.art_dex2oat_edit.text(),
            workers=int(self.art_workers.value()),
            compiler_filter=str(self.art_filter_combo.currentData() or "speed-profile"),
            eco_mode=self.art_eco_mode.isChecked(),
            only_existing_oat=self.art_only_existing_oat.isChecked(),
        )
        self._active_worker = worker
        self._set_busy(True)
        worker.progress.connect(self._on_art_progress)
        worker.log_line.connect(self._append_art_log)
        worker.done.connect(self._on_art_done)
        worker.start()

    def _cancel_art(self) -> None:
        if isinstance(self._active_worker, ArtWorker):
            self._active_worker.request_cancel()
            self.btn_art_cancel.setEnabled(False)
            self.art_progress.setFormat("Annulation en cours…")
            self._append_art_log("[ANNULATION] Arrêt propre demandé…")

    def _on_art_progress(self, done: int, total: int, message: str) -> None:
        pct = int((done / max(total, 1)) * 100)
        self.art_progress.setValue(pct)
        self.art_progress.setFormat(f"{pct}% — {message}")

    def _on_art_done(self, ok: bool, payload: dict, err: str) -> None:
        self._set_busy(False)
        if not ok:
            self.art_progress.setFormat("Erreur")
            self._append_art_log(f"[ERREUR] {err}")
            QMessageBox.warning(self, "Erreur Cache ART", err)
            return
        kind = payload.get("kind")
        if kind == "scan":
            env = payload["env"]
            self.art_progress.setValue(100)
            self.art_progress.setFormat("Scan terminé")
            self._append_art_log(
                f"[SCAN] root={env.android_root} · SDK={env.api_level or '?'} ({env.instruction_set}) · "
                f"boot={len(env.boot_images)} · classpaths={len(env.classpath_files)} · "
                f"profils={len(env.profile_files)} · oat={env.oat_files_count} · "
                f"qemu={env.qemu_bin or 'absent'} · sources={len(env.candidates)}"
            )
            if env.candidates:
                for cand in env.candidates[:6]:
                    self._append_art_log(f"  [DETECT:{cand.status}] {cand.path} — {cand.detail}")
            else:
                self._append_art_log("  [DETECT] Aucun dex2oat ni conteneur ART trouvé.")
        else:
            res = payload["res"]
            if res.cancelled:
                self.art_progress.setFormat(f"Annulé — {res.elapsed_sec}s")
            else:
                self.art_progress.setValue(100)
                self.art_progress.setFormat(
                    f"Terminé ({res.execution_mode}, w={res.workers_used}) — {res.elapsed_sec}s"
                )
            self._append_art_log(
                f"[{str(kind).upper()}] mode={res.mode_used} ({res.execution_mode}) · "
                f"workers={res.workers_used} · purgés={len(res.purged_files)} · compilés={len(res.rebuilt_files)} · "
                f"ignorés={res.skipped_packages} · vérifiés={res.validated_files} · "
                f"replis={len(res.failed_packages)}{' · ANNULÉ' if res.cancelled else ''} · {res.elapsed_sec}s"
            )
            if not getattr(self, "_art_streamed", False):
                for line in res.logs:
                    self._append_art_log(f"  {line}")
            for w in res.warnings[:15]:
                self._append_art_log(f"  [NOTE] {w}")


def main() -> int:
    app = QApplication(sys.argv)
    app.setStyle("Fusion")
    app.setStyleSheet(APP_QSS)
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


def test_key_bundle_passwordless_roundtrip(tmp_path: Path) -> None:
    from src.core.keystore import extract_key_bundle_to_dir, generate_key_bundle, inspect_key_bundle

    key_file = tmp_path / "demo.key"
    created = generate_key_bundle(key_file, name="demo", mode="role_set", algorithm="EC-P256", validity_days=365)
    assert key_file.is_file()
    assert created["format"] == "miosign-key-bundle/v1"

    loaded = inspect_key_bundle(key_file)
    assert set(loaded["keys"].keys()) == {
        "platform",
        "shared",
        "media",
        "networkstack",
        "bluetooth",
        "nfc",
        "sdk_sandbox",
        "releasekey",
    }

    extract_dir = tmp_path / "extracted"
    out_dir, mode = extract_key_bundle_to_dir(key_file, extract_dir)
    assert mode == "role_set"
    assert (out_dir / "platform.x509.pem").is_file()
    assert (out_dir / "platform.pk8").is_file()


def test_art_maintenance_purge_in_place(tmp_path: Path) -> None:
    from src.core.art_cache import run_art_maintenance

    cfg = tmp_path / "config"
    oat_dir = tmp_path / "system" / "priv-app" / "Demo" / "oat" / "arm64"
    fw_dir = tmp_path / "system" / "framework" / "arm64"
    cfg.mkdir(parents=True)
    oat_dir.mkdir(parents=True)
    fw_dir.mkdir(parents=True)
    (cfg / "system_fs_type").write_text("ext4\\n", encoding="utf-8")
    (cfg / "system_fs_config").write_text("/ 0 0 0755\\nsystem 0 0 0755\\n", encoding="utf-8")
    (cfg / "system_file_contexts").write_text("/ u:object_r:rootfs:s0\\n/system(/.*)? u:object_r:system_file:s0\\n", encoding="utf-8")
    (tmp_path / "system" / "priv-app" / "Demo" / "Demo.apk").write_bytes(b"apk")
    (oat_dir / "Demo.odex").write_bytes(b"odex")
    (oat_dir / "Demo.vdex").write_bytes(b"vdex")
    (fw_dir / "boot.art").write_bytes(b"bootart")

    res = run_art_maintenance(
        tmp_path,
        ArtOptions(mode="purge_safe"),
        action="purge",
        include_boot_images=True,
        sync_mio=True,
        backup=False,
    )
    assert not (oat_dir / "Demo.odex").exists()
    assert not (oat_dir / "Demo.vdex").exists()
    assert not (fw_dir / "boot.art").exists()
    assert len(res.purged_files) >= 3


def test_zipalign_env_and_probe_detects_missing_tools(tmp_path: Path) -> None:
    from src.core.signer import SignConfig, _zipalign_env, probe_signing_tools

    fake_tools = tmp_path / "tools"
    (fake_tools / "lib64").mkdir(parents=True)
    (fake_tools / "lib").mkdir(parents=True)
    fake_zipalign = fake_tools / "zipalign"
    fake_zipalign.write_bytes(b"")
    env = _zipalign_env(fake_zipalign)
    assert str(fake_tools / "lib64") in env["LD_LIBRARY_PATH"]
    assert str(fake_tools / "lib") in env["LD_LIBRARY_PATH"]

    missing_cfg = SignConfig(
        java_bin=tmp_path / "no_java",
        apksigner_jar=tmp_path / "no_apksigner.jar",
        signapk_jar=tmp_path / "no_signapk.jar",
        zipalign_bin=tmp_path / "no_zipalign",
        conscrypt_lib_dir=tmp_path / "no_lib",
    )
    issues = probe_signing_tools(missing_cfg)
    assert len(issues) >= 3


def test_dex2oat_discovery_finds_nested_elf_and_ignores_junk(tmp_path: Path) -> None:
    import struct
    from src.core.art_cache import discover_dex2oat_candidates, inspect_elf_arch

    nested = tmp_path / "tools" / "deep" / "bin"
    nested.mkdir(parents=True)
    # Faux fichier texte nommé dex2oat (doit être ignoré)
    junk = nested / "dex2oat_fake"
    junk.write_text("not an elf binary", encoding="utf-8")
    # Vrai en-tête ELF64 little-endian x86_64 (e_machine = 0x3E)
    good = nested / "dex2oat64"
    elf_hdr = b"\\x7fELF" + bytes([2, 1, 1, 0]) + b"\\x00" * 8 + struct.pack("<HH", 2, 0x3E) + b"\\x00" * 16
    good.write_bytes(elf_hdr)
    good.chmod(0o755)
    # En-tête ELF64 arm64 (e_machine = 0xB7)
    arm_bin = tmp_path / "system" / "apex" / "com.android.art" / "bin" / "dex2oat64"
    arm_bin.parent.mkdir(parents=True)
    arm_hdr = b"\\x7fELF" + bytes([2, 1, 1, 0]) + b"\\x00" * 8 + struct.pack("<HH", 2, 0xB7) + b"\\x00" * 16
    arm_bin.write_bytes(arm_hdr)
    arm_bin.chmod(0o755)

    assert inspect_elf_arch(junk) == "invalid"
    assert inspect_elf_arch(good) == "x86_64"
    assert inspect_elf_arch(arm_bin) == "arm64"

    found = discover_dex2oat_candidates(tmp_path, ArtOptions(host_art_dir=tmp_path / "nonexistent_dir"))
    paths = {c.path for c in found}
    assert good.resolve() in paths
    assert arm_bin.resolve() in paths
    assert junk.resolve() not in paths


def test_verify_art_outputs_and_apex_detection(tmp_path: Path) -> None:
    from src.core.art_cache import _verify_art_outputs, discover_dex2oat_candidates

    apex = tmp_path / "system" / "system" / "apex" / "com.android.art.capex"
    apex.parent.mkdir(parents=True)
    apex.write_bytes(b"capex-placeholder")

    cands = discover_dex2oat_candidates(tmp_path, ArtOptions(host_art_dir=tmp_path / "empty_dir"))
    assert any(c.source == "apex_archive" and c.path == apex.resolve() for c in cands)

    odex = tmp_path / "Demo.odex"
    vdex = tmp_path / "Demo.vdex"
    odex.write_bytes(b"bad-header-data-0123456789")
    vdex.write_bytes(b"vdex-0123456789")
    ok_bad, _ = _verify_art_outputs(odex, vdex)
    assert not ok_bad

    odex.write_bytes(b"\\x7fELF" + b"\\x00" * 32)
    ok_good, _ = _verify_art_outputs(odex, vdex)
    assert ok_good


def test_qemu_sysroot_links_android_linker64_and_apexes(tmp_path: Path) -> None:
    import struct
    from src.core.art_cache import (
        Dex2OatCandidate,
        _build_dex2oat_env,
        _build_qemu_android_sysroot,
        _payload_has_expected_content,
        _probe_dex2oat_runnable,
    )

    arm_hdr = b"\\x7fELF" + bytes([2, 1, 1, 0]) + b"\\x00" * 8 + struct.pack("<HH", 2, 0xB7) + b"\\x00" * 16
    rt_dir = tmp_path / "rt"
    (rt_dir / "bin").mkdir(parents=True)
    (rt_dir / "lib64" / "bionic").mkdir(parents=True)
    linker = rt_dir / "bin" / "linker64"
    linker.write_bytes(arm_hdr)
    art_dir = tmp_path / "art"
    (art_dir / "lib64").mkdir(parents=True)
    i18n_dir = tmp_path / "i18n"
    (i18n_dir / "lib64").mkdir(parents=True)

    sys_root = tmp_path / "system" / "system"
    (sys_root / "lib64").mkdir(parents=True)
    (sys_root / "bin").mkdir(parents=True)
    # Lien cassé Android /system/bin/linker64 -> /apex/com.android.runtime/bin/linker64 doit être ignoré
    (sys_root / "bin" / "linker64").symlink_to("/apex/com.android.runtime/bin/linker64")

    assert _payload_has_expected_content(rt_dir, require_dex2oat=False)
    assert not _payload_has_expected_content(rt_dir, require_dex2oat=True)

    sysroot_out, found_linker, notes = _build_qemu_android_sysroot(
        tmp_path / "sysroot",
        "arm64",
        sys_root,
        tmp_path,
        {"art": art_dir, "runtime": rt_dir, "i18n": i18n_dir},
    )
    assert sysroot_out is not None and found_linker == linker
    assert (sysroot_out / "system" / "bin" / "linker64").resolve() == linker.resolve()
    assert (sysroot_out / "apex" / "com.android.art").resolve() == art_dir.resolve()
    assert (sysroot_out / "apex" / "com.android.runtime").resolve() == rt_dir.resolve()
    assert (sysroot_out / "apex" / "com.android.i18n").resolve() == i18n_dir.resolve()
    assert any("linker64=" in n for n in notes)
    ld_cfg = sysroot_out / "linkerconfig" / "ld.config.txt"
    assert ld_cfg.is_file()
    ld_txt = ld_cfg.read_text(encoding="utf-8")
    assert "dir.default = " in ld_txt
    assert "dir.default = /\\n" not in ld_txt
    assert "dir.apex = /apex" in ld_txt
    assert "namespace.default.isolated = false" in ld_txt
    assert "/apex/com.android.art/lib64" in ld_txt
    assert "/apex/com.android.os.statsd/lib64" in ld_txt

    data_dir = tmp_path / "data"
    env = _build_dex2oat_env(
        art_dir / "bin" / "dex2oat64",
        sys_root,
        qemu_sysroot=sysroot_out,
        elf_arch="arm64",
        android_data_dir=data_dir,
    )
    assert "/apex/com.android.art/lib64" in env["LD_LIBRARY_PATH"]
    assert "/apex/com.android.runtime/lib64/bionic" in env["LD_LIBRARY_PATH"]
    assert env["ANDROID_ROOT"] == "/system"
    assert env["ANDROID_DATA"] == str(data_dir)
    assert data_dir.is_dir()

    # Vérifier que _probe_dex2oat_runnable passe bien -L <sysroot> à qemu
    fake_qemu = tmp_path / "qemu-fake.sh"
    fake_qemu.write_text("#!/bin/sh\\nif [ \\"$1\\" = \\"-L\\" ]; then echo \\"dex2oat usage: $2\\"; exit 0; fi\\nexit 2\\n", encoding="utf-8")
    fake_qemu.chmod(0o755)
    fake_dex = art_dir / "bin" / "dex2oat64"
    fake_dex.parent.mkdir(parents=True, exist_ok=True)
    fake_dex.write_bytes(arm_hdr)
    cand = Dex2OatCandidate(
        path=fake_dex,
        source="apex_archive",
        elf_arch="arm64",
        executable=True,
        needs_qemu=True,
        qemu_bin=fake_qemu,
        status="ready_qemu",
    )
    ok, msg = _probe_dex2oat_runnable(cand, sys_root, qemu_sysroot=sysroot_out, android_data_dir=data_dir)
    assert ok, f"Expected probe ok with -L sysroot, got: {msg}"

    # Vérifier que l'erreur réelle après linker: Warning est bien conservée
    warn_qemu = tmp_path / "qemu-warn.sh"
    warn_qemu.write_text(
        "#!/bin/sh\\n"
        "echo 'linker: Warning: failed to find generated linker configuration from \\"/linkerconfig/ld.config.txt\\"' >&2\\n"
        "echo 'CANNOT LINK EXECUTABLE \\"dex2oat64\\": library \\"libstatssocket.so\\" not found' >&2\\n"
        "exit 1\\n",
        encoding="utf-8",
    )
    warn_qemu.chmod(0o755)
    cand_warn = Dex2OatCandidate(
        path=fake_dex,
        source="apex_archive",
        elf_arch="arm64",
        executable=True,
        needs_qemu=True,
        qemu_bin=warn_qemu,
        status="ready_qemu",
    )
    ok_w, msg_w = _probe_dex2oat_runnable(cand_warn, sys_root, qemu_sysroot=sysroot_out, android_data_dir=data_dir)
    assert not ok_w
    assert "libstatssocket.so" in msg_w
    assert "failed to find generated linker configuration" not in msg_w

    # Vérifier que --help contenant 'not found' dans son texte d'aide réussit quand rc == 0
    help_qemu = tmp_path / "qemu-help.sh"
    help_qemu.write_text(
        "#!/bin/sh\\n"
        "echo '<jemalloc>: MADV_DONTNEED does not work' >&2\\n"
        "echo 'Usage: dex2oat --dex-file=FILE (skip if profile not found)' >&2\\n"
        "exit 0\\n",
        encoding="utf-8",
    )
    help_qemu.chmod(0o755)
    cand_help = Dex2OatCandidate(
        path=fake_dex,
        source="apex_archive",
        elf_arch="arm64",
        executable=True,
        needs_qemu=True,
        qemu_bin=help_qemu,
        status="ready_qemu",
    )
    ok_h, msg_h = _probe_dex2oat_runnable(cand_help, sys_root, qemu_sysroot=sysroot_out, android_data_dir=data_dir)
    assert ok_h, f"Expected usage help containing 'not found' to pass when rc=0, got: {msg_h}"

    # Vérifier le message réel d'Android 12-16 dex2oat64 (rc=1 + 'See log for usage error information')
    usage_err_qemu = tmp_path / "qemu-usage-err.sh"
    usage_err_qemu.write_text(
        "#!/bin/sh\\n"
        "echo 'See log for usage error information' >&2\\n"
        "exit 1\\n",
        encoding="utf-8",
    )
    usage_err_qemu.chmod(0o755)
    cand_ue = Dex2OatCandidate(
        path=fake_dex,
        source="apex_archive",
        elf_arch="arm64",
        executable=True,
        needs_qemu=True,
        qemu_bin=usage_err_qemu,
        status="ready_qemu",
    )
    ok_ue, msg_ue = _probe_dex2oat_runnable(cand_ue, sys_root, qemu_sysroot=sysroot_out, android_data_dir=data_dir)
    assert ok_ue, f"Expected Android dex2oat64 rc=1 UsageError to pass probe, got: {msg_ue}"

    # Vérifier _select_boot_image, _compute_device_oat_location et _build_android_bootclasspath
    from src.core.art_cache import (
        ArtEnvironment,
        _build_android_bootclasspath,
        _compute_device_oat_location,
        _select_boot_image,
    )

    (art_dir / "javalib").mkdir(parents=True, exist_ok=True)
    (art_dir / "javalib" / "core-oj.jar").write_bytes(b"jar")
    (sys_root / "framework").mkdir(parents=True, exist_ok=True)
    (sys_root / "framework" / "framework.jar").write_bytes(b"jar")
    bcp_val, bcp_names = _build_android_bootclasspath(sys_root, art_dir)
    assert "/apex/com.android.art/javalib/core-oj.jar" in bcp_val
    assert "/system/framework/framework.jar" in bcp_val
    assert "framework.jar" in bcp_names
    env_bcp = _build_dex2oat_env(
        fake_dex,
        sys_root,
        qemu_sysroot=sysroot_out,
        elf_arch="arm64",
        android_data_dir=data_dir,
        bootclasspath=bcp_val,
    )
    assert env_bcp["BOOTCLASSPATH"] == bcp_val
    assert env_bcp["DEX2OATBOOTCLASSPATH"] == bcp_val
    assert "PATH" not in env_bcp

    boot_arm = tmp_path / "system" / "system" / "framework" / "arm" / "boot.art"
    boot_arm64 = tmp_path / "system" / "system" / "framework" / "arm64" / "boot.art"
    boot_arm.parent.mkdir(parents=True, exist_ok=True)
    boot_arm64.parent.mkdir(parents=True, exist_ok=True)
    boot_arm.write_bytes(b"arm")
    boot_arm64.write_bytes(b"arm64")
    env_sel = ArtEnvironment(
        api_level=36,
        instruction_set="arm64",
        android_root="system/system",
        boot_images=[
            "system/system/framework/arm/boot.art",
            "system/system/framework/arm64/boot.art",
        ],
    )
    chosen, _ = _select_boot_image(tmp_path, sys_root, env_sel, ArtOptions())
    assert chosen == boot_arm64
    dev_loc = _compute_device_oat_location(tmp_path, tmp_path / "system" / "system" / "app" / "Demo" / "Demo.apk", "arm64")
    assert dev_loc == "/system/app/Demo/oat/arm64/Demo.odex"


def test_parallel_art_anti_heat_and_cancel(tmp_path: Path) -> None:
    import threading
    import zipfile

    from src.core.art_cache import process_art_for_packages, recommended_art_workers

    assert recommended_art_workers(1) == 1
    assert recommended_art_workers(2) == 1
    assert recommended_art_workers(4) == 2
    assert recommended_art_workers(6) == 3
    assert recommended_art_workers(8) == 4
    assert recommended_art_workers(16) == 4

    sys_root = tmp_path / "system" / "system"
    boot_art = sys_root / "framework" / "arm64" / "boot.art"
    boot_art.parent.mkdir(parents=True, exist_ok=True)
    boot_art.write_bytes(b"boot")

    def _make_apk(name: str, with_oat: bool) -> Path:
        apk = sys_root / "app" / name / f"{name}.apk"
        apk.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(apk, "w") as zf:
            zf.writestr("classes.dex", b"dex\\n039\\x00" + b"\\x00" * 16)
        if with_oat:
            oat = apk.parent / "oat" / "arm64"
            oat.mkdir(parents=True, exist_ok=True)
            (oat / f"{name}.odex").write_bytes(b"old-odex")
            (oat / f"{name}.vdex").write_bytes(b"old-vdex")
        return apk

    apk_a = _make_apk("AppA", with_oat=True)
    apk_b = _make_apk("AppB", with_oat=True)
    apk_c = _make_apk("AppC", with_oat=False)

    # Faux dex2oat x86_64/natif en Python qui vérifie -j1 et produit .odex/.vdex valides
    args_log = tmp_path / "args.log"
    fake_d2o = tmp_path / "dex2oat64"
    fake_d2o.write_text(
        "#!/usr/bin/env python3\\n"
        "import os, sys\\n"
        "from pathlib import Path\\n"
        f"log_p = Path({repr(str(args_log))})\\n"
        "with log_p.open('a', encoding='utf-8') as f:\\n"
        "    f.write(' '.join(sys.argv[1:]) + ' | DATA=' + os.environ.get('ANDROID_DATA', '') + '\\\\n')\\n"
        "if len(sys.argv) > 1 and sys.argv[1] == '--help':\\n"
        "    sys.stderr.write('dex2oat usage\\\\n')\\n"
        "    raise SystemExit(0)\\n"
        "oat = vdex = ''\\n"
        "for a in sys.argv[1:]:\\n"
        "    if a.startswith('--oat-file='): oat = a.split('=', 1)[1]\\n"
        "    elif a.startswith('--output-vdex='): vdex = a.split('=', 1)[1]\\n"
        "if oat: Path(oat).write_bytes(b'\\\\x7fELF' + b'0' * 128)\\n"
        "if vdex: Path(vdex).write_bytes(b'vdex' + b'0' * 128)\\n",
        encoding="utf-8",
    )
    fake_d2o.chmod(0o755)

    # Note: fake_d2o est un script (non-ELF), testons la logique d'annulation + only_existing_oat via monkeypatch
    import src.core.art_cache as ac

    orig_inspect = ac.inspect_elf_arch
    try:
        ac.inspect_elf_arch = lambda p: ac._host_arch() if p == fake_d2o else orig_inspect(p)
        res = process_art_for_packages(
            tmp_path,
            [apk_a, apk_b, apk_c],
            ArtOptions(
                mode="rebuild_dex2oat",
                host_art_dir=tmp_path,
                workers=2,
                eco_mode=True,
                only_existing_oat=True,
                cool_pause_ms=0,
            ),
        )
    finally:
        ac.inspect_elf_arch = orig_inspect

    assert res.skipped_packages == 1, f"Expected AppC skipped (no oat/), got {res.skipped_packages}"
    assert res.validated_files == 4, f"Expected 2 odex + 2 vdex rebuilt, got {res.validated_files} ({res.warnings})"
    assert res.workers_used == 2
    assert (apk_a.parent / "oat" / "arm64" / "AppA.odex").is_file()
    assert (apk_b.parent / "oat" / "arm64" / "AppB.odex").is_file()
    assert not (apk_c.parent / "oat" / "arm64" / "AppC.odex").exists()
    logged = args_log.read_text(encoding="utf-8")
    assert "-j1" in logged, f"Expected -j1 anti-heat flag in args: {logged}"

    # Vérifier l'annulation propre
    cancel = threading.Event()
    cancel.set()
    res_cancel = process_art_for_packages(
        tmp_path,
        [apk_a, apk_b],
        ArtOptions(mode="purge_safe"),
        cancel_event=cancel,
    )
    assert res_cancel.cancelled is True
    assert len(res_cancel.purged_files) == 0


def test_mac_permissions_scopes_preserved_apex_and_replaces_unused(tmp_path: Path) -> None:
    from src.core.mac_permissions import update_mac_permissions_detailed

    mac = tmp_path / "plat_mac_permissions.xml"
    mac.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\\n'
        '<policy><!-- keep header -->\\n'
        '  <signer signature="aa11"><seinfo value="platform"/></signer>\\n'
        '  <signer signature="bb22"><seinfo value="media"/></signer>\\n'
        '  <signer><cert signature="cc33"/><package name="com.demo.shared"><seinfo value="shared"/></package></signer>\\n'
        '</policy>\\n',
        encoding="utf-8",
    )

    updates, retained = update_mac_permissions_detailed(
        [mac],
        {"aa11": "1111", "bb22": "2222", "cc33": "3333"},
        preserved_by_sig={
            "bb22": [{"package": "com.android.providers.media.module", "source": "system/apex/com.android.mediaprovider.capex"}],
        },
        dry_run=False,
    )
    text = mac.read_text(encoding="utf-8")
    assert updates[str(mac)] == 3
    assert "<!-- keep header -->" in text
    # Nouvelles clés MioSign présentes en règle globale
    assert '<signer signature="1111"><seinfo value="platform"/></signer>' in text
    assert '<signer signature="2222"><seinfo value="media"/></signer>' in text
    # Ancienne clé platform (non utilisée) complètement supprimée
    assert 'signature="aa11"' not in text
    # Ancienne clé media restreinte EXCLUSIVEMENT au paquet APEX intact (pas de <seinfo> global)
    assert '<signer signature="bb22"><package name="com.android.providers.media.module"><seinfo value="media"/></package></signer>' in text
    assert '<signer signature="bb22"><seinfo value="media"/></signer>' not in text
    assert len(retained) == 1
    assert retained[0]["package"] == "com.android.providers.media.module"
    assert retained[0]["role"] == "media"

    # Idempotence : un second passage sur le même fichier ne duplique pas l'exception ciblée
    _u2, retained2 = update_mac_permissions_detailed(
        [mac],
        {"bb22": "4444"},
        preserved_by_sig={
            "bb22": [{"package": "com.android.providers.media.module", "source": "system/apex/com.android.mediaprovider.capex"}],
        },
        dry_run=False,
    )
    assert retained2 == []
    assert mac.read_text(encoding="utf-8").count('name="com.android.providers.media.module"') == 1


def test_detect_role_for_single_apk_with_bundle_and_shared_uid(tmp_path: Path) -> None:
    import zipfile
    from src.core.keystore import generate_key_bundle
    from src.core.manifest_inspector import ManifestInfo
    from src.core.pipeline import detect_role_for_single_apk
    from src.core.signer import SignConfig
    import src.core.pipeline as pl

    key_file = tmp_path / "rom.key"
    bundle = generate_key_bundle(key_file, name="rom", mode="role_set", algorithm="EC-P256", validity_days=365)

    apk = tmp_path / "UpdateApp.apk"
    with zipfile.ZipFile(apk, "w") as zf:
        zf.writestr("classes.dex", b"dex")

    cfg = SignConfig(
        java_bin=tmp_path / "java",
        apksigner_jar=tmp_path / "apksigner.jar",
        signapk_jar=tmp_path / "signapk.jar",
        zipalign_bin=tmp_path / "zipalign",
        conscrypt_lib_dir=tmp_path / "lib",
    )

    orig_has_sig = pl.has_existing_signature
    orig_extract = pl.extract_primary_cert_identity
    orig_manifest = pl.inspect_apk_manifest
    try:
        # 1) Cas mise à jour future : l'APK est déjà signé avec la clé 'media' du .key
        pl.has_existing_signature = lambda _p: True
        pl.extract_primary_cert_identity = lambda _c, _p: (bundle["keys"]["media"]["certDerHex"], [bundle["keys"]["media"]["sha256"]], ["v2", "v3"])
        pl.inspect_apk_manifest = lambda _p: ManifestInfo(package_name="com.android.mtp")
        info = detect_role_for_single_apk(apk, key_file, cfg)
        assert info["detected_role"] == "media"
        assert info["target_key_sha256"] == bundle["keys"]["media"]["sha256"]

        # 2) Cas APK système inconnu avec sharedUserId=android.uid.system
        pl.extract_primary_cert_identity = lambda _c, _p: ("deadbeef", [], ["v2"])
        pl.inspect_apk_manifest = lambda _p: ManifestInfo(package_name="com.custom.sysapp", shared_user_id="android.uid.system")
        info2 = detect_role_for_single_apk(apk, key_file, cfg)
        assert info2["detected_role"] == "platform"
    finally:
        pl.has_existing_signature = orig_has_sig
        pl.extract_primary_cert_identity = orig_extract
        pl.inspect_apk_manifest = orig_manifest
`;
}

export function buildLauncherPy(): string {
  return `"""Point d'entrée unique MioSign (réduit la taille du .deb en évitant de dupliquer Python/cryptography)."""

from __future__ import annotations

import sys


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--cli":
        sys.argv.pop(1)
        from src.cli import main as cli_main
        return cli_main()
    from src.ui.main_window import main as gui_main
    return gui_main()


if __name__ == "__main__":
    raise SystemExit(main())
`;
}
