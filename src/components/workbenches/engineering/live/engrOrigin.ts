// ENGR 工程台本地网关地址与「1 份 ReinLab 档案 ↔ 1 个 ENGR 工程」绑定映射。
export const ENGR_ORIGIN_KEY = 'reinlab-engr-origin-v1';
export const ENGR_DOSSIER_MAP_KEY = 'reinlab-engr-dossier-project-v1';
export const ENGR_SEEDED_KEY = 'reinlab-engr-dossiers-seeded-v1';

const readKey = (k: string): string => {
  try { return (localStorage.getItem(k) ?? '').trim(); } catch { return ''; }
};

export function engrOrigin(): string {
  const saved = readKey(ENGR_ORIGIN_KEY);
  const envUrl = (import.meta.env.VITE_ENGR_ORIGIN as string | undefined) ?? '';
  return (saved || envUrl || 'http://127.0.0.1:4230').replace(/\/+$/, '');
}

export function readDossierProjectMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(ENGR_DOSSIER_MAP_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function getDossierProjectId(dossierId?: string | null): string {
  if (!dossierId) return '';
  return readDossierProjectMap()[dossierId] || '';
}

export function saveDossierProjectId(dossierId: string | undefined | null, projectId: string): void {
  if (!dossierId || !projectId) return;
  try {
    const map = readDossierProjectMap();
    map[dossierId] = projectId;
    localStorage.setItem(ENGR_DOSSIER_MAP_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage errors */
  }
}

export function clearDossierProjectId(dossierId: string | undefined | null): void {
  if (!dossierId) return;
  try {
    const map = readDossierProjectMap();
    delete map[dossierId];
    localStorage.setItem(ENGR_DOSSIER_MAP_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

export function hasSeededEngineeringDossiers(): boolean {
  return readKey(ENGR_SEEDED_KEY) === '1';
}

export function markSeededEngineeringDossiers(): void {
  try {
    localStorage.setItem(ENGR_SEEDED_KEY, '1');
  } catch {
    /* ignore */
  }
}
