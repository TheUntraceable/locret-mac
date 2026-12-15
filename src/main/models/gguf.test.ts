import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ggufBytes } from '../test/fake-hf';
import { tempDirs } from '../test/helpers';
import { readGgufSummary, templateSupportsReasoning } from './gguf';

const tempDir = tempDirs();

describe('readGgufSummary', () => {
  it('reads name, architecture, context and template, skipping a large vocabulary array', () => {
    const path = join(tempDir(), 'chat.gguf');
    writeFileSync(
      path,
      ggufBytes(
        {
          'general.architecture': 'qwen35',
          'general.name': 'Qwen3.5 0.8B',
          'qwen35.context_length': 262_144,
          'tokenizer.ggml.tokens': { array: Array.from({ length: 300_000 }, (_, i) => `tok${i}`) },
          'tokenizer.chat_template': '{% if enable_thinking %}<think>{% endif %}',
        },
        4096,
      ),
    );
    expect(readGgufSummary(path)).toEqual({
      name: 'Qwen3.5 0.8B',
      architecture: 'qwen35',
      contextLength: 262_144,
      isEmbedding: false,
      isProjector: false,
      projectorInputs: { vision: false, audio: false },
      isAdapter: false,
      chatTemplate: '{% if enable_thinking %}<think>{% endif %}',
    });
  });

  it('recognises embedding models by their pooling type, projectors by architecture and adapters by type', () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'e.gguf'),
      ggufBytes({ 'general.architecture': 'gemma-embedding2', 'gemma-embedding2.pooling_type': { u32: 1 } }),
    );
    writeFileSync(join(dir, 'p.gguf'), ggufBytes({ 'general.architecture': 'clip', 'general.type': 'mmproj' }));
    expect(readGgufSummary(join(dir, 'e.gguf'))).toMatchObject({ isEmbedding: true, contextLength: null });
    expect(readGgufSummary(join(dir, 'p.gguf'))).toMatchObject({ isProjector: true, isEmbedding: false });
    // Projectors from before audio say nothing of what they encode and are for images; newer ones say.
    expect(readGgufSummary(join(dir, 'p.gguf')).projectorInputs).toEqual({ vision: true, audio: false });
    const projector = (flags: Record<string, boolean>) => {
      writeFileSync(join(dir, 'm.gguf'), ggufBytes({ 'general.architecture': 'clip', ...flags }));
      return readGgufSummary(join(dir, 'm.gguf')).projectorInputs;
    };
    expect(projector({ 'clip.has_audio_encoder': true })).toEqual({ vision: false, audio: true });
    expect(projector({ 'clip.has_vision_encoder': true, 'clip.has_audio_encoder': true })).toEqual({
      vision: true,
      audio: true,
    });
    expect(projector({ 'clip.has_vision_encoder': true, 'clip.has_audio_encoder': false })).toEqual({
      vision: true,
      audio: false,
    });
    writeFileSync(join(dir, 'a.gguf'), ggufBytes({ 'general.architecture': 'qwen35', 'general.type': 'adapter' }));
    expect(readGgufSummary(join(dir, 'a.gguf'))).toMatchObject({ isAdapter: true, isProjector: false });
  });

  it('rejects files that are not GGUF or are cut short', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'html.gguf'), '<html>Access denied</html>');
    writeFileSync(join(dir, 'short.gguf'), ggufBytes({ 'general.name': 'x'.repeat(100) }).subarray(0, 40));
    expect(() => readGgufSummary(join(dir, 'html.gguf'))).toThrow(/Not a GGUF/);
    expect(() => readGgufSummary(join(dir, 'short.gguf'))).toThrow(/truncated/);
  });
});

describe('templateSupportsReasoning', () => {
  it('spots thinking templates', () => {
    expect(templateSupportsReasoning('{{ "<think>" }}')).toBe(true);
    expect(templateSupportsReasoning('{% if message.reasoning_content %}')).toBe(true);
    expect(templateSupportsReasoning('<|start_header_id|>{{ role }}')).toBe(false);
    expect(templateSupportsReasoning(null)).toBe(false);
  });
});
