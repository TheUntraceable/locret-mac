import {
  type AttachmentMeta,
  type Chat,
  DEFAULT_EMBEDDING_MODEL,
  type Download,
  type Id,
  type InstalledModel,
  type MemoryItem,
  type Message,
  type MessageStats,
  type RecallSource,
} from '../../../shared/types';

const now = Date.now();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const ago = (days: number, minutes = 0) => now - days * DAY - minutes * MINUTE;

const GB = 1_000_000_000;

export const MODELS = {
  qwen: {
    id: 'model-qwen3-8b',
    kind: 'chat',
    repoId: 'unsloth/Qwen3-8B-GGUF',
    fileName: 'Qwen3-8B-Q4_K_M.gguf',
    displayName: 'Qwen3 8B',
    sizeBytes: 5.03 * GB,
    quantization: 'Q4_K_M',
    vision: false,
    audio: false,
    reasoning: true,
    maxContextLength: 40_960,
    installedAt: ago(60),
  },
  gemma: {
    id: 'model-gemma3-12b',
    kind: 'chat',
    repoId: 'unsloth/gemma-3-12b-it-GGUF',
    fileName: 'gemma-3-12b-it-Q4_K_M.gguf',
    displayName: 'Gemma 3 12B',
    sizeBytes: 7.3 * GB,
    quantization: 'Q4_K_M',
    vision: true,
    audio: false,
    reasoning: false,
    maxContextLength: 131_072,
    installedAt: ago(45),
  },
  llama: {
    id: 'model-llama32-3b',
    kind: 'chat',
    repoId: 'bartowski/Llama-3.2-3B-Instruct-GGUF',
    fileName: 'Llama-3.2-3B-Instruct-Q6_K.gguf',
    displayName: 'Llama 3.2 3B Instruct',
    sizeBytes: 2.64 * GB,
    quantization: 'Q6_K',
    vision: false,
    audio: false,
    reasoning: false,
    maxContextLength: 131_072,
    installedAt: ago(90),
  },
  mistral: {
    id: 'model-mistral-small-24b',
    kind: 'chat',
    repoId: 'unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF',
    fileName: 'Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M.gguf',
    displayName: 'Mistral Small 3.2 24B',
    sizeBytes: 14.3 * GB,
    quantization: 'Q4_K_M',
    vision: true,
    audio: false,
    reasoning: false,
    maxContextLength: 131_072,
    installedAt: ago(12),
  },
  embedding: {
    id: 'model-embeddinggemma',
    kind: 'embedding',
    repoId: DEFAULT_EMBEDDING_MODEL.repoId,
    fileName: DEFAULT_EMBEDDING_MODEL.filePath,
    displayName: 'embeddinggemma-2',
    sizeBytes: DEFAULT_EMBEDDING_MODEL.sizeBytes,
    quantization: 'Q8_0',
    vision: false,
    audio: false,
    reasoning: false,
    maxContextLength: 2_048,
    installedAt: ago(60),
  },
} satisfies Record<string, InstalledModel>;

/** Installed only with `models=audio`: a model that hears audio and sees nothing. */
export const AUDIO_MODEL: InstalledModel = {
  id: 'model-realtime1-mini',
  kind: 'chat',
  repoId: 'ggml-org/Realtime1-Mini-Thinker-GGUF',
  fileName: 'Realtime1-Mini-Thinker-Q4_K_M.gguf',
  displayName: 'Realtime1 Mini Thinker',
  sizeBytes: 21.9 * GB,
  quantization: 'Q4_K_M',
  vision: false,
  audio: true,
  reasoning: true,
  maxContextLength: 32_768,
  installedAt: ago(1),
};

export function stats(
  model: InstalledModel,
  completionTokens: number,
  extra: Partial<MessageStats> = {},
): MessageStats {
  const tokensPerSecond = model.sizeBytes > 10 * GB ? 18.4 : model.sizeBytes > 6 * GB ? 31.2 : 47.8;
  return {
    modelId: model.id,
    modelName: model.displayName,
    promptTokens: 412 + completionTokens * 2,
    completionTokens,
    reasoningTokens: null,
    tokensPerSecond,
    timeToFirstTokenMs: 380,
    durationMs: Math.round((completionTokens / tokensPerSecond) * 1000) + 380,
    stopReason: 'end',
    ...extra,
  };
}

export interface SeedMessage extends Omit<Message, 'siblings'> {}

export interface SeedAttachment {
  meta: AttachmentMeta;
  chatId: Id;
  pending: boolean;
  bytes: Uint8Array | null;
}

interface Turn {
  user: string;
  assistant: string;
  reasoning?: string;
  model?: InstalledModel;
  attachments?: AttachmentMeta[];
}

