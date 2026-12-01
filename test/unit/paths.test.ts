import { describe, expect, it } from "vitest";
import type { ApiError } from "../../worker/errors";
import {
	relativePathProblem,
	validateIndexFile,
	validateMount,
	validatePointerFile,
	validateStoragePrefix,
	validateSuffix,
} from "../../worker/paths";
import { ACCEPTED } from "../helpers/corpus";

const tagged = {
	storagePrefix: "site/",
	version: "v1",
	pinned: "tagged",
} as const;
const numeric = { ...tagged, pinned: "numeric" } as const;

describe("relativePathProblem (design 01 §3.1)", () => {
	it.each(ACCEPTED.map(([p]) => p))("accepts %j (tagged)", (p) => {
		expect(relativePathProblem(p, tagged)).toBeNull();
	});

	it("accepts NFC and NFD spellings as two different paths", () => {
		expect(relativePathProblem("é", tagged)).toBeNull();
		expect(relativePathProblem("é", tagged)).toBeNull();
		expect("é").not.toBe("é");
	});

	it("accepts a non-numeric first segment on a numeric track", () => {
		expect(relativePathProblem("12a/x", numeric)).toBeNull();
		expect(relativePathProblem("x/123", numeric)).toBeNull();
	});

	it.each([
		["", "empty"],
		["\ud800", "malformed_unicode"],
		["a\nb", "control_char"],
		["tab\there", "control_char"],
		["a\u007fb", "control_char"],
		["a\\b", "backslash"],
		["/abs", "absolute"],
		["dir/", "trailing_slash"],
		["a//b", "empty_segment"],
		["./a", "dot_segment"],
		["a/./b", "dot_segment"],
		["a/..", "dot_segment"],
		["../a", "dot_segment"],
		["a%2fb", "encoded_separator"],
		["a%2Fb", "encoded_separator"],
		["a%5Cb", "encoded_separator"],
		["%2e%2e/a", "encoded_separator"],
		["a%00b", "encoded_separator"],
		["a%0Ab", "encoded_separator"],
		["~v", "reserved_segment"],
		["~v/x", "reserved_segment"],
	])("rejects %j as %s in both pinned modes", (p, reason) => {
		expect(relativePathProblem(p, tagged)).toBe(reason);
		expect(relativePathProblem(p, numeric)).toBe(reason);
	});

	it("reserves an all-digit first segment only on numeric tracks", () => {
		for (const p of ["123", "123/x"]) {
			expect(relativePathProblem(p, numeric)).toBe("reserved_segment");
			expect(relativePathProblem(p, tagged)).toBeNull();
		}
	});

	it("limits the object key to 1024 UTF-8 bytes", () => {
		// "site/v1/" is 8 bytes; "Р" is 2 bytes.
		const exact = `${"Р".repeat(508)}`; // 8 + 1016 = 1024
		expect(relativePathProblem(exact, tagged)).toBeNull();
		expect(relativePathProblem(`${exact}x`, tagged)).toBe("too_long");
	});
});

describe("track field validators (design 00 §3.6, 01 §3.2)", () => {
	const reason = (f: () => unknown) => {
		try {
			f();
			return null;
		} catch (e) {
			return (e as ApiError).details?.reason;
		}
	};

	it("storage prefix: empty or relative folders ending with a slash", () => {
		for (const p of ["", "site/", "a/b/", "é/"])
			expect(reason(() => validateStoragePrefix(p))).toBeNull();
		expect(reason(() => validateStoragePrefix("site"))).toBe(
			"missing_trailing_slash",
		);
		expect(reason(() => validateStoragePrefix("/site/"))).toBe("absolute");
		expect(reason(() => validateStoragePrefix("a//"))).toBe("trailing_slash");
		expect(reason(() => validateStoragePrefix("../"))).toBe("dot_segment");
		expect(reason(() => validateStoragePrefix(`${"x".repeat(512)}/`))).toBe(
			"too_long",
		);
	});

	it("pointer file: one segment of at most 128 bytes", () => {
		expect(reason(() => validatePointerFile("current"))).toBeNull();
		expect(reason(() => validatePointerFile("a/b"))).toBe("not_single_segment");
		expect(reason(() => validatePointerFile(""))).toBe("empty");
		expect(reason(() => validatePointerFile("x".repeat(129)))).toBe("too_long");
	});

	it("mount: slash-bounded segments of the URL-safe alphabet", () => {
		for (const m of ["/", "/files/", "/a.b/c~d-e_f/"])
			expect(reason(() => validateMount(m))).toBeNull();
		expect(reason(() => validateMount("files/"))).toBe("not_slash_bounded");
		expect(reason(() => validateMount("/a//b/"))).toBe("empty_segment");
		expect(reason(() => validateMount("/a b/"))).toBe("invalid_char");
		expect(reason(() => validateMount("/a*/"))).toBe("invalid_char");
		expect(reason(() => validateMount("/../"))).toBe("dot_segment");
		expect(reason(() => validateMount("/~v/"))).toBe("reserved_segment");
		expect(reason(() => validateMount(`/${"a".repeat(256)}/`))).toBe(
			"too_long",
		);
	});

	it("suffix and index file", () => {
		expect(reason(() => validateSuffix(""))).toBeNull();
		expect(reason(() => validateSuffix(".json"))).toBeNull();
		expect(reason(() => validateSuffix("?x"))).toBe("invalid_char");
		expect(reason(() => validateSuffix("x".repeat(65)))).toBe("too_long");
		expect(reason(() => validateIndexFile(null, "tagged"))).toBeNull();
		expect(reason(() => validateIndexFile("index.html", "tagged"))).toBeNull();
		expect(reason(() => validateIndexFile("a/b", "tagged"))).toBe(
			"not_single_segment",
		);
		expect(reason(() => validateIndexFile("~v", "tagged"))).toBe(
			"reserved_segment",
		);
		expect(reason(() => validateIndexFile("12", "numeric"))).toBe(
			"reserved_segment",
		);
	});
});
