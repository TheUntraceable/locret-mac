/** What Electron tells a session's permission handlers about a request, reduced to what the decision needs. */
export interface PermissionQuery {
  permission: string;
  /** Every kind of media a request asks for (a check asks about one kind at a time). */
  mediaTypes: readonly string[];
  /** The page asking. */
  url: string | undefined;
  isMainFrame: boolean;
}

/**
 * The renderer is refused every permission but one: the microphone, alone, for the app's own page in the main
 * frame while the vault is unlocked. That is what recording a message for a model that takes audio needs;
 * the camera, the screen, and a microphone request that also asks for either, stay refused. macOS asks the
 * owner separately the first time, and a lock discards the page and with it any stream.
 */
export function allowsMicrophone(query: PermissionQuery, isAppPage: (url: URL) => boolean, unlocked: boolean): boolean {
  if (!unlocked || query.permission !== 'media' || !query.isMainFrame) return false;
  if (query.mediaTypes.length !== 1 || query.mediaTypes[0] !== 'audio') return false;
  let url: URL;
  try {
    url = new URL(query.url ?? '');
  } catch {
    return false;
  }
  return isAppPage(url);
}