/** Builds a linear thread, user then assistant, ending some minutes before `endsAt`. */
function thread(chatId: Id, endsAt: number, turns: Turn[], prefix = chatId): SeedMessage[] {
  const messages: SeedMessage[] = [];
  let parentId: Id | null = null;
  let at = endsAt - turns.length * 4 * MINUTE;
  turns.forEach((turn, i) => {
    const model = turn.model ?? MODELS.qwen;
    const user: SeedMessage = {
      id: `${prefix}-u${i}`,
      chatId,
      parentId,
      role: 'user',
      content: turn.user,
      reasoning: null,
      status: 'complete',
      error: null,
      createdAt: at,
      attachments: turn.attachments ?? [],
      stats: null,
      recall: [],
      savedMemories: [],
      webSearches: [],
    };
    at += MINUTE;
    const assistant: SeedMessage = {
      id: `${prefix}-a${i}`,
      chatId,
      parentId: user.id,
      role: 'assistant',
      content: turn.assistant,
      reasoning: turn.reasoning ?? null,
      status: 'complete',
      error: null,
      createdAt: at,
      attachments: [],
      stats: stats(
        model,
        Math.round(turn.assistant.length / 3.6),
        turn.reasoning ? { reasoningTokens: 64, reasoningMs: 4_200 } : {},
      ),
      recall: [],
      savedMemories: [],
      webSearches: [],
    };
    at += 3 * MINUTE;
    messages.push(user, assistant);
    parentId = assistant.id;
  });
  return messages;
}

const DEFAULT_SETTINGS: Chat['settings'] = {
  modelId: null,
  systemPrompt: null,
  temperature: null,
  maxTokens: null,
  contextLength: null,
  recallEnabled: true,
};

function chat(id: Id, title: string, updatedAt: number, flags: Partial<Chat> = {}): Chat {
  return {
    id,
    title,
    titleIsCustom: false,
    starred: false,
    archived: false,
    createdAt: updatedAt - 2 * DAY,
    updatedAt,
    settings: DEFAULT_SETTINGS,
    activeLeafId: null,
    ...flags,
  };
}

export const SHOWCASE = `Here is the idea first, then the maths, then some code you can run.

## The short version

A Fourier transform takes a signal that changes over **time** and tells you which **frequencies** it is made of. Think of a chord on a piano: you hear one sound, but it is *three notes* played together. The transform recovers the notes.

> Every reasonably well-behaved signal is a sum of sine waves. The transform tells you how much of each one you need.

### The definition

For a function $f(t)$, the transform is

$$
\\hat{f}(\\xi) = \\int_{-\\infty}^{\\infty} f(t)\\, e^{-2\\pi i \\xi t} \\, dt
$$

and the inverse puts it back together: \\( f(t) = \\int \\hat{f}(\\xi)\\, e^{2\\pi i \\xi t}\\, d\\xi \\). The famous identity $e^{i\\pi} + 1 = 0$ is hiding in there, and so is $$\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}$$ if you take a square wave apart.

\\[ \\lVert f \\rVert_2 = \\lVert \\hat{f} \\rVert_2 \\]

That last line is Parseval's theorem: energy is the same in both views.[^1]

$$
\\begin{aligned}
\\mathcal{F}\\{a f + b g\\} &= a\\,\\hat f + b\\,\\hat g \\\\
\\mathcal{F}\\{f(t - t_0)\\} &= e^{-2\\pi i \\xi t_0}\\,\\hat f(\\xi)
\\end{aligned}
$$

### What to remember

- It is **linear**: transform a sum, get the sum of transforms.
- Shifting in time only changes the *phase*:
  - the magnitudes stay the same,
  - so a spectrogram ignores delays.
- Narrow in time means wide in frequency, and the reverse.

1. Sample the signal evenly.

2. Run an FFT, which costs $O(n \\log n)$ rather than $O(n^2)$.

3. Read off the peaks.

- [x] Understand sines and cosines
- [x] Know what a complex exponential is
- [ ] Try it on a real recording

| Window | Main lobe | Side lobes | Good for |
|:--|:-:|--:|---|
| Rectangular | narrowest | −13 dB | clean, periodic tones |
| Hann | medium | −31 dB | general use |
| Blackman | wide | −58 dB | finding quiet tones near loud ones |

Here it is in TypeScript:

\`\`\`typescript
// A direct DFT: slow, but every step is visible.
export function dft(samples: number[]): { re: number; im: number }[] {
  const n = samples.length;
  return samples.map((_, k) => {
    let re = 0;
    let im = 0;
    for (let t = 0; t < n; t++) {
      const angle = (-2 * Math.PI * k * t) / n;
      re += samples[t] * Math.cos(angle);
      im += samples[t] * Math.sin(angle);
    }
    return { re, im };
  });
}
\`\`\`

And with NumPy, where the hard part is already done:

\`\`\`python
import numpy as np

rate = 8_000                      # samples per second
t = np.arange(0, 1, 1 / rate)
signal = np.sin(2 * np.pi * 440 * t) + 0.5 * np.sin(2 * np.pi * 660 * t)
spectrum = np.abs(np.fft.rfft(signal))
print(np.fft.rfftfreq(len(signal), 1 / rate)[spectrum.argmax()])  # 440.0
\`\`\`

\`\`\`rust
fn magnitude(re: f64, im: f64) -> f64 {
    (re * re + im * im).sqrt()
}
\`\`\`

\`\`\`bash
ffmpeg -i chord.wav -af "showspectrumpic=s=1024x512" spectrum.png && open spectrum.png
\`\`\`

\`\`\`
plain output with no language: 440 Hz, 660 Hz
\`\`\`

A very long line, so you can see it scroll sideways rather than wrap:

\`\`\`typescript
const frequencies = Array.from({ length: 4096 }, (_, k) => (k * sampleRate) / fftSize).filter((f) => f > lowCut && f < highCut).map((f) => Math.round(f));
\`\`\`

~~Fourier invented it for music.~~ He was working on heat flow. The [3Blue1Brown video](https://www.youtube.com/watch?v=spUNpyF58BY) is the best visual introduction, and https://en.wikipedia.org/wiki/Fourier_transform has the rest. Use \`np.fft.rfft\` for real input. A diagram would help: ![spectrum diagram](https://example.com/spectrum.png) — and if a model writes <b>like this</b>, you see the tag as text.

---

If you tell me what you are trying to analyse, I can suggest a window size.

[^1]: Strictly, for square-integrable functions.`;

