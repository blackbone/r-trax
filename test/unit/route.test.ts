import { describe, expect, it } from "vitest";
import {
	decodePathname,
	encodeKey,
	errorResponse,
	isVersionId,
	matchRoute,
	parsePointer,
	type RouteRule,
	redirectResponse,
	ruleOf,
} from "../../worker/shared/route.js";
import { ACCEPTED } from "../helpers/corpus";

const base = { stripSuffix: true, suffix: "", indexFile: null } as const;
const W: RouteRule = {
	...base,
	mount: "/",
	indexFile: "index.html",
	pinned: "tagged",
};
const C: RouteRule = { ...base, mount: "/config/", pinned: "tagged" };
const L: RouteRule = {
	...base,
	mount: "/files/",
	suffix: ".live",
	pinned: "tagged",
};
const J: RouteRule = {
	...base,
	mount: "/files/",
	suffix: ".json",
	stripSuffix: false,
	pinned: "tagged",
};
const N: RouteRule = {
	...base,
	mount: "/n/",
	indexFile: "index.html",
	pinned: "numeric",
};
const M: RouteRule = {
	...base,
	mount: "/f/",
	suffix: ".live",
	pinned: "numeric",
};

const alias = (relPath: string) => ({ kind: "alias", relPath });
const pinned = (version: string, relPath: string) => ({
	kind: "pinned",
	version,
	relPath,
});
const redirect = (location: string) => ({ kind: "redirect", location });
const notFound = { kind: "not_found" };

// Design 01 §2.4.
const matchTable: [RouteRule, string, unknown][] = [
	[W, "/", alias("index.html")],
	[W, "/about/", alias("about/index.html")],
	[W, "/about", alias("about")],
	[W, "/assets/app.js", alias("assets/app.js")],
	[W, "/~v/122/", pinned("122", "index.html")],
	[W, "/~v/122/assets/app.js", pinned("122", "assets/app.js")],
	[W, "/~v/122", redirect("/~v/122/")],
	...[
		"/~v",
		"/~v/",
		"/~v/bad id/x",
		"/~v/.hidden/x",
		"/~v/122//x",
		"/a//b",
		"//",
	].map((p): [RouteRule, string, unknown] => [W, p, notFound]),
	[W, "/~vx/a", alias("~vx/a")],
	[C, "/config", redirect("/config/")],
	[C, "/config/", notFound],
	[C, "/config/shop.json", alias("shop.json")],
	[C, "/config/~v/v7/shop.json", pinned("v7", "shop.json")],
	[C, "/config/~v/v7", redirect("/config/~v/v7/")],
	[C, "/config/~v/v7/", notFound],
	[C, "/configuration/x", null],
	[C, "/Config/shop.json", null],
	[C, "/", null],
	[L, "/files/ui.pack.live", alias("ui.pack")],
	[L, "/files/a/b.live", alias("a/b")],
	[L, "/files/~v/b14/ui.pack.live", pinned("b14", "ui.pack")],
	...["/files/ui.pack", "/files/.live", "/files", "/files/"].map(
		(p): [RouteRule, string, unknown] => [L, p, null],
	),
	...[
		"/files/~v/b14.live",
		"/files/~v.live",
		"/files/dir/.live",
		"/files/~v/b14/.live",
	].map((p): [RouteRule, string, unknown] => [L, p, notFound]),
	[J, "/files/a.json", alias("a.json")],
	[J, "/files/~v/v7/a.json", pinned("v7", "a.json")],
	[J, "/files/a.txt", null],
	[J, "/files/.json", null],
	[J, "/files/~v/v7.json", notFound],
	[N, "/n", redirect("/n/")],
	[N, "/n/12", redirect("/n/12/")],
	[N, "/n/", alias("index.html")],
	[N, "/n/12/", pinned("12", "index.html")],
	[N, "/n/12/index.html", pinned("12", "index.html")],
	[N, "/n/007/x", pinned("007", "x")],
	[N, "/n/12a/x", alias("12a/x")],
	[N, "/n/x/12/y", alias("x/12/y")],
	[N, "/n/~v/12/x", alias("~v/12/x")],
	[N, `/n/${"1".repeat(65)}/x`, alias(`${"1".repeat(65)}/x`)],
	[M, "/f/12/ui.pack.live", pinned("12", "ui.pack")],
	[M, "/f/ui.pack.live", alias("ui.pack")],
	[M, "/f/12.live", notFound],
	[M, "/f/12/.live", notFound],
];

describe("matchRoute", () => {
	it.each(matchTable)("%o %s", (rule, path, expected) => {
		expect(matchRoute(rule, path)).toEqual(expected);
	});

	it("never matches a path on two suffix tracks of one mount", () => {
		for (const p of ["/files/a.live", "/files/a.json", "/files/a.json.live"]) {
			const hits = [L, J].filter((r) => matchRoute(r, p) !== null);
			expect(hits.length).toBe(1);
		}
	});
});

