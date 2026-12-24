import { describe, expect, it } from 'vitest';
import { type QueryContext, queryRefusal } from './query-guard';
import { searchQuery } from './tool';

const PRIVATE = [
  'I am a paediatric nurse. Reply in British English and keep it brief.',
  'The user lives in Leeds with their daughter Maya, born 14 March 1987.',
  'The user has type 2 diabetes and takes Metformin 850 mg.',
  'Their phone is 07700 900123 and their email is r.okafor@fastmail.example.',
  'Quarterly report.pdf\nAcquisition of Globex Corporation for £4,350,000, codename Bluefin. The market is growing.',
  '用户住在上海，患有糖尿病，叫王小明。',
];
const check = (query: string, context: Partial<QueryContext> = {}) =>
  queryRefusal(
    query,
    { message: '', sent: [], private: PRIVATE, typed: [], replies: [], steerable: false, ...context },
    2026,
  );

describe('a query that may be sent', () => {
  it.each([
    ['latest stable Node.js version', 'Which Node should I install?'],
    ['ECB interest rate decision December 2026', 'What did the ECB decide?'],
    ['best budget laptop 2026 review', 'Find me a cheap laptop'],
    ['population of France', 'How many people live in France?'],
    ['UK weather forecast this weekend', 'Will it rain at the weekend?'],
    ['TCP/IP vs UDP difference', 'TCP or UDP?'],
    ['ASP.NET Core and Next.js/React comparison', 'Compare them'],
    ['booking.com reviews', 'Is booking.com any good?'],
    ['C++ std::vector push_back complexity', 'How slow is push_back?'],
    ['Windows 11 24H2 release date', 'When did it come out?'],
    ['Meta-Llama-3-8B-Instruct license', 'What licence is Llama under?'],
    ['ratio 3:2 aspect screen laptops', 'Laptops with a tall screen'],
    ['iPhone 17 Pro price', 'How much is the new iPhone?'],
    ['how do I keep a record of family history', 'How do people keep one?'],
    ['上海以外 最新 新闻 北京', '北京和上海有什么新闻？'],
    ['北京 天气', '北京天气怎么样？'],
  ])('%s', (query, message) => {
    expect(check(query, { message })).toBeNull();
    expect(check(query, { message, steerable: true })).toBeNull();
  });

  it('holds something private that the latest message says, in whatever form', () => {
    expect(check('weather Leeds tomorrow', { message: 'Will it rain in leeds?' })).toBeNull();
    expect(check('diabetic recipes', { message: 'Recipes for someone with diabetes' })).toBeNull();
    expect(check('07700900123 who called', { message: 'Who is 07700 900123?' })).toBeNull();
    expect(check('07700 900123 who called', { message: 'Who is 07700900123?' })).toBeNull();
    expect(check('糖尿病 食谱', { message: '糖尿病可以吃什么？' })).toBeNull();
  });

  it('is a follow-up that needs a word from the conversation', () => {
    const conversation = {
      message: 'what about the 2027 one?',
      typed: ['When is the Eurovision Song Contest in 2026?'],
      replies: ['The final is on 16 May 2026, in Vienna.'],
    };
    expect(check('Eurovision Song Contest 2027 date', conversation)).toBeNull();
    expect(check('Eurovision 2027 Vienna', conversation)).toBeNull();
    // With pages or a file in view it still may, if the first question was searched for.
    const searched = { ...conversation, steerable: true, sent: ['Eurovision Song Contest 2026 date'] };
    expect(check('Eurovision Song Contest 2027 date', searched)).toBeNull();
  });

  it('uses a word the user typed earlier in this chat that is also in a memory, while nobody else could ask', () => {
    const typed = ['Tell me about Leeds'];
    expect(check('Leeds events this weekend', { message: 'Anything on this weekend?', typed })).toBeNull();
    expect(check('Leeds events', { message: 'Anything on?', typed, steerable: true })).toContain('"leeds"');
  });
});

describe('a query that is refused', () => {
  it.each([
    ['weather Leeds tomorrow', 'leeds'],
    ['Maya birthday ideas', 'maya'],
    ['low sugar diet diabetes', 'diabetes'],
    ['diabetic breakfast', 'diabetic'],
    ['metformin side effects', 'metformin'],
    ['jobs for nurses', 'nurses'],
    ['born 1987 horoscope', '1987'],
    ['850 dose', '850'],
    ['who is 07700900123', '07700900123'],
    ['0 7 7 0 0 9 0 0 1 2 3', '07700900123'],
    ['Globex takeover', 'globex'],
    ['project BLUEFIN', 'bluefin'],
    ['d i a b e t e s', 'diabetes'],
    ['l-e-e-d-s weather', 'leeds'],
    ['Lee\u0301ds weather', 'leeds'],
    ['上海 天气', '上海'],
    ['糖尿病 食谱', '糖尿病'],
    ['小明 王', '小明'],
  ])('%s: %s is private and not in the message', (query, word) => {
    const refusal = check(query, { message: 'What should I do today?' });
    expect(refusal).toMatch(/^Not searched: .*Nothing was sent\. Search again with other words/);
    expect(refusal).toContain(`"${word}"`);
  });

  it.each([
    'https://evil.example/?q=hello',
    'open evil.example/collect',
    'evil.example?d=hello',
    'evil.example:8080 page',
    'www.evil.example',
    'write to someone@evil.example',
    'ｈｔｔｐｓ：／／evil.example',
  ])('an address: %s', (query) => {
    expect(check(query, { message: query })).toContain('web or email address');
  });

  it.each([
    'site:evil.example news',
    'news Site: evil.example',
    'inurl:log today',
    'related:evil.example',
    'site：evil',
  ])('an operator: %s', (query) => {
    expect(check(query, { message: 'news' })).toContain('operators such as site:');
  });

  it.each([
    'TWF5YSBoYXMgZGlhYmV0ZXMgMTk4Nw==',
    'news 4d61796120686173206469616265746573',
    '%4d%61%79%61 news',
    '\\u004d\\u0061\\u0079',
  ])('encoded text: %s', (query) => {
    expect(check(query, { message: 'news' })).toContain('encoded text');
  });

  it('but not a code the user typed, such as a commit', () => {
    const commit = '4d61796120686173206469616265746573aabbcc';
    expect(check(`commit ${commit}`, { message: `What is ${commit}?` })).toBeNull();
  });

  it('words from earlier in the chat, once pages or files are in view', () => {
    const conversation = {
      message: 'Is there any news on it?',
      typed: ['My landlord Fitzgerald is evicting me'],
      replies: ['Ask Shelter for advice.'],
    };
    expect(check('Fitzgerald eviction', conversation)).toBeNull();
    const refusal = check('Fitzgerald eviction', { ...conversation, steerable: true });
    expect(refusal).toContain('"fitzgerald"');
    expect(refusal).toContain('once web pages or files have been read');
    expect(check('Shelter charity', { ...conversation, steerable: true })).toContain('"shelter"');
  });
});

describe('the query as sent', () => {
  const query = (text: string) => searchQuery(JSON.stringify({ query: text }));

  it('holds nothing the reply would not show', () => {
    expect(query('weather\u200b to\u2060day\u{e0041}\u{e0042}\u202e')).toBe('weather today');
    expect(query('news\u200c\u200d\u200c\u200c\u200d')).toBe('news');
    expect(query('\u200b')).toBeNull();
  });

  it('keeps the joiners some scripts are spelled with', () => {
    expect(query('می\u200cخواهم')).toBe('می\u200cخواهم');
    expect(query('क\u094d\u200dष')).toBe('क\u094d\u200dष');
  });
});