const LONG_TOPICS = [
  'Where should the raised beds go if the garden faces north-east?',
  'How deep do the beds need to be for carrots?',
  'Is it worth putting a membrane under the gravel path?',
  'What can I plant along the fence that copes with shade?',
  'How much topsoil for three beds, 2.4 m by 1.2 m, 40 cm deep?',
];

function longThread(): SeedMessage[] {
  const turns: Turn[] = Array.from({ length: 65 }, (_, i) => {
    const topic = LONG_TOPICS[i % LONG_TOPICS.length] ?? '';
    return {
      user:
        i === 0
          ? 'I want to rebuild the back garden this spring. Can you help me plan it step by step?'
          : `${topic} (part ${i + 1})`,
      assistant:
        i % 5 === 4
          ? `For three beds at $2.4 \\times 1.2 \\times 0.4$ m you need about **${(2.4 * 1.2 * 0.4 * 3).toFixed(2)} m³** of soil. Order 10% more, because it settles.`
          : `Step ${i + 1}: ${topic.replace('?', '').toLowerCase()} — keep it simple. Measure twice, mark the outline with string, and do the hard landscaping before any planting.\n\nNext, check drainage after a wet day; standing water tells you where not to dig.`,
    };
  });
  const messages = thread('chat-long', ago(0, 50), turns);
  const last = messages.at(-1);
  // The start of a chat this long no longer fits a 16K context.
  if (last?.stats) last.stats = { ...last.stats, omittedMessages: 46 };
  return messages;
}

function branchThread(): SeedMessage[] {
  const at = ago(0, 200);
  const base = thread('chat-branches', at, [
    {
      user: 'I’m applying for an assistant role at the city library. Can you help with a cover letter?',
      assistant:
        'Happily. Tell me two things you have done that show you are organised and good with people, and I will draft it.',
    },
  ]);
  const parent = base[1]?.id ?? null;
  const versions = [
    'I ran the volunteer rota at the food bank for two years and I help at the school book fair.',
    'I ran the food bank’s volunteer rota for two years (40 people) and organised the school book fair.',
    'Two years running the food bank volunteer rota, about 40 people, plus organising the school book fair every spring.',
  ];
  const users: SeedMessage[] = versions.map((content, i) => ({
    id: `chat-branches-edit${i}`,
    chatId: 'chat-branches',
    parentId: parent,
    role: 'user',
    content,
    reasoning: null,
    status: 'complete',
    error: null,
    createdAt: at + (i + 1) * MINUTE,
    attachments: [],
    stats: null,
    recall: [],
    savedMemories: [],
    webSearches: [],
  }));
  const replies = [
    {
      model: MODELS.qwen,
      text: 'Dear hiring team,\n\nI would like to apply for the library assistant role. For two years I have run the volunteer rota at our local food bank, keeping around forty people organised week to week, and every spring I organise the school book fair.\n\nBoth taught me the same thing: things go smoothly when people know what is expected and feel welcome. I would bring that to the library’s front desk.\n\nKind regards,\nSam',
    },
    {
      model: MODELS.mistral,
      text: 'Dear hiring team,\n\nRunning a volunteer rota of forty people for two years has made me good at two things a library needs: keeping a schedule that works, and making people feel welcome when they arrive. I also organise our school’s book fair each spring, so I know how much a well-run reading space matters to families.\n\nI would love to bring that to the city library.\n\nBest wishes,\nSam',
    },
  ];
  const assistants: SeedMessage[] = replies.map((reply, i) => ({
    id: `chat-branches-retry${i}`,
    chatId: 'chat-branches',
    parentId: 'chat-branches-edit2',
    role: 'assistant',
    content: reply.text,
    reasoning: null,
    status: 'complete',
    error: null,
    createdAt: at + (5 + i) * MINUTE,
    attachments: [],
    stats: stats(reply.model, 140),
    recall: [],
    savedMemories: [],
    webSearches: [],
  }));
  const earlier: SeedMessage = {
    id: 'chat-branches-edit0-reply',
    chatId: 'chat-branches',
    parentId: 'chat-branches-edit0',
    role: 'assistant',
    content: 'Good start. How many volunteers did you coordinate? Numbers make it concrete.',
    reasoning: null,
    status: 'complete',
    error: null,
    createdAt: at + 2 * MINUTE,
    attachments: [],
    stats: stats(MODELS.qwen, 20),
    recall: [],
    savedMemories: [],
    webSearches: [],
  };
  return [...base, ...users, earlier, ...assistants];
}

