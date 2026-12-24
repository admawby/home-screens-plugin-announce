/**
 * Builds and sends the Home Assistant service call for one announcement.
 * Kept free of React so it can be unit-tested.
 */

export const PLUGIN_ID = 'ha-announce';

const AUTH_HEADER = { Authorization: 'Bearer {{ha_token}}' };
const TIMEOUT_MS = 15000;

export interface AnnounceConfig {
  mode: 'script' | 'tts';
  scriptEntity: string;
  messageField: string;
  ttsEntity: string;
  mediaPlayers: string[];
}

export interface ServiceCall {
  path: string;
  body: Record<string, unknown>;
}

export function readConfig(config: Record<string, unknown>): AnnounceConfig {
  const str = (v: unknown, fallback: string) =>
    typeof v === 'string' && v.trim() ? v.trim() : fallback;
  return {
    mode: config.mode === 'tts' ? 'tts' : 'script',
    scriptEntity: str(config.scriptEntity, 'script.announcement'),
    messageField: str(config.messageField, 'message'),
    ttsEntity: str(config.ttsEntity, ''),
    mediaPlayers: splitList(config.mediaPlayers),
  };
}

export function splitList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof v !== 'string') return [];
  return v.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}

export function parsePresets(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  return v.split('\n').map((s) => s.trim()).filter(Boolean);
}

/** "Johnny, please come downstairs" / "Johnny and Sarah, ..." / "A, B and C, ...".
 *  With no names the message goes out unchanged, to whoever can hear it. */
export function addressMessage(names: string[], message: string): string {
  const text = message.trim();
  if (names.length === 0 || !text) return text;
  const who = names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${who}, ${lowerFirst(text)}`;
}

/** "Dinner is ready" -> "dinner is ready", but leaves "I'm", "TV", "OK" alone. */
function lowerFirst(text: string): string {
  const word = text.split(/\s/, 1)[0];
  if (word.length < 2 || word.slice(1) !== word.slice(1).toLowerCase() || !/[a-z]/.test(word[1])) return text;
  return text[0].toLowerCase() + text.slice(1);
}

/** Returns the call to make, or an error string describing what's missing. */
export function buildServiceCall(cfg: AnnounceConfig, message: string): ServiceCall | string {
  const text = message.trim();
  if (!text) return 'Type a message first';
  if (cfg.mode === 'tts') {
    if (!cfg.ttsEntity.startsWith('tts.')) return 'Set a TTS entity (tts.…) in the module settings';
    if (cfg.mediaPlayers.length === 0) return 'Pick at least one speaker in the module settings';
    return {
      path: '/api/services/tts/speak',
      body: {
        entity_id: cfg.ttsEntity,
        media_player_entity_id: cfg.mediaPlayers,
        message: text,
        cache: false,
      },
    };
  }
  if (!cfg.scriptEntity.startsWith('script.')) return 'Set a script entity (script.…) in the module settings';
  // script.turn_on returns immediately instead of waiting for the speech to finish.
  return {
    path: '/api/services/script/turn_on',
    body: { entity_id: cfg.scriptEntity, variables: { [cfg.messageField]: text } },
  };
}

export function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** Own setting first, then the official Home Assistant plugin's. */
export function resolveHaUrl(): string {
  const sdk = window.__HS_SDK__;
  const own = sdk?.getPluginSettings?.(PLUGIN_ID)?.haUrl;
  if (typeof own === 'string' && own.trim()) return normalizeUrl(own);
  const shared = sdk?.getPluginSettings?.('home-assistant')?.haUrl;
  if (typeof shared === 'string' && shared.trim()) return normalizeUrl(shared);
  return '';
}

export async function sendAnnouncement(haUrl: string, call: ServiceCall): Promise<void> {
  const sdk = window.__HS_SDK__;
  if (!sdk?.pluginFetch) throw new Error('Home Screens SDK unavailable');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Home Assistant did not answer')), TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([
      sdk.pluginFetch(PLUGIN_ID, {
        url: `${haUrl}${call.path}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        payload: JSON.stringify(call.body),
        secretInjections: { header: AUTH_HEADER },
        cacheTtlMs: 0,
      }),
      timeout,
    ]);
    if (!res.ok) throw new Error(await errorMessage(res));
  } finally {
    clearTimeout(timer);
  }
}

/** The proxy answers a missing secret with a bare 500, so ask the host directly.
 *  The endpoint reports which keys are set, never their values. */
async function tokenMissing(): Promise<boolean> {
  try {
    const res = await fetch(`/api/plugins/secrets/${encodeURIComponent(PLUGIN_ID)}`);
    if (!res.ok) return false;
    const { keys } = (await res.json()) as { keys?: Record<string, boolean> };
    return keys?.ha_token !== true;
  } catch {
    return false;
  }
}

async function errorMessage(res: Response): Promise<string> {
  if (res.status === 401) return 'Home Assistant rejected the token';
  if (res.status === 500 && await tokenMissing()) {
    return 'Add a Home Assistant token in this module\'s settings (Secrets)';
  }
  if (res.status === 404) return 'Home Assistant has no such script or service';
  let detail = '';
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text) as { message?: string; error?: string };
      detail = json.message || json.error || text;
    } catch {
      detail = text;
    }
  } catch { /* body unreadable */ }
  detail = detail.trim().slice(0, 120);
  return detail ? `Failed (${res.status}): ${detail}` : `Failed (${res.status})`;
}
