export interface PavibeSettings {
  host: string;
  port: number;
  token: string;
  /**
   * When true, the extension auto-pulls the current Studio app whenever
   * the user presses Ctrl+S in the editor iframe, plus on a fallback
   * interval. Mirrors Studio → local for live VS Code editing.
   */
  watchStudio: boolean;
}

const DEFAULTS: PavibeSettings = {
  host: "127.0.0.1",
  port: 7878,
  token: "",
  watchStudio: false,
};

export async function getSettings(): Promise<PavibeSettings> {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return stored as PavibeSettings;
}

export async function setSettings(
  patch: Partial<PavibeSettings>,
): Promise<PavibeSettings> {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set(next);
  return next;
}
