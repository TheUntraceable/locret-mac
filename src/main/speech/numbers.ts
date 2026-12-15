// The voice model was trained on words, and garbles digits. English only: the replies it is used for.

const ONES = (
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen ' +
  'sixteen seventeen eighteen nineteen'
).split(' ');
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion'];
const ORDINALS: Record<string, string> = {
  one: 'first',
  two: 'second',
  three: 'third',
  five: 'fifth',
  eight: 'eighth',
  nine: 'ninth',
  twelve: 'twelfth',
};
const CURRENCIES: Record<string, [one: string, many: string, part: string]> = {
  '£': ['pound', 'pounds', 'pence'],
  $: ['dollar', 'dollars', 'cents'],
  '€': ['euro', 'euros', 'cents'],
};
const UNITS: Record<string, [one: string, many: string]> = {
  km: ['kilometre', 'kilometres'],
  cm: ['centimetre', 'centimetres'],
  mm: ['millimetre', 'millimetres'],
  m: ['metre', 'metres'],
  kg: ['kilogram', 'kilograms'],
  g: ['gram', 'grams'],
  mg: ['milligram', 'milligrams'],
  ml: ['millilitre', 'millilitres'],
  KB: ['kilobyte', 'kilobytes'],
  MB: ['megabyte', 'megabytes'],
  GB: ['gigabyte', 'gigabytes'],
  TB: ['terabyte', 'terabytes'],
  ms: ['millisecond', 'milliseconds'],
  s: ['second', 'seconds'],
  mph: ['mile an hour', 'miles an hour'],
  '°C': ['degree Celsius', 'degrees Celsius'],
  '°F': ['degree Fahrenheit', 'degrees Fahrenheit'],
  '°': ['degree', 'degrees'],
  '%': ['per cent', 'per cent'],
};
const MONTH = 'January|February|March|April|May|June|July|August|September|October|November|December';

const digits = (text: string) => [...text].map((digit) => ONES[Number(digit)] ?? '').join(' ');

function belowThousand(value: number): string {
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  const small =
    rest < 20
      ? (ONES[rest] ?? '')
      : `${TENS[Math.floor(rest / 10)]}${rest % 10 === 0 ? '' : `-${ONES[rest % 10] ?? ''}`}`;
  if (hundreds === 0) return small;
  return `${ONES[hundreds]} hundred${rest === 0 ? '' : ` and ${small}`}`;
}

/** A whole number from its digits; one too long to have a name is read digit by digit. */
export function cardinal(text: string): string {
  const plain = text.replace(/,/g, '');
  if (plain.length > 15 || (plain.length > 1 && plain.startsWith('0'))) return digits(plain);
  let value = Number(plain);
  if (value === 0) return 'zero';
  const groups: string[] = [];
  for (let scale = 0; value > 0; scale++) {
    const group = value % 1000;
    value = Math.floor(value / 1000);
    if (group === 0) continue;
    const join = scale === 0 && group < 100 && value > 0 ? 'and ' : '';
    groups.unshift(`${join}${belowThousand(group)}${scale > 0 ? ` ${SCALES[scale]}` : ''}`);
  }
  return groups.join(' ');
}

function decimal(text: string): string {
  const [whole = '0', part] = text.split('.');
  return part ? `${cardinal(whole)} point ${digits(part)}` : cardinal(whole);
}

function ordinal(text: string): string {
  const words = cardinal(text);
  const last = /[a-z]+$/.exec(words)?.[0] ?? '';
  const turned = ORDINALS[last] ?? (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : `${last}th`);
  return words.slice(0, words.length - last.length) + turned;
}

/** 1984 as "nineteen eighty-four", 2026 as "twenty twenty-six", 2005 as "two thousand and five". */
function year(text: string): string {
  const first = Number(text.slice(0, 2));
  const second = Number(text.slice(2));
  if (first % 10 === 0 && second < 10) return cardinal(text);
  if (second === 0) return `${cardinal(String(first))} hundred`;
  return `${cardinal(String(first))} ${second < 10 ? `oh ${ONES[second]}` : cardinal(String(second))}`;
}

