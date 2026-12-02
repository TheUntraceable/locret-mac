import { useId } from 'react';
import { Textarea } from './ui/controls';
import { Labelled } from './vault-import';

const ORDINALS = ['First', 'Second', 'Third', 'Fourth', 'Fifth'];

/** One field per share, named as main names them in its messages ("The second share: …"). */
export function ShareFields({
  values,
  onChange,
  rows = 4,
}: {
  values: string[];
  onChange: (values: string[]) => void;
  rows?: number;
}) {
  const id = useId();
  return values.map((value, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the fields are positions, and never reorder
    <Labelled key={index} label={`${ORDINALS[index] ?? `Share ${index + 1}`} share`} id={`${id}-${index}`}>
      <ShareInput
        id={`${id}-${index}`}
        value={value}
        rows={rows}
        autoFocus={index === 0}
        onChange={(next) => onChange(values.map((old, at) => (at === index ? next : old)))}
      />
    </Labelled>
  ));
}

export function ShareInput({
  id,
  value,
  onChange,
  rows = 4,
  autoFocus,
  invalid,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  autoFocus?: boolean;
  invalid?: boolean;
}) {
  return (
    <Textarea
      id={id}
      rows={rows}
      value={value}
      autoFocus={autoFocus}
      spellCheck={false}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      aria-invalid={invalid || undefined}
      placeholder="33 words, in order"
      className="font-mono text-xs leading-5"
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** A share's 33 words, numbered down three columns of eleven, as in the saved file. */
export function WordGrid({ words }: { words: string[] }) {
  return (
    <ol
      aria-label="Share words"
      className="grid grid-flow-col grid-rows-11 gap-x-4 gap-y-0.5 rounded-control border border-border-2 bg-field px-4 py-3 font-mono text-[13px] leading-5"
    >
      {words.map((word, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a word's position is what it is known by
        <li key={index} className="flex gap-2 whitespace-nowrap">
          <span className="w-5 text-right text-faint tabular-nums">{index + 1}</span>
          <span className="text-fg">{word}</span>
        </li>
      ))}
    </ol>
  );
}
