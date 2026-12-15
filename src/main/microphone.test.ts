import { describe, expect, it } from 'vitest';
import { allowsMicrophone, type PermissionQuery } from './microphone';

const isAppPage = (url: URL) => url.protocol === 'app:' && url.host === 'locret';
const ask = (over: Partial<PermissionQuery> = {}, unlocked = true) =>
  allowsMicrophone(
    { permission: 'media', mediaTypes: ['audio'], url: 'app://locret/index.html', isMainFrame: true, ...over },
    isAppPage,
    unlocked,
  );

describe('the renderer and the microphone', () => {
  it('lets the app’s own page record while the vault is unlocked', () => {
    expect(ask()).toBe(true);
  });

  it('refuses while locked, from a subframe, or from any other page', () => {
    expect(ask({}, false)).toBe(false);
    expect(ask({ isMainFrame: false })).toBe(false);
    for (const url of ['https://example.com/', 'app://elsewhere/index.html', 'file:///index.html', '', undefined]) {
      expect(ask({ url })).toBe(false);
    }
  });

  it('refuses the camera, the screen, and anything that is not media', () => {
    expect(ask({ mediaTypes: ['video'] })).toBe(false);
    expect(ask({ mediaTypes: ['audio', 'video'] })).toBe(false);
    expect(ask({ mediaTypes: [] })).toBe(false);
    expect(ask({ mediaTypes: ['unknown'] })).toBe(false);
    for (const permission of ['display-capture', 'mediaKeySystem', 'geolocation', 'notifications', 'clipboard-read']) {
      expect(ask({ permission })).toBe(false);
    }
  });
});