function time(hour: string, minute: string, half: string | undefined): string {
  const minutes = Number(minute);
  const said = minutes === 0 ? (half ? '' : " o'clock") : ` ${minutes < 10 ? `oh ${ONES[minutes]}` : cardinal(minute)}`;
  const hours = cardinal(String(Number(hour)));
  return `${hours}${said}${half ? ` ${half.toLowerCase().startsWith('a') ? 'a.m.' : 'p.m.'}` : ''}`;
}

const NUMBER = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;

const RULES: [RegExp, (...groups: string[]) => string][] = [
  [
    /\b([01]?\d|2[0-3]):([0-5]\d)(?:\s?([ap]\.?m\b\.?))?/gi,
    (_, hour = '', minute = '', half) => time(hour, minute, half),
  ],
  [
    new RegExp(`([£$€])(${NUMBER})(?:\\s?(k|m|bn|thousand|million|billion|trillion)\\b)?`, 'gi'),
    (_, sign = '', amount = '', scale) => {
      const [one, many, part] = CURRENCIES[sign] ?? ['', '', ''];
      if (scale) {
        const name = { k: 'thousand', m: 'million', bn: 'billion' }[scale.toLowerCase()] ?? scale.toLowerCase();
        return `${decimal(amount)} ${name} ${many}`;
      }
      const [whole = '0', pennies] = amount.split('.');
      const main = `${cardinal(whole)} ${whole === '1' ? one : many}`;
      if (!pennies || Number(pennies) === 0) return main;
      if (pennies.length !== 2) return `${decimal(amount)} ${many}`;
      const small = `${cardinal(String(Number(pennies)))} ${part}`;
      return whole === '0' ? small : `${main} and ${small}`;
    },
  ],
  // Versions and addresses: 2.0.1.
  [/\b\d+(?:\.\d+){2,}\b/g, (match = '') => match.split('.').map(cardinal).join(' point ')],
  [/\b(\d{1,3}(?:,\d{3})+|\d+)(?:st|nd|rd|th)\b/gi, (_, value = '') => ordinal(value)],
  [new RegExp(`\\b(\\d{1,2}) (?=(?:${MONTH})\\b)`, 'g'), (_, day = '') => `the ${ordinal(day)} of `],
  [
    new RegExp(`\\b(${MONTH}) (\\d{1,2})\\b(?![\\d:.]\\d)`, 'g'),
    (_, month = '', day = '') => `${month} the ${ordinal(day)}`,
  ],
  [
    /\b(1[1-9]|20)(\d)0s\b/g,
    (_, century = '', decade = '') => {
      const tens = decade === '0' ? 'hundreds' : `${(TENS[Number(decade)] ?? 'ten').replace(/y$/, '')}ies`;
      return `${cardinal(century)} ${decade === '1' ? 'tens' : tens}`;
    },
  ],
  [
    new RegExp(
      `(^|[^\\p{L}\\d.])([-−])?(${NUMBER})\\s?(km|cm|mm|kg|mg|ml|KB|MB|GB|TB|ms|mph|°C|°F|°|%|m|g|s)(?![\\p{L}\\d])`,
      'gu',
    ),
    (_, before = '', minus, amount = '', unit = '') =>
      `${before}${minus ? 'minus ' : ''}${decimal(amount)} ${UNITS[unit]?.[amount === '1' ? 0 : 1] ?? unit}`,
  ],
  [/(\d)\s?[-–]\s?(?=\d)/g, (_, left = '') => `${left} to `],
  [/(\d)\s?[×x]\s?(?=\d)/g, (_, left = '') => `${left} by `],
  [/(\d)\s\+\s(?=\d)/g, (_, left = '') => `${left} plus `],
  // A bare four-figure number in this range, with no comma, is nearly always a year.
  [/(?<![\d.,])(1[1-9]\d\d|20\d\d)(?![\d,]\d|\.\d|\d)/g, (_, value = '') => year(value)],
  [/(^|[\s(])[-−](?=\d)/g, (_, before = '') => `${before}minus `],
  [new RegExp(NUMBER, 'g'), (match = '') => ` ${decimal(match)} `],
];

export function numbersInWords(text: string): string {
  if (!/\d/.test(text)) return text;
  let words = text;
  for (const [pattern, replace] of RULES) {
    words = words.replace(pattern, (...match: unknown[]) => replace(...(match as string[])));
  }
  return words
    .replace(/ {2,}/g, ' ')
    .replace(/ (?=[,.!?;:)%])/g, '')
    .trim();
}
