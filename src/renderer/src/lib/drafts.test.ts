import { describe, expect, test } from 'vitest';
import type { AttachmentMeta } from '../../../shared/types';
import { createDrafts, NEW_CHAT_DRAFT } from './drafts';

const file = (id: string): AttachmentMeta => ({
  id,
  kind: 'image',
  name: `${id}.png`,
  mimeType: 'image/png',
  sizeBytes: 10,
  extractedChars: null,
  pageCount: null,
  durationMs: null,
  createdAt: 0,
});

describe('drafts', () => {
  test('each chat keeps its own draft across switching', () => {
    const drafts = createDrafts();
    drafts.setText('a', 'half a thought');
    drafts.setText('b', 'something else');
    expect(drafts.get('a').text).toBe('half a thought');
    expect(drafts.get('b').text).toBe('something else');
    expect(drafts.get('c')).toEqual({ text: '', attachments: [] });
  });

  test('attachments are kept with the text and can be removed one by one', () => {
    const drafts = createDrafts();
    drafts.setText('a', 'see these');
    drafts.addAttachments('a', [file('x'), file('y')]);
    drafts.removeAttachment('a', 'x');
    expect(drafts.get('a')).toEqual({ text: 'see these', attachments: [file('y')] });
  });

  test('setting text keeps attachments already added', () => {
    const drafts = createDrafts();
    drafts.addAttachments('a', [file('x')]);
    drafts.setText('a', 'now with words');
    expect(drafts.get('a').attachments).toEqual([file('x')]);
  });

  test('clearing after a send empties only that chat', () => {
    const drafts = createDrafts();
    drafts.setText('a', 'sent');
    drafts.setText('b', 'kept');
    drafts.clear('a');
    expect(drafts.get('a').text).toBe('');
    expect(drafts.get('b').text).toBe('kept');
  });

  test("a new chat's draft moves to the chat once it exists", () => {
    const drafts = createDrafts();
    drafts.setText(NEW_CHAT_DRAFT, 'first message');
    drafts.addAttachments(NEW_CHAT_DRAFT, [file('x')]);
    drafts.move(NEW_CHAT_DRAFT, 'chat-1');
    expect(drafts.get('chat-1')).toEqual({ text: 'first message', attachments: [file('x')] });
    expect(drafts.get(NEW_CHAT_DRAFT).text).toBe('');
  });

  test('the empty draft every chat without one shares cannot be changed through', () => {
    const drafts = createDrafts();
    expect(() => drafts.get('a').attachments.push(file('leak'))).toThrow();
    expect(drafts.get('b').attachments).toEqual([]);
  });

  test('reads return the same object until that draft changes, and changes notify', () => {
    const drafts = createDrafts();
    let notified = 0;
    drafts.subscribe(() => notified++);
    drafts.setText('a', 'x');
    const first = drafts.get('a');
    expect(drafts.get('a')).toBe(first);
    drafts.setText('b', 'y');
    expect(drafts.get('a')).toBe(first);
    drafts.setText('a', 'xy');
    expect(drafts.get('a')).not.toBe(first);
    expect(notified).toBe(3);
  });
});
