import { describe, it, expect } from 'vitest';

import { coveringCellOwner } from '../../src/print/paginate';

/**
 * The frozen rowspan baseline, evaluated with the production predicate.
 *
 * **This layer does not involve layout; the geometry is supplied by the
 * caller.** Nothing here creates a DOM, calls `getBoundingClientRect`, or runs
 * `paginate`. It answers one question: does `coveringCellOwner` report a cell
 * for these page starts?
 *
 * It calls the production function rather than re-implementing the range test.
 * An earlier version of this file defined its own `pageStartCutsCell` with a
 * half-pixel inset; production has no inset, so the two disagreed on a limit
 * 0.4px below a cell top — and replacing production's body with `return
 * undefined` still left this file green. A test that carries its own copy of
 * the rule checks nothing. Every assertion below therefore goes through
 * `coveringCellOwner`, and the hit count is the number of cells for which that
 * function returns an owner.
 *
 * The interval is open at both ends, with no tolerance: a page start exactly
 * on a cell's top is the legal cut (the cell begins the new page), and exactly
 * on its bottom is after the cell. Half a pixel below the top is *inside* the
 * cell, because the sheet clips with `overflow: hidden` and the cell's border
 * box would be visibly cut. `MIN_PAGE_ADVANCE_PX` is a different quantity: it
 * guards the pushed page starts against zero-height sheets, not cell hit
 * testing.
 */

interface CellRange {
  /** Top of the cell's border box, in CSS px from the document top. */
  top: number;
  /** Bottom of the cell's border box, in CSS px from the document top. */
  bottom: number;
  /** Owning row top; equals `top` for a cell that begins on its own row. */
  ownerTop: number;
}

/**
 * Every cell the production predicate reports for a page start.
 *
 * A wrapper over `coveringCellOwner`, not a second rule: it asks the predicate
 * about one cell at a time so the result can name which cells were hit.
 */
function hitCells(pageStart: number, cells: readonly CellRange[]): CellRange[] {
  return cells.filter((cell) => coveringCellOwner([cell], pageStart) !== undefined);
}

describe('coveringCellOwner on one cell', () => {
  const cell: CellRange = { top: 2785.52, bottom: 2967.39, ownerTop: 2785.52 };

  it('detects a page start strictly inside the cell', () => {
    // The frozen pre-fix reading: 2846.14 landed inside this cell and the sheet
    // clipped it.
    expect(coveringCellOwner([cell], 2846.14)).toBe(cell.ownerTop);
  });

  it('does not report a page start outside the cell', () => {
    // Both sides. A predicate that always returned an owner would pass the
    // detection case above and fail here.
    expect(coveringCellOwner([cell], 2000)).toBeUndefined();
    expect(coveringCellOwner([cell], 3500)).toBeUndefined();
  });

  it('does not report a page start on the cell top', () => {
    // The cell starting a fresh page is the fix working, not a cut.
    expect(coveringCellOwner([cell], cell.top)).toBeUndefined();
    // No tolerance: production has no inset, so a limit below the top is
    // inside the cell even by a fraction of a pixel.
    expect(coveringCellOwner([cell], cell.top + 0.01)).toBe(cell.ownerTop);
    expect(coveringCellOwner([cell], cell.top + 0.4)).toBe(cell.ownerTop);
  });

  it('does not report a page start on the cell bottom', () => {
    expect(coveringCellOwner([cell], cell.bottom)).toBeUndefined();
    expect(coveringCellOwner([cell], cell.bottom - 0.01)).toBe(cell.ownerTop);
  });
});

describe('frozen baseline', () => {
  // Folio print.css context (11pt root, line-height 1.6, .p-table 0.9em,
  // 1.6mm/2.2mm cell padding, border-collapse), Chrome for Testing 159:
  // table 2468.03px, document 4588.17px, page height 971.34px.
  //
  // Cell edges and page starts are the browser's exact sub-pixel values, as
  // written by docs/diagnostics/rowspan/*.json — not rounded for display.
  const preFixStarts = [0, 949.921875, 1885.734375, 2846.140625, 3816.140625];
  const postFixStarts = [0, 949.921875, 1885.734375, 2785.515625, 3694.890625];
  const cells: CellRange[] = [
    { top: 2195.109375, bottom: 2376.984375, ownerTop: 2195.109375 },
    { top: 2482.390625, bottom: 2664.265625, ownerTop: 2482.390625 },
    { top: 2785.515625, bottom: 2967.390625, ownerTop: 2785.515625 },
    { top: 3088.640625, bottom: 3270.515625, ownerTop: 3088.640625 },
    { top: 3391.765625, bottom: 3573.640625, ownerTop: 3391.765625 },
    { top: 3694.890625, bottom: 3876.765625, ownerTop: 3694.890625 },
  ];

  it('finds exactly the two cuts the unfixed build produced', () => {
    const hits = preFixStarts.flatMap((pageStart) =>
      hitCells(pageStart, cells).map((cell) => ({ pageStart, top: cell.top, bottom: cell.bottom }))
    );
    expect(hits).toEqual([
      { pageStart: 2846.140625, top: 2785.515625, bottom: 2967.390625 },
      { pageStart: 3816.140625, top: 3694.890625, bottom: 3876.765625 },
    ]);
  });

  it('finds no cuts in the fixed build, whose starts are the owning row tops', () => {
    const hits = postFixStarts.flatMap((pageStart) => hitCells(pageStart, cells));
    expect(hits).toEqual([]);
  });

  it('is not vacuous: an empty cell list and a single cell both behave', () => {
    expect(preFixStarts.flatMap((pageStart) => hitCells(pageStart, []))).toEqual([]);
    expect(hitCells(2846.14, [cells[2] as CellRange])).toHaveLength(1);
  });
});