export function attachmentMeta(
  id: Id,
  kind: AttachmentMeta['kind'],
  name: string,
  sizeBytes: number,
  extra: Partial<AttachmentMeta> = {},
): AttachmentMeta {
  const mimeType =
    kind === 'image' ? 'image/png' : kind === 'pdf' ? 'application/pdf' : kind === 'audio' ? 'audio/wav' : 'text/plain';
  return {
    id,
    kind,
    name,
    mimeType,
    sizeBytes,
    extractedChars: kind === 'image' || kind === 'audio' ? null : 4_210,
    pageCount: kind === 'pdf' ? 3 : null,
    durationMs: kind === 'audio' ? 12_000 : null,
    createdAt: ago(1),
    ...extra,
  };
}

const CHART = attachmentMeta('att-chart', 'image', 'energy-use.png', 184_320);
const REPORT = attachmentMeta('att-report', 'pdf', 'Energy bill — October.pdf', 412_000);
const NOTES = attachmentMeta('att-notes', 'text', 'meter-readings.txt', 2_048);

const SHORT_CHATS: [Id, string, string, string][] = [
  [
    'chat-sourdough',
    'Sourdough hydration maths',
    'If I use 500 g flour and want 75% hydration, how much water, counting the starter?',
    'With a 100% hydration starter of 100 g, that is 50 g flour and 50 g water. Total flour is 550 g, so you need $0.75 \\times 550 = 412.5$ g water in total, which means **362 g** added water.',
  ],
  [
    'chat-lisbon',
    'Lisbon in four days',
    'Four days in Lisbon in March. What should I not miss?',
    'Day one in Alfama and the castle, day two in Belém, day three a train to Sintra (go early), and day four for LX Factory and a sunset at Miradouro da Senhora do Monte.',
  ],
  [
    'chat-ts',
    'TypeScript: narrowing a union',
    'Why does TypeScript complain that `shape.radius` might not exist?',
    'Because `shape` could still be a square at that point. Narrow it first:\n\n```ts\ntype Shape = { kind: "circle"; radius: number } | { kind: "square"; side: number };\n\nfunction area(shape: Shape) {\n  if (shape.kind === "circle") return Math.PI * shape.radius ** 2;\n  return shape.side ** 2;\n}\n```\n\nChecking `kind` tells the compiler which member of the union you have.',
  ],
  [
    'chat-laptops',
    'Laptop for photo editing',
    'Compare three laptops for Lightroom under £2,000.',
    '| Laptop | Screen | Memory | Weight | Price |\n|---|---|--:|--:|--:|\n| MacBook Air 15" M4 | 15.3" Liquid Retina | 24 GB | 1.51 kg | £1,799 |\n| Dell XPS 14 | 14.5" OLED | 32 GB | 1.68 kg | £1,899 |\n| ASUS ProArt P16 | 16" OLED | 32 GB | 1.85 kg | £1,999 |\n\nFor Lightroom, memory matters most. The Air is quietest; the ProArt has the best screen.',
  ],
  [
    'chat-risotto',
    'Mushroom risotto without wine',
    'Can I make risotto without white wine?',
    'Yes. Add a tablespoon of lemon juice or a splash of cider vinegar to the stock for the acidity, and finish with butter and parmesan as usual.',
  ],
  [
    'chat-tax',
    'Self assessment deadline',
    'When is the self assessment deadline if I file online?',
    'Online returns are due by 31 January after the end of the tax year, and that is also when any tax owed must be paid.',
  ],
  [
    'chat-bike',
    'Bike chain keeps slipping',
    'My bike chain slips under load in the smallest cog.',
    'Usually a worn chain or cassette. Measure the chain with a checker; if it is past 0.75% stretch, replace both chain and cassette together.',
  ],
  [
    'chat-plant',
    'Monstera with yellow leaves',
    'My monstera has yellow lower leaves. Too much water?',
    'Most likely. Let the top 5 cm of soil dry before watering again, and check the pot drains freely.',
  ],
  [
    'chat-sql',
    'SQL: latest row per group',
    'How do I get the latest order for each customer in Postgres?',
    'Use `DISTINCT ON`:\n\n```sql\nSELECT DISTINCT ON (customer_id) *\nFROM orders\nORDER BY customer_id, created_at DESC;\n```',
  ],
  [
    'chat-kids',
    'Rainy day ideas for a 6-year-old',
    'Rainy Saturday, six-year-old, no screens. Ideas?',
    'Build a blanket fort, run a treasure hunt with picture clues, bake simple flatbreads together, or make a cardboard marble run.',
  ],
  [
    'chat-curry',
    'Freezing leftover curry',
    'Can I freeze a chicken curry with potatoes in it?',
    'Yes, though potatoes go slightly grainy. Cool it within two hours, freeze flat in bags, and use within three months.',
  ],
  [
    'chat-git',
    'Undo the last git commit',
    'I committed to main by mistake. How do I undo it but keep the changes?',
    'Run `git reset --soft HEAD~1`. The commit disappears and your changes stay staged.',
  ],
  [
    'chat-stats',
    'Mean vs median salary',
    'Why do salary reports use the median?',
    'A few very high earners pull the mean up. The median is the middle value, so it describes a typical person better.',
  ],
  [
    'chat-trains',
    'Cheapest way to Edinburgh',
    'London to Edinburgh in April, cheapest sensible option?',
    'Book an advance LNER ticket about 12 weeks ahead; with a railcard it is often under £50. Lumo is a good alternative.',
  ],
  [
    'chat-cv',
    'Shortening my CV to one page',
    'My CV is two pages. What should go?',
    'Cut anything older than ten years to a single line, drop the objective statement, and keep only achievements with numbers.',
  ],
  [
    'chat-dog',
    'Puppy crying at night',
    'Our new puppy cries all night in the crate.',
    'Put the crate by your bed for the first week, add a worn T-shirt, and take one quiet toilet trip at night without play.',
  ],
  [
    'chat-css',
    'Centre a div, properly',
    'What is the cleanest way to centre something in CSS now?',
    'On the parent: `display: grid; place-items: center;`. That centres it both ways.',
  ],
  [
    'chat-budget',
    'Monthly budget template',
    'Help me set up a simple monthly budget.',
    'Try 50/30/20: half on needs, 30% on wants, 20% on savings. Track it for one month before changing anything.',
  ],
  [
    'chat-tomato',
    'Tomato seedlings getting leggy',
    'My tomato seedlings are tall and floppy.',
    'They need more light. Move them to the brightest window or under a lamp, and bury the stems deeper when you pot them on.',
  ],
  [
    'chat-python',
    'Reading a CSV with pandas',
    'How do I read a CSV and skip the first two rows?',
    'Use `pd.read_csv("file.csv", skiprows=2)`.',
  ],
  [
    'chat-headphones',
    'Noise-cancelling headphones',
    'Best noise-cancelling headphones for flights?',
    'The Sony WH-1000XM6 and Bose QuietComfort Ultra are the two to look at; both last a long-haul flight on one charge.',
  ],
  [
    'chat-pancakes',
    'Fluffy pancakes',
    'How do I get thick American pancakes?',
    'Don’t overmix, let the batter rest ten minutes, and cook on a medium, not hot, pan.',
  ],
  [
    'chat-mortgage',
    'Overpaying the mortgage',
    'Is overpaying my mortgage a good idea?',
    'If your rate is higher than what savings pay after tax, overpaying usually wins. Check your lender’s 10% yearly limit first.',
  ],
  [
    'chat-sleep',
    'Waking up at 4am',
    'I keep waking at 4am and can’t get back to sleep.',
    'Keep the same wake time every day, avoid caffeine after noon, and if you are awake for more than 20 minutes, get up and read somewhere dim.',
  ],
  [
    'chat-wifi',
    'Wi-Fi drops in the evening',
    'Our Wi-Fi drops every evening around 8.',
    'Probably congestion. Switch the router to 5 GHz, pick a fixed channel, and update its firmware.',
  ],
  [
    'chat-spanish',
    'Spanish: ser vs estar',
    'When do I use ser and when estar?',
    'Ser for what something is (identity, origin, time); estar for how or where it is (states, location).',
  ],
  [
    // Its question is word for word what the film's dinner reply (scripts/film/replies) was recalled from.
    'chat-coriander',
    'Herbs instead of coriander',
    "I'm vegetarian on weekdays and I can't stand coriander.",
    'Use flat-leaf parsley with a little lime zest, or mint and Thai basil where a recipe wants coriander.',
  ],
];