// Design 01 §2.3: request path as sent → decoded path (null = 404).
const decodeTable: [string, string | null][] = [
	["/docs/a%20b.txt", "/docs/a b.txt"],
	["/docs/a b.txt", "/docs/a b.txt"],
	["/docs/%D0%A0.pdf", "/docs/Р.pdf"],
	["/docs/Р.pdf", "/docs/Р.pdf"],
	["/docs/100%25.txt", "/docs/100%.txt"],
	["/docs/a%2Bb", "/docs/a+b"],
	["/docs/a+b", "/docs/a+b"],
	["/docs/q%3Fx%23y.txt", "/docs/q?x#y.txt"],
	["/docs/a%2520b", "/docs/a%20b"],
	["/docs/%252e%252e/x", "/docs/%2e%2e/x"],
	["/docs/100%.txt", null],
	["/docs/a%2Fb", null],
	["/docs/..%2fsecret", null],
	["/docs/a%5Cb", null],
	["/docs/a%00b", null],
	["/docs/a%0Ab", null],
	["/docs/a%7Fb", null],
	["/docs/%C3%28", null],
	["/docs/a\\b", "/docs/a/b"],
	["/docs/%2e%2e/secret", "/secret"],
	["/docs/../secret", "/secret"],
	["/docs/./a/../b", "/docs/b"],
	["/docs//a", "/docs//a"],
	["/DOCS/a", "/DOCS/a"],
];

describe("decodePathname", () => {
	it.each(decodeTable)("%s", (sent, expected) => {
		expect(
			decodePathname(new URL(`https://h.example.org${sent}`).pathname),
		).toBe(expected);
	});

	it("rejects a literal backslash and decoded control characters defensively", () => {
		expect(decodePathname("/a\\b")).toBeNull();
		expect(decodePathname("/a/./b")).toBeNull();
		expect(decodePathname("/a/../b")).toBeNull();
	});

	it("gives 404-shaped results for hostile paths under a rule", () => {
		const D: RouteRule = { ...C, mount: "/docs/" };
		expect(matchRoute(D, decodePathname("/docs//a") as string)).toEqual(
			notFound,
		);
		expect(matchRoute(D, "/secret")).toBeNull();
		expect(matchRoute(D, "/DOCS/a")).toBeNull();
	});
});

describe("parsePointer / isVersionId", () => {
	it.each([
		["122", "122"],
		["122\n", "122"],
		["  v7 \r\n", "v7"],
		["1.2.3-rc_1", "1.2.3-rc_1"],
		["x".repeat(64), "x".repeat(64)],
	])("accepts %j", (body, id) => {
		expect(parsePointer(body, "release")).toBe(id);
	});

	it.each([
		"",
		"\n",
		"a b",
		"release",
		"﻿122",
		"-x",
		".x",
		"v1/..",
		"é",
		"x".repeat(65),
		` 1${" ".repeat(256)}`,
	])("rejects %j", (body) => {
		expect(parsePointer(body, "release")).toBeNull();
	});

	it("rejects the pointer file name as a version id", () => {
		expect(isVersionId("current", "current")).toBe(false);
		expect(isVersionId("current", "release")).toBe(true);
	});
});

describe("encodeKey", () => {
	it.each(ACCEPTED)(
		"encodes %j and round-trips through URL + decodePathname",
		(p, enc) => {
			expect(encodeKey(p)).toBe(enc);
			const pathname = new URL(`https://h.example.org/${encodeKey(p)}`)
				.pathname;
			expect(decodePathname(pathname)).toBe(`/${p}`);
		},
	);
});

describe("responses", () => {
	it("errorResponse has the fixed text shape", async () => {
		const res = errorResponse(405, { allow: "GET, HEAD" });
		expect(res.status).toBe(405);
		expect(Object.fromEntries(res.headers)).toEqual({
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
			"access-control-allow-origin": "*",
			allow: "GET, HEAD",
		});
		expect(await res.text()).toBe("Method not allowed\n");
	});

	it("redirectResponse encodes the path and keeps the query", () => {
		const res = redirectResponse("/Р у/", "?a=1");
		expect(res.status).toBe(308);
		expect(res.headers.get("location")).toBe("/%D0%A0%20%D1%83/?a=1");
		expect(res.headers.get("cache-control")).toBe("no-store");
	});
});

it("ruleOf maps a TrackConfig", () => {
	expect(
		ruleOf({
			storage: { binding: "R2_WEB", prefix: "site/", pointerFile: "release" },
			route: { mount: "/files/", suffix: ".live", stripSuffix: true },
			delivery: { indexFile: null, pinnedPaths: "numeric" },
		}),
	).toEqual({
		mount: "/files/",
		suffix: ".live",
		stripSuffix: true,
		indexFile: null,
		pinned: "numeric",
	});
});
