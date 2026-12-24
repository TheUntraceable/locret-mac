// Each scenario: a name, mock URL parameters (see src/renderer/src/dev/mock.ts) and steps that drive
// the UI with real input. Sizes default to the run's --sizes.
const row = (title) => ({ text: title, selector: 'aside button' });
const scroller = 'main .overflow-y-auto';
const sealedRow = { text: 'Sealed chat', selector: 'aside button', prefix: true };
const openChat = (title) => async (page) => {
  await page.click(row(title));
  await page.wait(500);
};

const unlockButton = { text: 'Unlock with Touch ID', selector: 'button' };
// The lock screen goes inert the moment the vault opens: time zero of the opening. Under reduced
// motion it is gone in that same moment instead.
const opening = `document.querySelector('[inert]') || !document.querySelector('footer')`;
const OPENING_FRAMES = [0, 80, 160, 240, 320, 400, 500, 650];
const failNext = (code) => (page) =>
  page.js(`window.__locretMock.failNext('vault:unlock', ${JSON.stringify(code)}, 'Touch ID: ${code}')`);
// The dev server serves the shell as hundreds of modules, where the app loads one local chunk; fetch
// them first so the opening is filmed at production speed. lock-unlock-cold films it without.
const warmShell = (page) => page.js(`import('/src/shell/Shell.tsx').then(() => true)`);
const toRecovery = async (page) => {
  await page.key(',', ['meta']);
  await page.click({ text: 'Security', selector: '[role=tab]' });
  await page.wait(300);
  await page.js(`document.querySelector('[aria-label="Recovery shares"]').scrollIntoView({ block: 'start' })`);
};
// A whole share's worth of words, and one cut short.
const SHARE = `bamboo ${'orbit sand sure insect broccoli certain this obvious '.repeat(4).trim()}`;
const focusField = (index) => (page) => page.js(`document.querySelectorAll('textarea')[${index}].focus()`);
const makeShares = async (page) => {
  await toRecovery(page);
  await page.click({ text: 'Create…', selector: 'button' });
  await page.click({ text: 'Make shares', selector: '[role=dialog] button' });
  await page.wait(700);
};

// Offscreen windows have no vibrancy, so the macOS appearance's transparent sidebar would capture as
// nothing; capture.mjs lays it over this instead. It stands in for the dark sidebar material: its colour
// in a capture of a real window on this Mac, inactive (active, it blurs whatever is behind the window).
const SIDEBAR_MATERIAL = '#454546';

// Scenes taken in the macOS appearance and, for comparison, the same scenes in the Locret one.
const APPEARANCE_SCENES = [
  { name: 'home', query: 'projects=some&expanded=proj-garden&sealed=some', settle: 1200 },
  {
    name: 'long-reply',
    steps: async (page) => {
      await openChat('Explain the Fourier transform properly')(page);
      await page.js(
        `document.querySelector('[data-message-id="chat-markdown-a1"]').scrollIntoView({ block: 'start' })`,
      );
    },
  },
  { name: 'settings-general', steps: (page) => page.key(',', ['meta']) },
  {
    name: 'switch',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Search and recall', selector: '[role=tab]' });
    },
  },
  {
    name: 'primary-and-radios',
    query: 'sealed=some',
    steps: async (page) => {
      await toRecovery(page);
      await page.click({ text: 'Create…', selector: 'button' });
    },
  },
  {
    name: 'send-and-focus',
    steps: async (page) => {
      await openChat('Weeknight pasta for two')(page);
      await page.type('Could I make it the night before?');
      await page.js(`document.querySelector('[aria-label="Attach files"]').focus({ focusVisible: true })`);
    },
  },
];

