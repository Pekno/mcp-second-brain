import { describe, expect, it } from 'vitest';
import { pickTopics, type TopicChoice } from '../src/topics.js';

const choices: TopicChoice[] = ['projects', 'projects/game', 'projects/game/art', 'house', 'cooking'].map((slug) => ({ slug, label: slug, routes_when: '' }));

describe('pickTopics', () => {
  it('keeps known slugs only, without duplicates, at most two', () => {
    expect(pickTopics(['`house`', 'nope', 'house', 'cooking', 'projects'], choices)).toEqual(['house', 'cooking']);
    expect(pickTopics('house', choices)).toEqual([]);
  });

  it('drops a topic when one of its own sub-topics is picked too, whatever the order', () => {
    expect(pickTopics(['projects', 'projects/game'], choices)).toEqual(['projects/game']);
    expect(pickTopics(['projects/game/art', 'projects', 'house'], choices)).toEqual(['projects/game/art', 'house']);
    expect(pickTopics(['projects/game', 'projects/game/art'], choices)).toEqual(['projects/game/art']);
  });

  it('keeps a broad topic picked alone', () => {
    expect(pickTopics(['projects', 'house'], choices)).toEqual(['projects', 'house']);
  });
});
