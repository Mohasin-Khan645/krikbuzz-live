const envApi = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || '';
const envWs = (import.meta.env.VITE_WS_BASE_URL as string | undefined)?.trim() || '';

export const API_BASE_URL = envApi.replace(/\/+$/, '');

export function buildWsUrl(matchId: string, since: number): string {
  const query = `matchId=${encodeURIComponent(matchId)}&since=${encodeURIComponent(String(Math.max(0, since)))}`;
  if (envWs) {
    return `${envWs.replace(/\/+$/, '')}/ws?${query}`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?${query}`;
}
