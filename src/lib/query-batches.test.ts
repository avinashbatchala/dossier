import { describe, expect, it, vi } from "vitest";

import { inBatches } from "./query-batches";

describe("inBatches", () => {
  it("asks about a few hundred items at a time and joins the rows in order", async () => {
    const query = vi.fn(async (batch: number[]) => batch.map((item) => item * 2));
    const items = Array.from({ length: 600 }, (_, index) => index);
    expect(await inBatches(items, query)).toEqual(items.map((item) => item * 2));
    expect(query.mock.calls.map(([batch]) => batch.length)).toEqual([250, 250, 100]);
  });

  it("asks nothing for no items", async () => {
    const query = vi.fn(async () => []);
    expect(await inBatches([], query)).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});
