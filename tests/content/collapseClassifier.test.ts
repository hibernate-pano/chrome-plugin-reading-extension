import { describe, expect, it } from 'vitest';
import { classifyMissingBlock, measureUnknownLimit } from '../../scripts/classify-collapse-evidence.mjs';

const visibleStyle = {
  display: 'block',
  maxHeight: 'none',
  overflow: 'visible',
  height: '24px',
  visibility: 'visible',
  position: 'static',
  contentVisibility: 'visible',
};

describe('collapse evidence classifier', () => {
  it('classifies a closed collapsible paragraph as collapsed', () => {
    const result = classifyMissingBlock(
      { id: 'folded-p', tag: 'p' },
      [
        { tag: 'p', style: visibleStyle },
        {
          tag: 'div',
          classes: ['hidden-content', 'mw-collapsible-content'],
          hiddenAttribute: true,
          style: {
            display: 'block',
            maxHeight: 'none',
            overflow: 'hidden',
            height: '0px',
            visibility: 'visible',
            position: 'absolute',
            contentVisibility: 'hidden',
          },
        },
        {
          tag: 'div',
          classes: ['hidden-begin', 'mw-collapsible', 'mw-collapsed'],
          style: visibleStyle,
          toggle: { ariaExpanded: 'false' },
        },
      ]
    );

    expect(result.bucket).toBe('collapsed');
  });

  it('keeps a visible title outside hidden-content non-collapsed inside a closed widget', () => {
    const result = classifyMissingBlock(
      { id: 'visible-title', tag: 'div' },
      [
        { tag: 'div', classes: ['hidden-title'], style: visibleStyle },
        {
          tag: 'div',
          classes: ['hidden-begin', 'mw-collapsible', 'mw-collapsed'],
          style: visibleStyle,
          toggle: { ariaExpanded: 'false' },
        },
      ]
    );

    expect(result.bucket).toBe('non-collapsed');
  });

  it('classifies a complete non-collapsed paragraph as a real defect', () => {
    const result = classifyMissingBlock(
      { id: 'visible-p', tag: 'p' },
      [
        { tag: 'p', style: visibleStyle },
        { tag: 'section', classes: [], style: visibleStyle },
        { tag: 'body', classes: ['mediawiki'], style: visibleStyle },
      ]
    );

    expect(result.bucket).toBe('non-collapsed');
  });

  it('keeps missing computed-style evidence unclassified', () => {
    expect(classifyMissingBlock({ id: 'unknown-p', tag: 'p' }, null).bucket).toBe('unknown');
  });

  it('marks an unknown bucket over either fixed limit inconclusive', () => {
    expect(measureUnknownLimit({ blocks: 3, chars: 0 }, { blocks: 57, chars: 3314 }).inconclusive)
      .toBe(true);
    expect(measureUnknownLimit({ blocks: 1, chars: 200 }, { blocks: 57, chars: 3314 }).inconclusive)
      .toBe(true);
  });
});
