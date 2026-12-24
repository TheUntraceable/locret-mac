/** Between the letters of a tag: spaces, controls, combining marks and characters that show as nothing. */
const GAP = String.raw`[\s\p{Cc}\p{Cf}\p{DI}\p{M}\u2800]*`;
const spaced = (word: string) =>
  // Each letter as typed or fullwidth; the pattern ignores case.
  Array.from(word, (letter) => `[${letter}${String.fromCharCode(letter.charCodeAt(0) + 0xfee0)}]`).join(GAP);
const tag = (...words: string[]) => words.map(spaced).join(String.raw`[\s\p{Cc}\p{Cf}\p{DI}\p{M}\u2800_＿-]*`);
/** The bracket of a tag that opens or closes one of the prompt's own fences, however it is spaced or disguised. */
const FENCE_TAG = new RegExp(
  String.raw`[<＜﹤〈⟨](?=[\s\p{Cc}\p{Cf}\p{DI}\p{M}\u2800/／\\⁄∕]*(?:${tag('web', 'results')}|${tag('recalled', 'context')}))`,
  'giu',
);

/**
 * What chat templates write between turns, by family. Exact spellings only, as a tokenizer reads them, so that code
 * (`a <| b`, `Array<S>`, `x |> f`) and HTML come through as they are, bar the few tags that are also tokens (`<s>`).
 */
const ANGLE_MARKER = new RegExp(
  [
    // ChatML, Llama 3 and 4, Phi, Harmony, Cohere, Granite, Kimi; Gemma 4's `<|turn>`; DeepSeek's `<｜User｜>`.
    String.raw`<[|｜][^\s<>]{1,64}>`,
    // Gemma 4's `<turn|>`.
    String.raw`<[^\s<>|｜]{1,64}[|｜]>`,
    String.raw`<\/?(?:s|bos|eos|pad|unk|sep|sop|eop|eod|eoa|eoh|eom|eot|think|thinking|tool|tools)>`,
    // Gemma's `<start_of_turn>`; the tool calls of Qwen, Hermes and GLM, which are tokens even in plain text.
    String.raw`<\/?(?:start|end|begin)_(?:of_)?[a-z_]{1,40}>`,
    String.raw`<\/?(?:tool|function|arg|image|tts)_[a-z_]{1,40}>`,
    String.raw`<(?:function|parameter)=[^\s<>]{1,64}>`,
    String.raw`<\/?[a-z]{1,16}:(?:think|bos|eos|tool_[a-z]{1,20}|function_calls|invoke|parameter)>`,
    String.raw`<(?:unused|extra_id_|SPECIAL_|reserved_)[\w]{1,40}>`,
    // Where llama-server puts an image or a recording.
    String.raw`<__[^\s<>]{1,60}__>`,
    String.raw`<<\/?SYS>>`,
  ].join('|'),
  'g',
);
const SQUARE_MARKER = new RegExp(
  [
    // Mistral and Llama 2.
    String.raw`\[\/?(?:INST|SYSTEM_PROMPT|AVAILABLE_TOOLS|TOOL_CALLS|TOOL_RESULTS|TOOL_CONTENT|MODEL_SETTINGS|ARGS|CALL_ID|THINK|IMG|IMG_BREAK|IMG_END|AUDIO|BEGIN_AUDIO|BOS|EOS|EOT|PAD|UNK|[gs]?MASK)\]`,
    // EXAONE, then MiniMax.
    String.raw`\[\|[A-Za-z_]{1,40}\|\]`,
    String.raw`\]~!?b[[\]]|\[e~\[`,
  ].join('|'),
  'g',
);

/**
 * Text from outside the conversation (a web page, a file, a snippet of another chat) as the model may read it: it
 * cannot close the fence it is shown in, open another, or pass for the start of a turn, a tool call or thinking.
 * Only the first bracket changes (`<` to `‹`, `[` to `［`), so it reads as it was written.
 *
 * llama-server also reads control tokens in content as plain text (`--no-chat-input-special`). That leaves the ones a
 * vocabulary lists as ordinary words, `<think>` and `<tool_call>` among them, which it always turns into tokens.
 */
export function untrusted(text: string): string {
  return text
    .replace(FENCE_TAG, '‹')
    .replace(ANGLE_MARKER, (marker) => `‹${marker.slice(1)}`)
    .replace(SQUARE_MARKER, (marker) => `${marker[0] === '[' ? '［' : '］'}${marker.slice(1)}`);
}
