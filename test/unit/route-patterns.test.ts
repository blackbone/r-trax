import { describe, expect, it } from "vitest";
import {
	covers,
	overlaps,
	parsePattern,
	routePatterns,
} from "../../worker/apply";

describe("routePatterns (03 §8.1)", () => {
	it.each([
		["/", "", [["h.example/*", true]]],
		["/", ".json", [["h.example/*", false]]],
		[
			"/m/",
			"",
			[
				["h.example/m/*", true],
				["h.example/m", true],
			],
		],
		["/m/", ".json", [["h.example/m/*", true]]],
	])("mount %j suffix %j", (mount, suffix, want) => {
		expect(
			routePatterns("h.example", mount, suffix).map((p) => [
				p.pattern,
				p.autoCreate,
			]),
		).toEqual(want);
	});
});

describe("pattern algebra (03 §8.2)", () => {
	const c = (a: string, b: string) => covers(parsePattern(a), parsePattern(b));
	const o = (a: string, b: string) =>
		overlaps(parsePattern(a), parsePattern(b));

	it("parsePattern strips the scheme and lower-cases the host", () => {
		expect(parsePattern("https://H.Example/A/*")).toEqual({
			scheme: "https",
			host: "h.example",
			path: "/A/*",
		});
		expect(parsePattern("h.example")).toEqual({
			scheme: null,
			host: "h.example",
			path: "/",
		});
	});

	it.each([
		["h.example/m", "h.example/m", true],
		["h.example/m", "h.example/m/", false],
		["h.example/*", "h.example/m/*", true],
		["h.example/m/*", "h.example/*", false],
		["*.example/*", "h.example/m/*", true],
		["*example/*", "h.example/m", true],
		["*.example/*", "example/m", false],
		["http://h.example/*", "h.example/m", false],
		["https://h.example/*", "h.example/m", true],
		["h.example/files*", "h.example/files/*", true],
		["h.example/files/*", "h.example/files", false],
		["other.example/*", "h.example/m", false],
	])("covers(%s, %s) = %s", (a, b, want) => {
		expect(c(a, b)).toBe(want);
	});

	it.each([
		["h.example/*", "h.example/m/*", true],
		["h.example/m/*", "h.example/*", true],
		["h.example/files/*", "h.example/files", false],
		["h.example/a/*", "h.example/b/*", false],
		["*.example/m/*", "h.example/*", true],
		["http://h.example/m/*", "h.example/m/*", true],
		["a.example/*", "b.example/*", false],
	])("overlaps(%s, %s) = %s", (a, b, want) => {
		expect(o(a, b)).toBe(want);
	});
});
