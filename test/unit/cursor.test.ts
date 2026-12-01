import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, toPage } from "../../worker/db";
import { generatedVersionId, newOperationId, randomId } from "../../worker/ids";
import { isVersionId } from "../../worker/shared/route.js";

describe("cursors", () => {
	it("round-trips keyset values, including Unicode", () => {
		const c = encodeCursor([1733000000000, "ünï/код"]);
		expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(decodeCursor(c, 2)).toEqual([1733000000000, "ünï/код"]);
		expect(decodeCursor(undefined, 1)).toBeNull();
	});

	it.each(["%%", encodeCursor(["a", "b"]), btoa("{}"), btoa("[null]")])(
		"rejects %s",
		(c) => {
			expect(() => decodeCursor(c, 1)).toThrow(
				expect.objectContaining({ code: "invalid_cursor" }),
			);
		},
	);

	it("builds pages from limit + 1 rows", () => {
		expect(toPage([{ k: "a" }, { k: "b" }], 2, (r) => [r.k])).toEqual({
			items: [{ k: "a" }, { k: "b" }],
			nextCursor: null,
		});
		const p = toPage([{ k: "a" }, { k: "b" }], 1, (r) => [r.k]);
		expect(p.items).toEqual([{ k: "a" }]);
		expect(decodeCursor(p.nextCursor ?? undefined, 1)).toEqual(["a"]);
	});
});

describe("ids", () => {
	it("have the contract formats", () => {
		expect(randomId(32)).toMatch(/^[0-9a-hjkmnp-tv-z]{32}$/);
		expect(newOperationId()).toMatch(/^op_[0-9a-z]{20}$/);
		const v = generatedVersionId(Date.UTC(2026, 11, 1, 12, 15, 0));
		expect(v).toMatch(/^20261201-121500-[0-9a-z]{4}$/);
		expect(isVersionId(v, "current")).toBe(true);
	});
});
