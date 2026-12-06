import { describe, it, expect } from 'vitest';

/**
 * Rowspan hit detection — a pure geometry predicate.
 *
 * **This layer does not involve layout; the geometry is supplied by the
 * caller.** Nothing here creates a DOM, calls `getBoundingClientRect`, or runs
 * `paginate`. It answers one question about two numbers: does a page start fall
 * inside a `rowspan` cell's vertical range?
 *
 * That separation is deliberate. jsdom has no layout engine, so a test that
 * measured real elements here would read 0 for every box and pass without
 * checking anything — the same false green as `canMeasureLayout()` returning
 * false and `measureDocument` reporting an empty layout. The measured geometry
 * lives in `paginate.measure.test.ts` (with a stubbed layout) and in the
 * browser reading recorded on the PR; this file pins the arithmetic those two
 * are interpreted with, and the frozen baseline they were checked against.
 *
 * ## Why the range is open, and why 0.5
 *
 * A page start exactly on a cell's top is legal: that is the cell starting a
 * fresh page, which is the whole point of the fix. A start exactly on its
 * bottom is legal too: the cell ended. Only a start strictly inside the range
 * cuts the cell.
 *
 * The 0.5px inset is float tolerance, not a business rule. Production has the
 * same half-pixel magnitude in `MIN_PAGE_ADVANCE_PX`, but for a different job —
 * refusing to emit a page that starts on top of the previous one — so the two
 * constants are kept separate: they would have to move for different reasons.
 * Without the inset here, a start 1e-13 inside the box would be reported as a
 * cut — a false positive no reader could see.
 */

/** Half a CSS pixel of float tolerance. See the note above. */
const TOLERANCE = 0.5;

interface CellRange {
  /** Top of the cell's border box, in CSS px from the document top. */
  top: number;
  /** Bottom of the cell's border box, in CSS px from the document top. */
  bottom: number;
}

/**
 * Whether a page start falls strictly inside a cell's vertical range.
 *
 * Open on both ends, inset by half a pixel. A start at or outside `top` /
 * `bottom` leaves the cell whole.
 */
function pageStartCutsCell(pageStart: number, cell: CellRange): boolean {
  return cell.top + TOLERANCE < pageStart && pageStart < cell.bottom - TOLERANCE;
}

/** Every (page start, cell) pair that would cut a cell. */
function findCuts(
  pageStarts: readonly number[],
  cells: readonly CellRange[]
): { pageStart: number; top: number; bottom: number }[] {
  const cuts: { pageStart: number; top: number; bottom: number }[] = [];
  for (const pageStart of pageStarts) {
    for (const cell of cells) {
      if (pageStartCutsCell(pageStart, cell)) {
        cuts.push({ pageStart, top: cell.top, bottom: cell.bottom });
      }
    }
  }
  return cuts;
}

describe('pageStartCutsCell', () => {
  const cell: CellRange = { top: 2785.52, bottom: 2967.39 };

  it('detects a page start strictly inside the cell', () => {
    // The frozen pre-fix reading: 2846.14 landed in the cell that spans
    // [2785.52, 2967.39] and the sheet clipped it.
    expect(pageStartCutsCell(2846.14, cell)).toBe(true);
  });

  it('does not report a page start outside the cell', () => {
    // Both sides. A predicate that always returned true would pass the
    // detection case above and fail here.
    expect(pageStartCutsCell(2000, cell)).toBe(false);
    expect(pageStartCutsCell(3500, cell)).toBe(false);
  });

  it('does not report a page start on the cell top', () => {
    // The cell starting a fresh page is the fix working, not a cut.
    expect(pageStartCutsCell(cell.top, cell)).toBe(false);
    expect(pageStartCutsCell(cell.top + TOLERANCE, cell)).toBe(false);
    expect(pageStartCutsCell(cell.top + TOLERANCE + 0.01, cell)).toBe(true);
  });

  it('does not report a page start on the cell bottom', () => {
    expect(pageStartCutsCell(cell.bottom, cell)).toBe(false);
    expect(pageStartCutsCell(cell.bottom - TOLERANCE, cell)).toBe(false);
    expect(pageStartCutsCell(cell.bottom - TOLERANCE - 0.01, cell)).toBe(true);
  });
});

describe('findCuts', () => {
  // Frozen baseline, Folio print.css context (11pt root, line-height 1.6,
  // .p-table 0.9em, 1.6mm/2.2mm cell padding, border-collapse): table
  // 2468.03px, document 4588.17px, page height 971.34px.
  const preFixStarts = [0, 949.921875, 1885.734375, 2846.140625, 3816.140625];
  const cells: CellRange[] = [
    { top: 2195.11, bottom: 2376.98 },
    { top: 2482.39, bottom: 2664.27 },
    { top: 2785.52, bottom: 2967.39 },
    { top: 3088.64, bottom: 3270.52 },
    { top: 3391.77, bottom: 3573.64 },
    { top: 3694.89, bottom: 3876.77 },
  ];

  it('finds the two cuts the unfixed build produced', () => {
    expect(findCuts(preFixStarts, cells)).toEqual([
      { pageStart: 2846.140625, top: 2785.52, bottom: 2967.39 },
      { pageStart: 3816.140625, top: 3694.89, bottom: 3876.77 },
    ]);
  });

  it('finds no cuts in the fixed build, whose starts are the owning row tops', () => {
    // Post-fix reading: both offending starts moved up to the row that owns the
    // cell, which is exactly the cell's top.
    const postFixStarts = [0, 949.921875, 1885.734375, 2785.515625, 3694.890625];
    expect(findCuts(postFixStarts, cells)).toEqual([]);
  });

  it('is not vacuous: an empty cell list and a single cell both behave', () => {
    expect(findCuts(preFixStarts, [])).toEqual([]);
    expect(findCuts([100], [{ top: 0, bottom: 200 }])).toHaveLength(1);
  });
});
