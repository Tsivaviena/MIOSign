export type PartitionName =
  | 'system'
  | 'system_ext'
  | 'product'
  | 'vendor'
  | 'odm'
  | 'system_dlkm'
  | 'vendor_dlkm';

export type FilesystemFormat = 'erofs' | 'ext4' | 'f2fs';

export type ArtMode = 'purge_safe' | 'rebuild_dex2oat' | 'keep_unchanged';

export type CompilerFilter = 'verify' | 'speed-profile' | 'speed' | 'quicken';

export type KeySourceMode = 'custom_generated' | 'user_imported' | 'aosp_public_warning';

export type OutputProjectMode = 'mirror' | 'in_place';

export type SignatureScheme = 'v1' | 'v2' | 'v3' | 'v3.1' | 'v4';

export type PackageKind = 'apk' | 'jar' | 'apex' | 'capex';

export type AndroidApiLevel = 31 | 32 | 33 | 34 | 35 | 36 | 37;

export type TrustRole =
  | 'platform'
  | 'shared'
  | 'media'
  | 'networkstack'
  | 'bluetooth'
  | 'nfc'
  | 'sdk_sandbox'
  | 'releasekey';

export interface RomPackage {
  id: string;
  partition: PartitionName;
  relativePath: string;
  packageName: string;
  kind: PackageKind;
  originalCertTag: TrustRole | 'oem_custom';
  originalCertHexPrefix: string;
  schemes: SignatureScheme[];
  hasSharedUserId: boolean;
  sharedUserId?: string;
  oatFiles: string[];
  sizeBytes: number;
  selected: boolean;
  isSystemCritical: boolean;
}

export interface FsConfigEntry {
  path: string;
  uid: string;
  gid: string;
  mode: string;
  extra: string;
}

export interface FileContextEntry {
  pattern: string;
  context: string;
}

export interface MacSignerEntry {
  partition: PartitionName;
  filePath: string;
  certHex: string;
  seinfo: string;
  packageName?: string;
}

export interface PartitionMeta {
  name: PartitionName;
  fsType: FilesystemFormat;
  originalSizeBytes: number;
  estimatedSizeBytes: number;
  fsConfigRaw: string;
  fileContextsRaw: string;
}

export interface SyncIssue {
  id: string;
  severity: 'error' | 'warning' | 'info';
  partition: PartitionName;
  category: 'fs_config' | 'file_contexts' | 'mac_permissions' | 'oat' | 'size' | 'symlink';
  path: string;
  message: string;
}

export interface SyncResult {
  partition: PartitionName;
  syncedFsConfig: string;
  syncedFileContexts: string;
  newSizeBytes: number;
  addedFsEntries: string[];
  removedFsEntries: string[];
  addedContextEntries: string[];
  removedContextEntries: string[];
  issues: SyncIssue[];
}

export interface ArtDiscoveryItem {
  id: string;
  kind: 'boot_image' | 'classpath' | 'apex_art' | 'build_prop' | 'profile' | 'oat' | 'host_binary';
  path: string;
  status: 'found' | 'missing' | 'optional';
  detail: string;
}

export interface ArtConfig {
  mode: ArtMode;
  apiLevel: AndroidApiLevel;
  instructionSet: 'arm64' | 'arm';
  compilerFilter: CompilerFilter;
  bootImageName: string;
  includeFrameworkJars: boolean;
  includeSystemApps: boolean;
  includePrivApps: boolean;
  generateArtProfile: boolean;
  avoidStoringInvocation: boolean;
  hostArtDir: string;
  useProjectProfiles: boolean;
  discoveredItems: ArtDiscoveryItem[];
}

export interface KeystoreConfig {
  mode: KeySourceMode;
  outputMode: OutputProjectMode;
  mirrorOutputPath: string;
  profileName: string;
  keyAlgorithm: 'RSA-2048' | 'RSA-4096' | 'EC-P256';
  subjectCn: string;
  validityDays: number;
  schemes: SignatureScheme[];
  pageAlign4k: boolean;
  pageAlign16k: boolean;
  preservePerRoleKeys: boolean;
  keepOemUntouched: boolean;
  jvmHeapMb: number;
  workers: number;
  workOnCopy: boolean;
  backupConfigBeforeSync: boolean;
  allowApexResign: boolean;
}

export interface RepoFile {
  path: string;
  language: string;
  category: 'core' | 'ui' | 'packaging' | 'ci' | 'tests' | 'docs';
  description: string;
  content: string;
}

export interface HybridMixConfig {
  enabled: boolean;
  outputProjectPath: string;
  baseProjectPath: string;
  partitionSources: Partial<Record<PartitionName, string>>;
}

export interface WorkspaceState {
  projectName: string;
  mioProjectPath: string;
  androidVersion: string;
  apiLevel: AndroidApiLevel;
  deviceArch: 'arm64' | 'arm';
  partitions: PartitionMeta[];
  packages: RomPackage[];
  macSigners: MacSignerEntry[];
  art: ArtConfig;
  keystore: KeystoreConfig;
  hybridMix: HybridMixConfig;
}
