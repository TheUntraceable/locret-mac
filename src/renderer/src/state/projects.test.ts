import { describe, expect, test } from 'vitest';
import type { Project } from '../../../shared/types';
import { placeProject } from './projects';

const project = (id: string, name: string, createdAt = 0): Project => ({
  id,
  name,
  instructions: '',
  chatCount: 0,
  createdAt,
  updatedAt: 0,
});

describe('placeProject', () => {
  const items = [project('b', 'Garden'), project('c', 'lisbon trip')];

  test('a new project takes its place by name, ignoring case, as main lists them', () => {
    expect(placeProject(items, 'a', project('a', 'Kitchen')).map((p) => p.id)).toEqual(['b', 'a', 'c']);
  });

  test('a renamed project moves to its new place', () => {
    expect(placeProject(items, 'b', project('b', 'Zebra')).map((p) => p.name)).toEqual(['lisbon trip', 'Zebra']);
  });

  test('a deleted project leaves the list', () => {
    expect(placeProject(items, 'b', null).map((p) => p.id)).toEqual(['c']);
  });
});
