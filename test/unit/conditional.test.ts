import { describe, expect, it } from "vitest";
import { parseRange, precondition, resolveRange } from "../../worker/delivery";

// Design 01 §6.1: ETag "abc", uploaded 23:44:53.4.
const ETAG = '"abc"';
const UPLOADED = Date.parse("2026-12-01T23:44:53.400Z");
const AT53 = "Tue, 01 Dec 2026 23:44:53 GMT";
const AT52 = "Tue, 01 Dec 2026 23:44:52 GMT";

describe("precondition", () => {
	it.each([
		[{}, 200, 200],
		[{ "if-none-match": '"abc"' }, 304, 304],
		[{ "if-none-match": 'W/"abc"' }, 304, 304],
		[{ "if-none-match": '"x", "abc"' }, 304, 304],
		[{ "if-none-match": "*" }, 304, 304],
		[{ "if-none-match": '"old"' }, 200, 200],
		[{ "if-none-match": '"old"', "if-modified-since": AT53 }, 200, 200],
		[{ "if-modified-since": AT53 }, 304, 200],
		[{ "if-modified-since": AT52 }, 200, 200],
		[{ "if-modified-since": "not a date" }, 200, 200],
		[{ "if-match": '"abc"' }, 200, 200],
		[{ "if-match": "*" }, 200, 200],
		[{ "if-match": '"zzz"' }, 412, 412],
		[{ "if-match": 'W/"abc"' }, 412, 412],
		[{ "if-unmodified-since": AT52 }, 412, 200],
		[{ "if-match": '"abc"', "if-none-match": '"abc"' }, 304, 304],
	])("%o → pinned %i, alias %i", (headers, pinned, alias) => {
		const h = new Headers(headers);
		expect(precondition(h, ETAG, UPLOADED)).toBe(pinned);
		expect(precondition(h, ETAG, null)).toBe(alias);
	});
});

describe("parseRange / resolveRange", () => {
	it.each([
		["bytes=0-9", 41, [0, 9]],
		["bytes=10-", 41, [10, 40]],
		["bytes=-5", 41, [36, 40]],
		["bytes=-500", 41, [0, 40]],
		["bytes=0-999", 41, [0, 40]],
		["bytes=40-", 41, [40, 40]],
		["BYTES=0-0", 41, [0, 0]],
		["bytes=41-", 41, null],
		["bytes=-0", 41, null],
		["bytes=0-", 0, null],
		["bytes=-1", 0, null],
	])("%s on %i bytes", (header, size, expected) => {
		const spec = parseRange(header);
		expect(spec).not.toBeNull();
		const r = spec && resolveRange(spec, size);
		expect(r && [r.start, r.end]).toEqual(expected);
	});

	it.each(["bytes=5-2", "bytes=0-1,5-6", "items=0-1", "bytes=-", "bytes= 0-1"])(
		"ignores %j",
		(header) => {
			expect(parseRange(header)).toBeNull();
		},
	);
	it("ignores an absent header", () => {
		expect(parseRange(null)).toBeNull();
	});
});