/** Projects for `?projects=some` (the first three) or `?projects=many`, with the chats filed in each. */
export const SEED_PROJECTS: { id: Id; name: string; instructions: string; chats: Id[] }[] = [
  {
    id: 'proj-garden',
    name: 'Garden rebuild',
    instructions:
      'South-facing garden in Leeds, heavy clay soil, about 8 by 12 metres. We want low upkeep and somewhere to grow tomatoes and herbs. Budget is £3,000 including tools.',
    chats: ['chat-long', 'chat-tomato', 'chat-plant'],
  },
  {
    id: 'proj-lisbon',
    name: 'Lisbon trip',
    instructions: 'Two adults, four days in March. Prices in euros. We like walking and would rather avoid taxis.',
    chats: ['chat-lisbon-starred'],
  },
  {
    id: 'proj-work',
    name: 'Data pipeline at work',
    instructions: 'Postgres 16, Python 3.12 and TypeScript. Show the code first, then explain it briefly.',
    chats: ['chat-sql', 'chat-python', 'chat-git', 'chat-ts', 'chat-css'],
  },
  { id: 'proj-spanish', name: 'Spanish course', instructions: 'I am at A2 level.', chats: ['chat-spanish'] },
  { id: 'proj-money', name: 'Money', instructions: '', chats: ['chat-budget', 'chat-mortgage', 'chat-tax'] },
  { id: 'proj-move', name: 'House move in January', instructions: '', chats: [] },
  {
    id: 'proj-kitchen',
    name: 'Cooking',
    instructions: 'Vegetarian on weekdays.',
    chats: ['chat-curry', 'chat-pancakes'],
  },
  { id: 'proj-puppy', name: 'Puppy', instructions: '', chats: ['chat-dog'] },
];