export const scenarios = [
  {
    // The key turning while idle, a few seconds apart; the last is the scenario's own capture.
    name: 'lock-screen',
    query: 'vault=locked',
    steps: async (page) => {
      await page.shot('turn-a');
      await page.wait(2200);
      await page.shot('turn-b');
      await page.wait(2200);
      await page.shot('turn-c');
      await page.wait(2200);
    },
  },
  {
    // After a lock the page reloads into the lock screen, and the key assembles out of static.
    name: 'lock-arrive',
    query: 'vault=locked',
    steps: (page) =>
      page.filmstrip('arrive', {
        when: `document.querySelector('canvas')`,
        times: [0, 100, 200, 300, 450, 650],
        reload: true,
        trigger: () => page.js('setTimeout(() => location.reload(), 0)'),
      }),
  },
  // On launch the vault asks for Touch ID by itself and the screen simply fades in.
  { name: 'lock-launch', query: 'vault=locked&autoprompt&unlock=hold', settle: 1800 },
  {
    name: 'lock-waiting',
    query: 'vault=locked&unlock=hold',
    steps: async (page) => {
      await page.click(unlockButton);
      await page.wait(900);
      await page.shot('ring-a');
      await page.wait(700);
    },
  },
  {
    name: 'lock-cancelled',
    query: 'vault=locked',
    steps: async (page) => {
      await failNext('cancelled')(page);
      await page.click(unlockButton);
      await page.wait(400);
    },
  },
  {
    name: 'lock-failed',
    query: 'vault=locked',
    steps: async (page) => {
      await failNext('auth-failed')(page);
      await page.filmstrip('shake', {
        when: `document.body.textContent.includes('That didn’t work')`,
        times: [0, 60, 120, 180, 240, 420],
        trigger: () => page.click(unlockButton),
      });
    },
  },
  {
    name: 'lock-blocked',
    query: 'vault=locked',
    steps: async (page) => {
      await failNext('corrupt')(page);
      await page.click(unlockButton);
      await page.wait(400);
    },
  },
  {
    // Return on the focused button; the scenario's own capture is the settled shell.
    name: 'lock-unlock',
    query: 'vault=locked',
    settle: 1200,
    steps: async (page) => {
      await warmShell(page);
      await page.filmstrip('open', { when: opening, times: OPENING_FRAMES, trigger: () => page.key('Enter') });
    },
  },
  {
    name: 'lock-unlock-cold',
    query: 'vault=locked',
    settle: 1200,
    steps: (page) =>
      page.filmstrip('open', { when: opening, times: [0, 240, 500, 650, 900, 1200], trigger: () => page.key('Enter') }),
  },
  {
    name: 'lock-unlock-reduced',
    query: 'vault=locked',
    reducedMotion: true,
    steps: async (page) => {
      await page.shot('idle');
      await warmShell(page);
      await page.filmstrip('open', { when: opening, times: [0, 80, 160, 240], trigger: () => page.key('Enter') });
    },
  },
  {
    // Without WebGL the key is drawn, and turns and fades with CSS.
    name: 'lock-nogl',
    query: 'vault=locked',
    webgl: false,
    steps: async (page) => {
      await page.shot('idle');
      await warmShell(page);
      await page.filmstrip('open', {
        when: opening,
        times: [0, 80, 160, 240, 320, 440],
        trigger: () => page.key('Enter'),
      });
    },
  },
  { name: 'create-vault', query: 'vault=no-vault' },
  { name: 'create-vault-key-missing', query: 'vault=no-vault&keyless&recovery=ready' },
  {
    name: 'create-vault-open',
    query: 'vault=no-vault',
    settle: 1200,
    steps: async (page) => {
      await warmShell(page);
      await page.filmstrip('open', {
        when: opening,
        times: OPENING_FRAMES,
        trigger: () => page.click({ text: 'Create vault with Touch ID', selector: 'button' }),
      });
    },
  },
  {
    name: 'create-vault-import',
    query: 'vault=no-vault',
    steps: async (page) => {
      await page.click({ text: 'Import a vault', selector: 'button' });
      await page.type('wrong');
      await page.click({ text: 'Choose the export file…', selector: 'button' });
      await page.wait(1200);
    },
  },
  {
    name: 'create-vault-import-open',
    query: 'vault=no-vault',
    steps: async (page) => {
      await warmShell(page);
      await page.click({ text: 'Import a vault', selector: 'button' });
      await page.type('correct horse');
      await page.filmstrip('open', {
        when: opening,
        times: [0, 160, 320, 500],
        trigger: () => page.click({ text: 'Choose the export file…', selector: 'button' }),
      });
    },
  },
  { name: 'home-many-chats', settle: 1200 },
  { name: 'sidebar-empty', query: 'chats=none' },
  {
    name: 'sidebar-collapsed',
    steps: async (page) => {
      await page.key('b', ['meta']);
    },
  },
  {
    name: 'sidebar-row-menu',
    steps: async (page) => {
      await page.rightClick(row('Cover letter for the library job'));
    },
  },
  {
    name: 'sidebar-rename',
    steps: async (page) => {
      await page.rightClick(row('Cover letter for the library job'));
      await page.click({ text: 'Rename', selector: '[role=menuitem]' });
      await page.wait(300);
    },
  },
  {
    name: 'sidebar-archived',
    steps: async (page) => {
      await page.click({ text: 'Archived chats', selector: 'button' });
      await page.wait(400);
    },
  },
  // Projects: none yet (only the way to add one), collapsed, open, and many.
  { name: 'projects-none' },
  { name: 'projects-collapsed', query: 'projects=some' },
  { name: 'projects-expanded', query: 'projects=some&expanded=proj-garden' },
  { name: 'projects-many', query: 'projects=many&expanded=proj-work,proj-money' },
  {
    name: 'project-new',
    steps: async (page) => {
      await page.click('[aria-label="New project"]');
      await page.type('Japan in April');
    },
  },
  {
    name: 'project-page',
    query: 'projects=some',
    steps: async (page) => {
      await page.click(row('Garden rebuild'));
      await page.wait(400);
    },
  },
  {
    name: 'project-page-empty',
    query: 'projects=many',
    steps: async (page) => {
      await page.click(row('House move in January'));
      await page.wait(400);
    },
  },
  {
    name: 'project-move-menu',
    query: 'projects=some',
    steps: async (page) => {
      await page.rightClick(row('Cover letter for the library job'));
      await page.click({ text: 'Move to project', selector: '[role=menuitem]' });
      await page.wait(300);
    },
  },
  {
    name: 'project-header-move-menu',
    query: 'projects=some&expanded=proj-garden',
    steps: async (page) => {
      await openChat('Tomato seedlings getting leggy')(page);
      await page.click('main header [aria-label="More"]');
      await page.hover({ text: 'Move to project', selector: '[role=menuitem]' });
      await page.wait(400);
    },
  },
  {
    name: 'project-moved',
    query: 'projects=some&expanded=proj-lisbon',
    steps: async (page) => {
      await page.rightClick(row('Cover letter for the library job'));
      await page.click({ text: 'Move to project', selector: '[role=menuitem]' });
      await page.click({ text: 'Lisbon trip', selector: '[role=menuitem]' });
      await page.wait(500);
    },
  },
  {
    name: 'project-delete',
    query: 'projects=some',
    steps: async (page) => {
      await page.click(row('Garden rebuild'));
      await page.click('main [aria-label="More"]');
      await page.click({ text: 'Delete project…', selector: '[role=menuitem]' });
      await page.wait(400);
    },
  },
  {
    name: 'project-delete-with-chats',
    query: 'projects=some',
    steps: async (page) => {
      await page.click(row('Garden rebuild'));
      await page.click('main [aria-label="More"]');
      await page.click({ text: 'Delete project…', selector: '[role=menuitem]' });
      await page.click({ text: 'Delete all 3 chats too', selector: 'label span' });
      await page.wait(300);
    },
  },
  {
    name: 'project-chat',
    query: 'projects=some&expanded=proj-garden',
    steps: openChat('Tomato seedlings getting leggy'),
  },
  {
    name: 'project-new-chat',
    query: 'projects=some&expanded=proj-garden',
    steps: async (page) => {
      await page.hover(row('Garden rebuild'));
      await page.click('[aria-label="New chat in Garden rebuild"]');
    },
  },
  {
    name: 'palette-project',
    query: 'projects=some',
    steps: async (page) => {
      await page.key('k', ['meta']);
      await page.type('garden');
      await page.wait(900);
    },
  },
  {
    name: 'new-chat',
    steps: async (page) => {
      await page.key('n', ['meta']);
    },
  },
  {
    name: 'markdown-top',
    steps: async (page) => {
      await openChat('Explain the Fourier transform properly')(page);
      await page.js(
        `document.querySelector('[data-message-id="chat-markdown-a1"]').scrollIntoView({ block: 'start' })`,
      );
    },
  },
  {
    name: 'markdown-middle',
    steps: async (page) => {
      await openChat('Explain the Fourier transform properly')(page);
      await page.js(
        `(() => { const e = [...document.querySelectorAll('.typeset h3')].find((h) => h.textContent === 'What to remember'); e.scrollIntoView({ block: 'start' }); })()`,
      );
    },
  },
  {
    name: 'markdown-code',
    steps: async (page) => {
      await openChat('Explain the Fourier transform properly')(page);
      await page.js(`document.querySelector('.typeset-code').scrollIntoView({ block: 'start' })`);
    },
  },
  {
    name: 'markdown-bottom',
    steps: openChat('Explain the Fourier transform properly'),
  },
  {
    name: 'link-popover',
    steps: async (page) => {
      await openChat('Explain the Fourier transform properly')(page);
      await page.click({ text: '3Blue1Brown video', selector: 'a' });
    },
  },
  {
    name: 'streaming-reasoning',
    query: 'stream=hold-reasoning',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.type('What should we cook tonight? Something quick for two.');
      await page.key('Enter');
      await page.wait(2500);
    },
  },
  {
    name: 'streaming-answer',
    query: 'stream=hold',
    steps: async (page) => {
      await openChat('Weeknight pasta for two')(page);
      await page.type('Could I make it the night before? Give me a long answer.');
      await page.key('Enter');
      await page.wait(9000);
    },
  },
  {
    name: 'reasoning-collapsed',
    steps: openChat('Weeknight pasta for two'),
  },
  {
    name: 'reasoning-open',
    steps: async (page) => {
      await openChat('Weeknight pasta for two')(page);
      await page.click({ text: 'Thought for', prefix: true, selector: 'button' });
    },
  },
  {
    name: 'loading-model',
    query: 'load=8000',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('main [aria-label="Chat settings"]');
      await page.click({ text: 'Context length', selector: '[role=dialog] label' });
      await page.type('32768');
      await page.key('Enter');
      await page.key('Escape');
      await page.click('textarea[aria-label="Message"]');
      await page.type('What should we cook tonight?');
      await page.key('Enter');
      await page.wait(1500);
    },
  },
  { name: 'token-limit', steps: openChat('Prove there are infinitely many primes') },
  { name: 'omitted-note', steps: openChat('Planning the garden rebuild') },
  {
    name: 'thinking-off',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Thinking is on"]');
      await page.hover('[aria-label="Thinking is off"]');
      await page.wait(700);
    },
  },
  {
    name: 'attach-refused',
    query: 'pick=refused',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Attach files"]');
      await page.wait(800);
    },
  },
  { name: 'stopped', steps: openChat('Summarise the bread-baking article') },
  { name: 'errored', steps: openChat('Translate the lease into plain English') },
  {
    name: 'branches',
    steps: async (page) => {
      await openChat('Cover letter for the library job')(page);
      await page.hover('[data-message-id="chat-branches-edit2"]');
    },
  },
  {
    name: 'stats-line',
    steps: async (page) => {
      await openChat('Cover letter for the library job')(page);
      await page.click('[aria-label="Show details"]');
    },
  },
  {
    name: 'retry-menu',
    steps: async (page) => {
      await openChat('Cover letter for the library job')(page);
      await page.click('[aria-label="Retry with another model"]');
    },
  },
  {
    name: 'editing',
    steps: async (page) => {
      await openChat('Cover letter for the library job')(page);
      await page.hover('[data-message-id="chat-branches-edit2"]');
      await page.click('[data-message-id="chat-branches-edit2"] [aria-label="Edit"]');
    },
  },
  { name: 'attachments-in-messages', steps: openChat('What’s wrong with this chart?') },
  {
    name: 'image-lightbox',
    steps: async (page) => {
      await openChat('What’s wrong with this chart?')(page);
      await page.click('[aria-label="Open energy-use.png"]');
      await page.wait(500);
    },
  },
  {
    name: 'attachments-in-composer',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.type('What do these say?');
      await page.click('[aria-label="Attach files"]');
      await page.wait(1200);
    },
  },
  { name: 'recall-and-memory', steps: openChat('Training plan for a 10K') },
  {
    name: 'recall-popover',
    steps: async (page) => {
      await openChat('Training plan for a 10K')(page);
      await page.click({ text: 'Recalled from 3 chats', prefix: true, selector: 'button' });
    },
  },
  {
    name: 'model-picker',
    steps: async (page) => {
      await page.click('[aria-label^="Model:"]');
    },
  },
  {
    name: 'chat-settings',
    steps: async (page) => {
      await page.click('main [aria-label="Chat settings"]');
    },
  },
  {
    name: 'web-search',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('main [aria-label="Chat settings"]');
      await page.click('[aria-label="Web search"]');
      await page.shot('setting');
      await page.key('Escape');
      await page.shot('on');
      await page.click('main textarea');
      // As long as a query may be, with a word too long for a line.
      await page.type(`${'which trains still run through the tunnel in the evening '.repeat(6)}${'x'.repeat(64)}`);
      await page.key('Enter');
      await page.waitFor(`document.body.innerText.includes('Searched the web for')`);
      await page.wait(1200);
      await page.shot('query');
      await page.click({ text: 'Searched the web for', selector: 'main button', prefix: true });
      await page.wait(300);
      await page.shot('pages');
      await page.click({ text: 'example.net', selector: 'a', prefix: true });
      await page.wait(300);
    },
  },
  {
    name: 'long-chat-older',
    steps: async (page) => {
      await openChat('Planning the garden rebuild')(page);
      await page.scrollTo(scroller, 0);
      await page.wait(900);
      await page.scrollTo(scroller, 0);
      await page.wait(900);
    },
  },
  {
    name: 'jump-to-latest',
    steps: async (page) => {
      await openChat('Planning the garden rebuild')(page);
      await page.scrollTo(scroller, 1800);
      await page.wait(300);
    },
  },
  {
    name: 'toast-archived',
    steps: async (page) => {
      await page.rightClick(row('Self assessment deadline'));
      await page.click({ text: 'Archive', selector: '[role=menuitem]' });
      await page.wait(400);
    },
  },
  {
    name: 'delete-confirm',
    steps: async (page) => {
      await page.rightClick(row('Self assessment deadline'));
      await page.click({ text: 'Delete…', selector: '[role=menuitem]' });
      await page.wait(400);
    },
  },
  { name: 'no-models', query: 'models=none', steps: async (page) => page.key('n', ['meta']) },
  {
    // A model that hears audio: Record in the composer, the recording as a chip that plays, and the
    // warning when the chat's model is then changed to one that cannot hear.
    name: 'record-audio',
    query: 'models=audio',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Record audio"]');
      await page.waitFor(`document.querySelector('[aria-label="Finish recording"]')`);
      await page.wait(2300);
      await page.shot('recording');
      await page.click('[aria-label="Finish recording"]');
      await page.waitFor(`document.querySelector('[aria-label^="Play Recording"]')`);
      await page.shot('recorded');
      await page.click('[aria-label^="Play Recording"]');
      await page.waitFor(`document.querySelector('[aria-label^="Stop Recording"]')`);
      await page.shot('playing');
      await page.click('[aria-label^="Stop Recording"]');
      await page.click('[aria-label^="Model:"]');
      await page.shot('picker');
      await page.click({ text: 'Qwen3 8B', selector: '[role=menuitem] span' });
    },
  },
  {
    // Recordings listed, one recorded from the passage shown (the fake microphone hums), and a line tried.
    name: 'voice',
    query: 'voice=ready',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Voice', selector: '[role=tab]' });
      await page.shot('ready');
      await page.click({ text: 'Play', selector: 'main button' });
      await page.waitFor(`[...document.querySelectorAll('main button')].some((b) => b.textContent === 'Stop')`);
      await page.shot('speaking');
      await page.click({ text: 'Add recording', selector: 'main button' });
      await page.wait(400);
      await page.shot('passage');
      await page.click({ text: 'Record', selector: '[role=dialog] button' });
      await page.waitFor(`document.querySelector('[role=dialog] [role=status]')`);
      await page.wait(1500);
      await page.shot('recording');
      await page.click({ text: 'Done', selector: '[role=dialog] button' });
      await page.waitFor(`document.querySelectorAll('main section li').length === 3`);
    },
  },
  {
    name: 'read-aloud',
    query: 'voice=ready',
    steps: async (page) => {
      await page.click('[aria-label="Read aloud"]');
      await page.waitFor(`document.querySelector('[aria-label="Stop reading"]')`);
      await page.wait(700);
    },
  },
  {
    name: 'vision-warning',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Attach files"]');
      await page.wait(1200);
    },
  },
  {
    name: 'models',
    steps: async (page) => {
      await page.click({ text: 'Models', prefix: true, selector: 'aside button' });
    },
  },
  {
    name: 'models-installed',
    steps: async (page) => {
      await page.click({ text: 'Models', prefix: true, selector: 'aside button' });
      await page.scrollTo(scroller, 'bottom');
    },
  },
  {
    name: 'models-empty',
    query: 'models=none&embedding=missing&downloads=none',
    steps: async (page) => {
      await page.click({ text: 'Models', prefix: true, selector: 'aside button' });
    },
  },
  ...[
    ['models-listing', 'unsloth/gemma-3-12b-it-GGUF'],
    ['models-error-link', 'not a link at all'],
    ['models-error-missing', 'someone/missing-model'],
    ['models-error-gated', 'meta-llama/gated-llama-3'],
    ['models-error-offline', 'someone/offline-test'],
    ['models-error-nogguf', 'someone/nogguf-model'],
  ].map(([name, input]) => ({
    name,
    steps: async (page) => {
      await page.click({ text: 'Models', prefix: true, selector: 'aside button' });
      await page.click('input[aria-label="Hugging Face link"]');
      await page.type(input);
      await page.click({ text: 'Find', selector: 'button' });
      await page.wait(1000);
    },
  })),
  {
    name: 'palette',
    steps: async (page) => {
      await page.key('k', ['meta']);
    },
  },
  {
    name: 'palette-results',
    steps: async (page) => {
      await page.key('k', ['meta']);
      await page.type('pasta');
      await page.wait(900);
    },
  },
  {
    name: 'palette-no-results',
    steps: async (page) => {
      await page.key('k', ['meta']);
      await page.type('zebra crossing');
      await page.wait(900);
    },
  },
  {
    name: 'palette-no-embedding',
    query: 'embedding=missing',
    steps: async (page) => {
      await page.key('k', ['meta']);
      await page.type('run');
      await page.wait(900);
    },
  },
  ...['General', 'Instructions', 'Memory', 'Voice', 'Search and recall', 'Vault', 'Security', 'About'].map(
    (section) => ({
      name: `settings-${section.toLowerCase().replaceAll(' ', '-')}`,
      steps: async (page) => {
        await page.key(',', ['meta']);
        await page.click({ text: section, selector: '[role=tab]' });
      },
    }),
  ),
  ...[
    ['settings-security-v1', 'key=v1'],
    ['settings-security-dev-key', 'key=software'],
  ].map(([name, query]) => ({
    name,
    query,
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Security', selector: '[role=tab]' });
    },
  })),
  ...[
    ['security-verified', ''],
    ['security-verify-failed', 'verify=fail'],
  ].map(([name, query]) => ({
    name,
    query,
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Security', selector: '[role=tab]' });
      await page.click({ text: 'Verify', selector: 'button' });
      await page.wait(1300);
      await page.js(`document.querySelector('[aria-live]').scrollIntoView({ block: 'end' })`);
    },
  })),
  {
    name: 'security-rotate-confirm',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Security', selector: '[role=tab]' });
      await page.click({ text: 'Rotate…', selector: 'button' });
    },
  },
  {
    // The rotation reloads the page, as the lock in main does; the reloaded page says it worked.
    name: 'security-rotated',
    query: 'key=v1',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Security', selector: '[role=tab]' });
      await page.click({ text: 'Rotate…', selector: 'button' });
      await page.click({ text: 'Rotate key', selector: '[role=dialog] button' });
      await page.wait(3000);
    },
  },
  ...[
    ['security-recovery-none', ''],
    ['security-recovery-ready', 'recovery=ready'],
    ['security-recovery-covered', 'recovery=covered&sealed=some'],
    ['security-recovery-pending', 'recovery=pending&sealed=some'],
    ['security-recovery-unrecognised', 'recovery=unrecognised'],
  ].map(([name, query]) => ({ name, query, steps: toRecovery })),
  {
    name: 'recovery-create-intro',
    query: 'sealed=some',
    steps: async (page) => {
      await toRecovery(page);
      await page.click({ text: 'Create…', selector: 'button' });
    },
  },
  {
    name: 'recovery-create-share',
    steps: async (page) => {
      await makeShares(page);
      await page.click({ text: 'Save as text file…', selector: '[role=dialog] button' });
      await page.wait(400);
    },
  },
  {
    name: 'recovery-create-confirm-error',
    steps: async (page) => {
      await makeShares(page);
      await page.click({ text: 'Next share', selector: '[role=dialog] button' });
      await page.click({ text: 'Next share', selector: '[role=dialog] button' });
      await page.click({ text: 'I’ve kept them all', selector: '[role=dialog] button' });
      await page.type(SHARE);
      await page.click({ text: 'Finish', selector: '[role=dialog] button' });
      await page.wait(600);
    },
  },
  {
    name: 'recovery-check',
    query: 'recovery=ready',
    steps: async (page) => {
      await toRecovery(page);
      await page.click({ text: 'Check…', selector: 'button' });
      await page.type(SHARE);
      await focusField(1)(page);
      await page.type('bamboo artist hole marble ecology ramp');
      await page.click({ text: 'Check', selector: '[role=dialog] button' });
      await page.wait(700);
    },
  },
  {
    name: 'recovery-check-ok',
    query: 'recovery=ready',
    steps: async (page) => {
      await toRecovery(page);
      await page.click({ text: 'Check…', selector: 'button' });
      await page.type(SHARE);
      await focusField(1)(page);
      await page.type(SHARE);
      await page.click({ text: 'Check', selector: '[role=dialog] button' });
      await page.wait(700);
    },
  },
  {
    name: 'recovery-remove',
    query: 'recovery=ready',
    steps: async (page) => {
      await toRecovery(page);
      await page.click({ text: 'Remove…', selector: 'button' });
    },
  },
  {
    name: 'security-rotate-recovery',
    query: 'recovery=ready',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Security', selector: '[role=tab]' });
      await page.click({ text: 'Rotate…', selector: 'button' });
    },
  },
  {
    name: 'import-dialog-recovery',
    query: 'recovery=ready',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Vault', selector: '[role=tab]' });
      await page.click({ text: 'Import…', selector: 'button' });
      await page.wait(300);
    },
  },
  { name: 'lock-recover-link', query: 'vault=locked&recovery=ready' },
  {
    // An unlock that fails as it does with this Mac's key on a vault from another: shares come forward.
    name: 'lock-recover-stuck',
    query: 'vault=locked&recovery=ready',
    steps: async (page) => {
      await failNext('corrupt')(page);
      await page.click(unlockButton);
      await page.wait(500);
    },
  },
  {
    name: 'lock-recover-sheet',
    query: 'vault=locked&recovery=ready',
    steps: async (page) => {
      await page.click({ text: 'Recover with shares', selector: 'button' });
      await page.wait(500);
    },
  },
  {
    name: 'lock-recover-error',
    query: 'vault=locked&recovery=ready',
    steps: async (page) => {
      await page.click({ text: 'Recover with shares', selector: 'button' });
      await page.wait(300);
      await page.type(SHARE);
      await focusField(1)(page);
      await page.type('bamboo artist hole marble zebraa');
      await page.click({ text: 'Recover vault', selector: 'button' });
      await page.wait(900);
    },
  },
  {
    name: 'settings-auto-lock-select',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click('[aria-label="Auto-lock"]');
    },
  },
  {
    name: 'export-dialog',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Vault', selector: '[role=tab]' });
      await page.click({ text: 'Export…', selector: 'button' });
      await page.type('short');
      await page.click({ text: 'Export…', selector: '[role=dialog] button' });
    },
  },
  {
    name: 'import-dialog',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Vault', selector: '[role=tab]' });
      await page.click({ text: 'Import…', selector: 'button' });
      await page.type('wrong');
      await page.click({ text: 'Replace and import…', selector: 'button' });
      await page.wait(1200);
    },
  },
  {
    name: 'keyboard-focus',
    steps: async (page) => {
      await page.js('document.activeElement.blur()');
      for (let i = 0; i < 4; i++) await page.key('Tab');
    },
  },
  {
    name: 'keyboard-focus-composer',
    steps: async (page) => {
      await page.js(`document.querySelector('[aria-label="Attach files"]').focus({ focusVisible: true })`);
    },
  },
  {
    name: 'header-rename',
    steps: async (page) => {
      await page.click({ text: 'Explain the Fourier transform properly', selector: 'header button' });
    },
  },
  {
    name: 'models-search-downloading',
    query: 'embedding=downloading',
    steps: async (page) => {
      await page.click({ text: 'Models', prefix: true, selector: 'aside button' });
      await page.scrollTo(scroller, 'bottom');
    },
  },
  {
    name: 'incognito-new',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Go incognito"]');
      await page.hover('[aria-label="Turn incognito off"]');
      await page.wait(700);
    },
  },
  {
    name: 'incognito-chat',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Go incognito"]');
      await page.click('textarea[aria-label="Message"]');
      await page.type('Is it normal for a lime tree to drop its leaves in winter?');
      await page.key('Enter');
      await page.wait(6000);
    },
  },
  {
    name: 'incognito-leave',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Go incognito"]');
      await page.click('textarea[aria-label="Message"]');
      await page.type('Is it normal for a lime tree to drop its leaves in winter?');
      await page.key('Enter');
      await page.wait(6000);
      await page.click(row('Self assessment deadline'));
      await page.wait(400);
    },
  },
  // Sealed chats: listed by date only, opened with Touch ID (500 ms in the mock), sealed from a menu.
  { name: 'sealed-sidebar', query: 'sealed=some' },
  {
    name: 'sealed-waiting',
    query: 'sealed=some&touch=hold',
    steps: async (page) => {
      await page.click(sealedRow);
      await page.wait(400);
    },
  },
  {
    name: 'sealed-cancelled',
    query: 'sealed=some',
    steps: async (page) => {
      await page.js(`window.__locretMock.failNext('sealed:open', 'cancelled', 'Touch ID was cancelled')`);
      await page.click(sealedRow);
      await page.wait(500);
    },
  },
  {
    name: 'sealed-open',
    query: 'sealed=some',
    steps: async (page) => {
      await page.click(sealedRow);
      await page.wait(1200);
    },
  },
  {
    name: 'sealed-open-menu',
    query: 'sealed=some',
    steps: async (page) => {
      await page.click(sealedRow);
      await page.wait(1200);
      await page.click('main [aria-label="More"]');
      await page.wait(300);
    },
  },
  {
    name: 'sealed-new',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Seal this chat"]');
      await page.wait(900);
    },
  },
  {
    name: 'sealed-new-chat',
    steps: async (page) => {
      await page.key('n', ['meta']);
      await page.click('[aria-label="Seal this chat"]');
      await page.wait(900);
      await page.click('textarea[aria-label="Message"]');
      await page.type('Help me draft a letter to my landlord about the deposit.');
      await page.key('Enter');
      await page.wait(6000);
    },
  },
  {
    name: 'seal-confirm',
    query: 'projects=some',
    steps: async (page) => {
      await page.rightClick(row('Self assessment deadline'));
      await page.click({ text: 'Seal chat…', selector: '[role=menuitem]' });
      await page.wait(400);
    },
  },
  {
    // Sealing the chat on screen leaves it there, closed.
    name: 'sealed-just-sealed',
    steps: async (page) => {
      await openChat('Self assessment deadline')(page);
      await page.click('main [aria-label="More"]');
      await page.click({ text: 'Seal chat…', selector: '[role=menuitem]' });
      await page.click({ text: 'Seal chat', selector: '[role=alertdialog] button' });
      await page.wait(1200);
    },
  },
  {
    name: 'sealed-security',
    query: 'sealed=some',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Security', selector: '[role=tab]' });
      await page.wait(300);
      await page.js(`document.querySelector('[aria-label="Sealed chats"]').scrollIntoView({ block: 'center' })`);
    },
  },
  {
    name: 'sealed-export-dialog',
    query: 'sealed=some',
    steps: async (page) => {
      await page.key(',', ['meta']);
      await page.click({ text: 'Vault', selector: '[role=tab]' });
      await page.click({ text: 'Export…', selector: 'button' });
      await page.wait(300);
    },
  },
  {
    name: 'queue-rows',
    query: 'stream=slow',
    steps: async (page) => {
      await openChat('Weeknight pasta for two')(page);
      await page.type('Could I make it the night before?');
      await page.key('Enter');
      await page.wait(400);
      await page.type('And what wine goes with it?');
      await page.key('Enter');
      await page.type('Then a dessert that uses up the cream, please, nothing too heavy after pasta.');
      await page.key('Enter');
      await page.wait(400);
    },
  },
  {
    name: 'queue-waiting',
    steps: async (page) => {
      await openChat('Weeknight pasta for two')(page);
      await page.type('Show me what an error looks like');
      await page.key('Enter');
      await page.wait(300);
      await page.type('Then try again with less detail');
      await page.key('Enter');
      await page.waitFor(`document.body.textContent.includes('Send next')`, 20_000);
    },
  },
  {
    name: 'queue-stopped',
    query: 'stream=slow',
    steps: async (page) => {
      await openChat('Weeknight pasta for two')(page);
      await page.type('Could I make it the night before?');
      await page.key('Enter');
      await page.wait(400);
      await page.type('And what wine goes with it?');
      await page.key('Enter');
      await page.type('Then a dessert.');
      await page.key('Enter');
      await page.type('Actually');
      await page.key('Escape');
      await page.wait(600);
    },
  },
  ...APPEARANCE_SCENES.flatMap((scene) => [
    { ...scene, name: `appearance-locret-${scene.name}` },
    {
      ...scene,
      name: `appearance-macos-${scene.name}`,
      query: `appearance=macos&${scene.query ?? ''}`,
      windowBackground: SIDEBAR_MATERIAL,
    },
  ]),
  { name: 'backend-missing', query: 'fail=backend', settle: 1200 },
  {
    name: 'backend-missing-settings',
    query: 'fail=backend',
    steps: async (page) => {
      await page.key(',', ['meta']);
    },
  },
];
