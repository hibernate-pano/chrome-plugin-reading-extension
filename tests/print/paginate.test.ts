import { describe, it, expect } from 'vitest';

import {
  coveringCellOwner,
  paginate,
  PAGE_CONTENT_HEIGHT_PX,
  type BreakCandidate,
  type RowspanCell,
} from '../../src/print/paginate';

/** A breakable candidate at `offset`. */
function at(offset: number): BreakCandidate {
  return { offset, breakable: true };
}

/** A candidate the policy forbids — e.g. a break that would orphan a heading. */
function blocked(offset: number): BreakCandidate {
  return { offset, breakable: false };
}

/** Breakable candidates every `step` px, up to `length`. */
function even(step: number, length: number): BreakCandidate[] {
  const out: BreakCandidate[] = [];
  for (let o = step; o < length; o += step) out.push(at(o));
  return out;
}

const H = 1000;

/** Every paginator result must contain strictly increasing page starts. */
function assertStrictlyIncreasing(starts: readonly number[], testCase: string): void {
  for (let i = 1; i < starts.length; i += 1) {
    const previous = starts[i - 1] as number;
    const current = starts[i] as number;
    if (current <= previous) {
      throw new Error(
        `${testCase}: starts[${i}] must exceed starts[${i - 1}]; previous=${previous}, current=${current}`
      );
    }
  }
}

describe('coveringCellOwner', () => {
  it('snaps when the limit is inside the cell, including a zero-height covered row', () => {
    // The row's own height is irrelevant: this cell interval comes from the
    // owning-row top through the cell's border-box bottom.
    const cells: RowspanCell[] = [{ top: 200, bottom: 500, ownerTop: 200 }];
    expect(coveringCellOwner(cells, 300)).toBe(200);
  });

  it('does not snap after the cell ends or before it begins', () => {
    const cells: RowspanCell[] = [{ top: 200, bottom: 500, ownerTop: 200 }];
    expect(coveringCellOwner(cells, 1000)).toBeUndefined();
    expect(coveringCellOwner(cells, 100)).toBeUndefined();
  });

  it('uses an open interval at the bottom edge', () => {
    const cells: RowspanCell[] = [{ top: 200, bottom: 500, ownerTop: 200 }];
    expect(coveringCellOwner(cells, 500)).toBeUndefined();
    expect(coveringCellOwner(cells, 499.99)).toBe(200);
  });

  it('uses an open interval at the top edge', () => {
    // A page start on the cell's top is the legal cut: the cell begins the new
    // page. Only a start strictly below the top needs to snap.
    const cells: RowspanCell[] = [{ top: 200, bottom: 500, ownerTop: 200 }];
    expect(coveringCellOwner(cells, 200)).toBeUndefined();
    expect(coveringCellOwner(cells, 200.01)).toBe(200);
  });

  it('chooses the highest owner when cells overlap', () => {
    const cells: RowspanCell[] = [
      { top: 200, bottom: 600, ownerTop: 200 },
      { top: 300, bottom: 600, ownerTop: 300 },
    ];
    expect(coveringCellOwner(cells, 400)).toBe(200);
  });
});

/**
 * The page-advance guard, pinned by output rather than by its value.
 *
 * Removing `MIN_PAGE_ADVANCE_PX` from `paginate` does not change the constant's
 * value or type; it changes what the paginator emits. These cases state that
 * difference in numbers so the guard cannot be deleted, or widened into "any
 * positive advance", without a test going red.
 */
describe('page advance guard', () => {
  it('does not start a page 0.2px after the previous one', () => {
    // MEASURED, both directions. Current guard: [0, 1000, 1500, 2500].
    // Guard replaced by `> pageStart`: [0, 0.2, 1000.2, 1500, 2500] — a
    // 0.2px first sheet and content from 0.2..1000.2 reprinted on the next.
    const candidates: BreakCandidate[] = [
      { offset: 0, breakable: true },
      { offset: 0.2, breakable: true },
      { offset: 600, breakable: false },
      { offset: 1500, breakable: true },
    ];
    const starts = paginate(candidates, H, 3000);
    expect(starts).toEqual([0, 1000, 1500, 2500]);
    // The first sheet would be 0.2px tall without the guard; it must be a real
    // page instead.
    expect((starts[1] as number) - (starts[0] as number)).toBeGreaterThan(1);
    assertStrictlyIncreasing(starts, 'sub-pixel candidate is not a page start');
  });

  it('does not snap to a rowspan owner 0.2px after the page start', () => {
    // Same guard on the rowspan snap. Current: [0, 1000, 2000]. Without it:
    // [0, 0.2, 1000.2, 2000.2] — zero-height first page and reprinted content.
    const candidates: BreakCandidate[] = [
      { offset: 0, breakable: true },
      {
        offset: 500,
        breakable: false,
        rowspanCells: [{ top: 0.2, bottom: 2000, ownerTop: 0.2 }],
      },
    ];
    const starts = paginate(candidates, H, 3000);
    expect(starts).toEqual([0, 1000, 2000]);
    expect((starts[1] as number) - (starts[0] as number)).toBeGreaterThan(1);
    assertStrictlyIncreasing(starts, 'snap target must advance the page');
  });
});