const ARCHIVED: [Id, string][] = [
  ['chat-old-1', 'Wedding speech draft'],
  ['chat-old-2', 'Fixing the dishwasher filter'],
  ['chat-old-3', 'Packing list for camping'],
];

export interface Seed {
  chats: Chat[];
  messages: SeedMessage[];
  attachments: SeedAttachment[];
  models: InstalledModel[];
  downloads: Download[];
  memory: MemoryItem[];
}

export function createSeed({
  withChats,
  withModels,
  embedding,
}: {
  withChats: boolean;
  withModels: boolean;
  embedding: 'ready' | 'missing' | 'downloading';
}): Seed {
  const models: InstalledModel[] = withModels ? [MODELS.qwen, MODELS.gemma, MODELS.llama, MODELS.mistral] : [];
  if (embedding === 'ready') models.push(MODELS.embedding);
  const downloads: Download[] = [
    {
      id: 'dl-qwen14',
      kind: 'chat',
      repoId: 'bartowski/Qwen_Qwen3-14B-GGUF',
      filePath: 'Qwen_Qwen3-14B-Q4_K_M.gguf',
      projectorPath: null,
      status: 'downloading',
      receivedBytes: 3.78 * GB,
      totalBytes: 9 * GB,
      bytesPerSecond: 38_000_000,
      error: null,
      startedAt: ago(0, 3),
    },
    {
      id: 'dl-gptoss',
      kind: 'chat',
      repoId: 'unsloth/gpt-oss-20b-GGUF',
      filePath: 'gpt-oss-20b-Q4_K_M.gguf',
      projectorPath: null,
      status: 'paused',
      receivedBytes: 2.1 * GB,
      totalBytes: 11.6 * GB,
      bytesPerSecond: null,
      error: null,
      startedAt: ago(1),
    },
    {
      id: 'dl-phi',
      kind: 'chat',
      repoId: 'bartowski/phi-4-GGUF',
      filePath: 'phi-4-Q4_K_M.gguf',
      projectorPath: null,
      status: 'failed',
      receivedBytes: 4.4 * GB,
      totalBytes: 9.05 * GB,
      bytesPerSecond: null,
      error: 'The connection to Hugging Face dropped. Your progress was kept.',
      startedAt: ago(2),
    },
  ];
  if (embedding === 'downloading') {
    downloads.unshift({
      id: 'dl-embedding',
      kind: 'embedding',
      repoId: MODELS.embedding.repoId,
      filePath: MODELS.embedding.fileName,
      projectorPath: null,
      status: 'downloading',
      receivedBytes: 61_000_000,
      totalBytes: MODELS.embedding.sizeBytes,
      bytesPerSecond: 12_000_000,
      error: null,
      startedAt: ago(0, 1),
    });
  }

  const memory: MemoryItem[] = [
    memoryItem('mem-1', 'My name is Sam and I live in Leeds.', 'user', ago(80)),
    memoryItem('mem-2', 'Prefers metric units and British spelling.', 'user', ago(75)),
    memoryItem('mem-3', 'Is vegetarian on weekdays.', 'model', ago(30), 'chat-reasoning'),
    memoryItem('mem-4', 'Training for a 10K in March; runs three times a week.', 'model', ago(9), 'chat-recall'),
    memoryItem('mem-5', 'Works with TypeScript and Postgres at work.', 'model', ago(20), 'chat-ts'),
    memoryItem('mem-6', 'Likes short answers with the conclusion first.', 'user', ago(3)),
  ];

  if (!withChats) return { chats: [], messages: [], attachments: [], models, downloads, memory };

  const chats: Chat[] = [];
  const messages: SeedMessage[] = [];
  const add = (c: Chat, list: SeedMessage[]) => {
    const last = list.at(-1);
    chats.push({ ...c, activeLeafId: last?.id ?? null });
    messages.push(...list);
  };

  add(chat('chat-markdown', 'Explain the Fourier transform properly', ago(0, 20), { starred: true }), [
    ...thread('chat-markdown', ago(0, 20), [
      {
        user: 'What does a Fourier transform actually do? I never understood it at university.',
        assistant:
          'It answers one question: **which frequencies make up this signal, and how strong is each one?** Want the full explanation with maths and code?',
      },
      { user: 'Yes please, properly. Maths, code, the lot.', assistant: SHOWCASE },
    ]),
  ]);

  add(
    chat('chat-reasoning', 'Weeknight pasta for two', ago(0, 95), { starred: true }),
    thread('chat-reasoning', ago(0, 95), [
      {
        user: 'Quick weeknight pasta for two? We have spinach, garlic, lemon and a tub of ricotta.',
        reasoning:
          'The user wants a weeknight pasta for two. Check what they said about allergies, then give quantities for two. They have spinach, garlic, lemon and ricotta, so a lemon ricotta pasta fits.',
        assistant:
          '**Lemon ricotta pasta with spinach** (20 minutes)\n\n1. Cook 200 g pasta in well-salted water.\n2. Soften 2 sliced garlic cloves in olive oil, then wilt 150 g spinach.\n3. Mix 200 g ricotta with the zest of a lemon, a squeeze of juice and a ladle of pasta water.\n4. Toss everything together and season with black pepper.',
      },
      {
        user: 'Could I add something crunchy?',
        reasoning: 'They want texture. Toasted breadcrumbs or nuts are quick and use things most kitchens have.',
        assistant:
          'Toast a handful of breadcrumbs in a dry pan with a little garlic and lemon zest, then scatter them over just before serving. Pine nuts or chopped walnuts work too.',
      },
    ]),
  );

  add(
    chat('chat-lisbon-starred', 'Lisbon in four days', ago(2), { starred: true }),
    thread('chat-lisbon-starred', ago(2), [
      {
        user: 'Planning four days in Lisbon in March. Where should we stay?',
        assistant:
          'Stay in **Baixa** or **Chiado** for flat walking and good trams, or **Príncipe Real** if you want quieter evenings. Avoid booking right at the top of a hill unless you like climbing.',
      },
    ]),
  );

  add(
    chat('chat-laptops-starred', 'Laptop for photo editing', ago(6), { starred: true }),
    thread('chat-laptops-starred', ago(6), [
      { user: 'Compare three laptops for Lightroom under £2,000.', assistant: SHORT_CHATS[3]?.[3] ?? '' },
    ]),
  );

  add(chat('chat-branches', 'Cover letter for the library job', ago(0, 190)), branchThread());
  chats[chats.length - 1] = { ...(chats.at(-1) as Chat), activeLeafId: 'chat-branches-retry1' };

  const recallSources: RecallSource[] = [
    {
      chatId: 'chat-sleep',
      chatTitle: 'Waking up at 4am',
      messageId: 'chat-sleep-a0',
      snippet: 'Keep the same wake time every day, avoid caffeine after noon',
      score: 0.82,
    },
    {
      chatId: 'chat-reasoning',
      chatTitle: 'Weeknight pasta for two',
      messageId: 'chat-reasoning-a0',
      snippet: 'Cook 200 g pasta in well-salted water.',
      score: 0.71,
    },
    {
      chatId: 'chat-budget',
      chatTitle: 'Monthly budget template',
      messageId: 'chat-budget-a0',
      snippet: 'Track it for one month before changing anything.',
      score: 0.64,
    },
  ];
  const recall = thread('chat-recall', ago(0, 300), [
    {
      user: 'I want to run a 10K in March. I can run three times a week.',
      assistant:
        'Good timing. Twelve weeks is plenty. Build one long run a week, one steady run and one with short efforts.',
    },
    {
      user: 'Can you remember that and plan the first week? Bear in mind I sleep badly.',
      assistant:
        '**Week 1**\n\n| Day | Run | Notes |\n|---|---|---|\n| Tuesday | 25 min easy | conversational pace |\n| Thursday | 6 × 1 min brisk, 2 min walk | warm up first |\n| Sunday | 40 min easy | the long one |\n\nSince you sleep badly, keep the hard session earlier in the day and avoid caffeine after lunch, as we discussed before.',
    },
  ]);
  const last = recall.at(-1);
  if (last) {
    last.recall = recallSources;
    last.savedMemories = [
      memoryItem(
        'mem-4',
        'Training for a 10K in March; runs three times a week.',
        'model',
        ago(0, 300),
        'chat-recall',
        last.id,
      ),
    ];
  }
  add(chat('chat-recall', 'Training plan for a 10K', ago(0, 300)), recall);

  const stopped = thread('chat-stopped', ago(1, 10), [
    {
      user: 'Summarise this article on bread baking in five bullet points.',
      assistant:
        '- Weigh everything; cups are too inconsistent for bread.\n- A long, cool rise gives more flavour than more yeast.\n- Steam in the first ten minutes',
    },
  ]);
  const stoppedLast = stopped.at(-1);
  if (stoppedLast) {
    stoppedLast.status = 'stopped';
    stoppedLast.stats = stats(MODELS.qwen, 38, { stopReason: 'stopped' });
  }
  add(chat('chat-stopped', 'Summarise the bread-baking article', ago(1, 10)), stopped);

  const errored = thread('chat-error', ago(1, 60), [
    {
      user: 'Translate this tenancy clause into plain English: “The tenant shall not assign, sublet or part with possession…”',
      assistant: '',
    },
  ]);
  const errorLast = errored.at(-1);
  if (errorLast) {
    errorLast.status = 'error';
    errorLast.error = 'The model stopped responding. It may have run out of memory.';
    errorLast.stats = null;
  }
  add(chat('chat-error', 'Translate the lease into plain English', ago(1, 60)), errored);

  const limited = thread('chat-token-limit', ago(1, 120), [
    {
      user: 'Prove that there are infinitely many primes, step by step.',
      reasoning:
        'Classic proof by contradiction. Suppose finitely many primes p1…pn. Consider N = p1·p2·…·pn + 1. Then N leaves remainder 1 when divided by each pi, so either N is prime or it has a prime factor not in the list. Let me double-check the remainder argument and how to phrase it simply…',
      assistant: '',
    },
  ]);
  const limitedLast = limited.at(-1);
  if (limitedLast?.stats) {
    limitedLast.stats = { ...limitedLast.stats, completionTokens: 512, reasoningTokens: 512, stopReason: 'max-tokens' };
  }
  add(
    chat('chat-token-limit', 'Prove there are infinitely many primes', ago(1, 120), {
      settings: { ...DEFAULT_SETTINGS, maxTokens: 512 },
    }),
    limited,
  );

  add(
    chat('chat-attachments', 'What’s wrong with this chart?', ago(1, 200)),
    thread('chat-attachments', ago(1, 200), [
      {
        user: 'Our energy use jumped in October. Here is the chart and the bill. What happened?',
        attachments: [CHART, REPORT],
        model: MODELS.gemma,
        assistant:
          'The jump starts on 12 October, the day the heating came on, and the bill shows the gas unit rate rose by 8% the same month. Together they explain most of it.',
      },
      {
        user: 'Here are my meter readings too.',
        attachments: [NOTES],
        model: MODELS.gemma,
        assistant: 'Thanks. The readings confirm it: daily use roughly doubled from the 12th. Nothing looks faulty.',
      },
    ]),
  );

  add(chat('chat-long', 'Planning the garden rebuild', ago(3)), longThread());

  // Two of these are seeded above as starred chats with their own threads.
  const shown = SHORT_CHATS.filter(([id]) => id !== 'chat-lisbon' && id !== 'chat-laptops');
  shown.forEach(([id, title, user, assistant], i) => {
    const at = ago(4 + i * 3, i * 37);
    add(chat(id, title, at), thread(id, at, [{ user, assistant }]));
  });

  ARCHIVED.forEach(([id, title], i) => {
    const at = ago(100 + i * 10);
    add(
      chat(id, title, at, { archived: true }),
      thread(id, at, [
        { user: `${title}: can you help?`, assistant: 'Of course. Here is a simple plan to start from.' },
      ]),
    );
  });

  const attachments: SeedAttachment[] = [CHART, REPORT, NOTES].map((meta) => ({
    meta,
    chatId: 'chat-attachments',
    pending: false,
    bytes: null,
  }));

  return { chats, messages, attachments, models, downloads, memory };
}

