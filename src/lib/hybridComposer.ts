import type { HybridMixConfig, PartitionName } from '../types/workspace';

export const HYBRID_PARTITIONS: Array<{
  name: PartitionName;
  flag: string;
  defaultHint: string;
}> = [
  { name: 'system', flag: '--system', defaultHint: 'Portage (ex. davinci/system)' },
  { name: 'system_ext', flag: '--system-ext', defaultHint: 'Portage (ex. davinci/system_ext)' },
  { name: 'product', flag: '--product', defaultHint: 'Portage (ex. davinci/product)' },
  { name: 'vendor', flag: '--vendor', defaultHint: 'Base hôte (ex. tucana/vendor)' },
  { name: 'odm', flag: '--odm', defaultHint: 'Base hôte (ex. tucana/odm)' },
  { name: 'system_dlkm', flag: '--system-dlkm', defaultHint: 'Optionnel (base hôte)' },
  { name: 'vendor_dlkm', flag: '--vendor-dlkm', defaultHint: 'Optionnel (base hôte)' },
];

export function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9._/:=-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildComposeCommand(config: HybridMixConfig): string {
  const parts: string[] = ['rom-resigner compose'];
  const out = config.outputProjectPath.trim();
  if (out) {
    parts.push('--out', shellQuote(out));
  }
  const base = config.baseProjectPath.trim();
  if (base) {
    parts.push('--base', shellQuote(base));
  }
  for (const item of HYBRID_PARTITIONS) {
    const val = (config.partitionSources[item.name] ?? '').trim();
    if (val) {
      parts.push(item.flag, shellQuote(val));
    }
  }
  return parts.join(' ');
}

export function summarizeHybridSources(config: HybridMixConfig): {
  configuredCount: number;
  hasSystem: boolean;
  hasVendor: boolean;
  missingRecommended: PartitionName[];
} {
  const active = HYBRID_PARTITIONS.filter((p) => (config.partitionSources[p.name] ?? '').trim().length > 0);
  const activeSet = new Set(active.map((p) => p.name));
  const recommended: PartitionName[] = ['system', 'system_ext', 'product', 'vendor'];
  return {
    configuredCount: active.length,
    hasSystem: activeSet.has('system'),
    hasVendor: activeSet.has('vendor'),
    missingRecommended: recommended.filter((r) => !activeSet.has(r)),
  };
}
