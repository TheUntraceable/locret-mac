// A fixed window.locret for checking the production renderer under its CSP: one chat whose reply
// holds maths, a table and highlighted code. Not a mock of the app; just enough to render a chat.
const { contextBridge } = require('electron');

const now = Date.now();
const chat = {
  id: 'c1',
  title: 'CSP check',
  titleIsCustom: true,
  starred: false,
  archived: false,
  createdAt: now,
  updatedAt: now,
  settings: {
    modelId: null,
    systemPrompt: null,
    temperature: null,
    maxTokens: null,
    contextLength: null,
    recallEnabled: true,
  },
  activeLeafId: 'm2',
};
const message = (id, parentId, role, content) => ({
  id,
  chatId: 'c1',
  parentId,
  role,
  content,
  reasoning: role === 'assistant' ? 'Check the maths renders.' : null,
  status: 'complete',
  error: null,
  createdAt: now,
  siblings: { ids: [id], index: 0 },
  attachments: [],
  stats: null,
  recall: [],
  savedMemories: [],
  webSearches: [],
});
const reply = [
  'Inline $e^{i\\pi} + 1 = 0$ and a fraction $\\frac{a}{b}$.',
  '',
  '$$',
  '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
  '$$',
  '',
  '| a | b |',
  '|---|--:|',
  '| 1 | 2 |',
  '',
  '```ts',
  'const answer: number = 42; // the answer',
  '```',
  '',
  // Long enough to be highlighted in a worker, which the policy has to allow.
  '```py',
  ...Array.from({ length: 100 }, (_, i) => `def step_${i}(value): return value + ${i}`),
  '```',
].join('\n');

const values = {
  'vault:status': { state: 'unlocked', autoPrompt: false, insecureDevKey: false },
  'settings:get': { autoLockMinutes: 15, defaultModelId: 'model', recallEnabled: true },
  'chats:list': { items: [chat], nextCursor: null },
  'chats:get': chat,
  'messages:path': {
    chatId: 'c1',
    activeLeafId: 'm2',
    messages: [message('m1', null, 'user', 'Show me some maths.'), message('m2', 'm1', 'assistant', reply)],
    olderCursor: null,
  },
  'models:list': [
    {
      id: 'model',
      kind: 'chat',
      repoId: 'x/y',
      fileName: 'y.gguf',
      displayName: 'Test model',
      sizeBytes: 1,
      quantization: 'Q4_K_M',
      vision: false,
      reasoning: true,
      maxContextLength: 4096,
      installedAt: now,
    },
  ],
  'generation:active': [],
};

contextBridge.exposeInMainWorld('locret', {
  invoke: async (channel) =>
    channel in values
      ? { ok: true, value: values[channel] }
      : { ok: false, error: { code: 'internal', message: `${channel} is not implemented` } },
  on: () => () => {},
});