function memoryItem(
  id: Id,
  text: string,
  source: MemoryItem['source'],
  at: number,
  chatId: Id | null = null,
  messageId: Id | null = null,
): MemoryItem {
  return { id, text, source, chatId, messageId, createdAt: at, updatedAt: at };
}

export const REASONING_PLANS = [
  'The user is asking for practical help. Answer the question directly, then give one or two concrete steps.',
  'They want a clear plan. Start with the main point, keep it short, and offer to go further.',
];

export const REPLIES = [
  'Here is a simple way to approach it.\n\n1. **Start with the basics.** Get the one thing that matters most right first.\n2. **Keep notes.** Write down what you tried, so you can compare.\n3. **Review after a week** and adjust.\n\nIf you tell me a bit more about your situation, I can make this more specific.',
  'Short answer: yes, and it is easier than it looks.\n\nThe main thing is to take it one step at a time. For example, in TypeScript you might write:\n\n```ts\nconst steps = ["measure", "plan", "do", "check"];\nfor (const step of steps) console.log(step);\n```\n\nThen check the result before moving on.',
  'There are two common options:\n\n- **The quick one**, which works for most people.\n- **The thorough one**, which takes longer but lasts.\n\nI would start with the quick one and only switch if it does not hold up.',
];

export const LONG_REPLY = `Let me go through it properly.

## Overview

A good plan has three parts: what you have, what you want, and the steps in between.

| Option | Time | Cost | Effort |
|---|--:|--:|---|
| Do it yourself | 2 days | £40 | medium |
| Hire someone | 1 day | £250 | low |
| Leave it | — | £0 | none |

## The numbers

If each step takes $t_i$ minutes, the total is $T = \\sum_{i=1}^{n} t_i$. With five steps of about 20 minutes:

$$
T \\approx 5 \\times 20 = 100 \\text{ minutes}
$$

## A small script

\`\`\`python
steps = {"prepare": 20, "cook": 35, "rest": 10}
print(sum(steps.values()), "minutes in total")
\`\`\`

That is the whole thing. Start with the cheapest option and see how far it gets you.`;