describe('assertStrictlyIncreasing', () => {
  it('reports the index and both values for a non-increasing pair', () => {
    expect(() => assertStrictlyIncreasing([0, 10, 10], 'counterexample')).toThrow(
      'counterexample: starts[2] must exceed starts[1]; previous=10, current=10'
    );
  });
});

describe('paginate', () => {
  it('produces a single page when the content fits', () => {
    // Content 500 tall, page holds 1000. There is nothing to place.
    const starts = paginate(even(100, 500), H, 500);
    assertStrictlyIncreasing(starts, 'produces a single page when the content fits');
    expect(starts).toEqual([0]);
  });

  it('produces a single page when there are no candidates at all', () => {
    const starts = paginate([], H, 400);
    assertStrictlyIncreasing(starts, 'produces a single page when there are no candidates');
    expect(starts).toEqual([0]);
  });

  it('always starts the document at offset 0', () => {
    const starts = paginate([], H, 0);
    assertStrictlyIncreasing(starts, 'always starts the document at offset 0');
    expect(starts).toEqual([0]);
  });

  it('breaks at the last candidate that fits, not at the page limit', () => {
    // Content runs to 2500, so the loop keeps going past 1000. Each break takes
    // the furthest legal candidate at or before the limit.
    const starts = paginate(even(100, 2500), H, 2500);
    assertStrictlyIncreasing(starts, 'breaks at the last candidate that fits');
    expect(starts).toEqual([0, 1000, 2000]);
  });

  it('skips candidates the policy forbids', () => {
    // 900 is the nearest opportunity but is blocked, so the break falls back
    // to 800. Content continues past it, so this is a genuine second page.
    const starts = paginate([at(400), at(800), blocked(900), at(1500)], H, 1800);
    assertStrictlyIncreasing(starts, 'skips candidates the policy forbids');
    expect(starts).toEqual([0, 800]);
  });

  it('uses a later breakable candidate when a closer one is blocked', () => {
    const starts = paginate([blocked(600), at(700), at(900), at(1500)], H, 1800);
    assertStrictlyIncreasing(starts, 'uses a later breakable candidate');
    expect(starts).toEqual([0, 900]);
  });

  it('cuts at the page limit when nothing is breakable', () => {
    // A single atomic block three pages tall offers nowhere legal to break. The
    // content still has to appear, so the engine cuts at the limit rather than
    // stopping — which is the case that used to drop the tail silently.
    const starts = paginate([blocked(2500)], H, 2500);
    assertStrictlyIncreasing(starts, 'cuts at the page limit when nothing is breakable');
    expect(starts).toEqual([0, 1000, 2000]);
  });

  it('skips past forbidden candidates when forced to cut', () => {
    // The forced branch also has to move the scan cursor, or every later page
    // would re-examine the same forbidden candidates from the start.
    const starts = paginate([blocked(400), blocked(800), blocked(1200)], H, 3000);
    assertStrictlyIncreasing(starts, 'skips past forbidden candidates when forced to cut');
    expect(starts).toEqual([0, 1000, 2000]);
  });

  it('covers content that ends beyond the last candidate', () => {
    // Candidates stop at 1200 but the document is 2600 tall. Pages must keep
    // being emitted until the height is covered, or the last 1400px vanish.
    const starts = paginate(even(100, 1200), H, 2600);
    assertStrictlyIncreasing(starts, 'covers content beyond the last candidate');
    expect(starts[starts.length - 1]).toBeGreaterThanOrEqual(2600 - H);
  });

  it('never starts a page past the content it has to cover', () => {
    const starts = paginate(even(37, 4000), H, 4000);
    assertStrictlyIncreasing(starts, 'never starts past content');
    for (const start of starts) expect(start).toBeLessThan(4000);
  });

  it('produces pages in ascending order with no duplicates', () => {
    const starts = paginate(even(37, 4000), 900, 4000);
    assertStrictlyIncreasing(starts, 'produces pages in ascending order');
    expect(starts.length).toBeGreaterThan(2);
    for (let i = 1; i < starts.length; i += 1) {
      expect(starts[i]).toBeGreaterThan(starts[i - 1] as number);
    }
  });

  it('emits a page whenever the content does not fit in the last one', () => {
    // The invariant the old tests missed: a document is only finished when the
    // final page's height covers the rest of it.
    for (const height of [100, 999, 1000, 1001, 2500, 7300]) {
      const starts = paginate(even(50, height), H, height);
      assertStrictlyIncreasing(starts, `emits enough pages for content height ${height}`);
      const last = starts[starts.length - 1] as number;
      expect(last + H, `content ${height} tall`).toBeGreaterThanOrEqual(height);
    }
  });

  it('does not emit a zero-height page', () => {
    const starts = paginate([at(500), at(500.2), at(600), at(1500)], H, 1800);
    assertStrictlyIncreasing(starts, 'does not emit a zero-height page');
    for (let i = 1; i < starts.length; i += 1) {
      expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThan(0.5);
    }
  });

  it('terminates on a pathological candidate list', () => {
    const many: BreakCandidate[] = [];
    for (let i = 1; i <= 50000; i += 1) many.push(at(i));
    const starts = paginate(many, 10, 50000);
    assertStrictlyIncreasing(starts, 'terminates on a pathological candidate list');
    expect(starts.length).toBeLessThanOrEqual(2001);
  });

  it('moves a limit inside a rowspan cell up to the owning row', () => {
    // The cell interval is [200, 1300), owner 200. The first page has no
    // breakable candidate before its 1000px limit, so the fallback is entered;
    // the limit lies inside the cell and must snap to 200.
    const candidates: BreakCandidate[] = [
      { offset: 0, breakable: true },
      { offset: 200, breakable: false, rowspanCells: [{ top: 200, bottom: 1300, ownerTop: 200 }] },
      { offset: 700, breakable: false, coveredByRowspan: true, rowspanCells: [{ top: 200, bottom: 1300, ownerTop: 200 }] },
      { offset: 1100, breakable: false, coveredByRowspan: true, rowspanCells: [{ top: 200, bottom: 1300, ownerTop: 200 }] },
      { offset: 1500, breakable: true },
    ];
    const starts = paginate(candidates, H, 3000);
    expect(starts[1]).toBe(200);
    assertStrictlyIncreasing(starts, 'snaps a limit inside a cell');
  });

  it('does not snap when the rowspan cell ended before the limit', () => {
    // Upstream counterexample: owner 200, cell [200,500], limit 1000. A naive
    // "covered row was seen" check snaps back to 200 and fills only 20% of the
    // page, reprinting 200..1000 on the next sheet.
    const cell: RowspanCell = { top: 200, bottom: 500, ownerTop: 200 };
    const candidates: BreakCandidate[] = [
      { offset: 0, breakable: false },
      { offset: 100, breakable: false },
      { offset: 200, breakable: false, rowspanCells: [cell] },
      { offset: 300, breakable: false, coveredByRowspan: true, rowspanCells: [cell] },
      { offset: 400, breakable: false, coveredByRowspan: true, rowspanCells: [cell] },
      { offset: 500, breakable: false },
      { offset: 600, breakable: false },
      { offset: 700, breakable: false },
      { offset: 800, breakable: false },
      { offset: 1200, breakable: true },
    ];
    const starts = paginate(candidates, H, 5000);
    expect(starts[1]).not.toBe(200);
    expect(starts[1]).toBe(1000);
    // The first page stays full. This rejects turning snapping off entirely.
    expect((starts[1] as number) - (starts[0] as number)).toBeGreaterThanOrEqual(H - 200);
    assertStrictlyIncreasing(starts, 'cell ended before the limit');
  });

  it('returns a single page for a non-positive page height', () => {
    const starts = paginate(even(10, 100), 0, 5000);
    assertStrictlyIncreasing(starts, 'returns one page for non-positive page height');
    expect(starts).toEqual([0]);
  });

  it('does not loop when the content height is enormous', () => {
    // Guard against a runaway driven purely by the height term.
    const starts = paginate(even(100, 1000), H, 10_000_000);
    assertStrictlyIncreasing(starts, 'does not loop for enormous content height');
    expect(starts.length).toBeLessThanOrEqual(2001);
  });
});

describe('PAGE_CONTENT_HEIGHT_PX', () => {
  it('is A4 minus the vertical margins, at 96dpi', () => {
    // 297 - 20 * 2 = 257mm; 257 * 96 / 25.4 = 971.34px.
    expect(PAGE_CONTENT_HEIGHT_PX).toBeCloseTo(971.34, 1);
  });
});
