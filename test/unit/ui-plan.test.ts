import { describe, expect, it } from "vitest";
import {
	chunks,
	contentType,
	partRange,
	relativePath,
	routeExamples,
	setupGate,
} from "../../src/plan";
import type { TrackConfig } from "../../worker/api/schemas";

describe("upload helpers", () => {
	it("relativePath strips the chosen folder and keeps the name byte-exact", () => {
		expect(relativePath("a.js", "dist/assets/a.js")).toBe("assets/a.js");
		expect(relativePath("index.html", "dist/index.html")).toBe("index.html");
		expect(relativePath("note.txt", "")).toBe("note.txt");
		const nfd = "Café.txt";
		expect(relativePath(nfd, `site/${nfd}`)).toBe(nfd);
		expect(relativePath("x", "dist/a//b")).toBe("a//b");
	});

	it("contentType: table first, then the browser type, then octet-stream", () => {
		expect(contentType("index.HTML", "")).toBe("text/html; charset=utf-8");
		expect(contentType("a/b/logo.svg", "text/plain")).toBe("image/svg+xml");
		expect(contentType("data.parquet", "application/x-parquet")).toBe(
			"application/x-parquet",
		);
		expect(contentType("dir.js/LICENSE", "")).toBe("application/octet-stream");
		expect(contentType(".htaccess", "")).toBe("application/octet-stream");
	});

	it("partRange: equal parts, short last part", () => {
		expect(partRange(1, 5, 12)).toEqual([0, 5]);
		expect(partRange(2, 5, 12)).toEqual([5, 10]);
		expect(partRange(3, 5, 12)).toEqual([10, 12]);
		expect(partRange(2, 5, 10)).toEqual([5, 10]);
	});

	it("chunks", () => {
		expect(chunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
		expect(chunks([], 4)).toEqual([]);
	});
});

type Cfg = Pick<TrackConfig, "storage" | "route" | "delivery">;

function track(
	storage: Partial<Cfg["storage"]>,
	route: Partial<Cfg["route"]>,
	delivery: Partial<Cfg["delivery"]>,
): Cfg {
	return {
		storage: {
			binding: "R2_WEB",
			prefix: "",
			pointerFile: "release",
			...storage,
		},
		route: {
			zoneId: "0123456789abcdef0123456789abcdef",
			hostname: "cdn.example.org",
			mount: "/",
			suffix: "",
			stripSuffix: true,
			...route,
		},
		delivery: {
			mode: "worker",
			pointerTtlSeconds: 60,
			indexFile: null,
			pinnedPaths: "tagged",
			...delivery,
		},
	};
}

const rows = (c: Cfg, file: string, version: string) =>
	routeExamples(c, file, version).map((r) => [r.label, r.url, r.result]);

describe("routeExamples", () => {
	it("tagged site with an index file", () => {
		const c = track({ prefix: "site/prod/" }, {}, { indexFile: "index.html" });
		expect(rows(c, "index.html", "122")).toEqual([
			["Pointer object", null, "R2_WEB: site/prod/release"],
			[
				"Stable URL",
				"https://cdn.example.org/index.html",
				"R2_WEB: site/prod/<active version>/index.html",
			],
			[
				"Version link",
				"https://cdn.example.org/~v/122/index.html",
				"R2_WEB: site/prod/122/index.html",
			],
			[
				"Mount root",
				"https://cdn.example.org/",
				"R2_WEB: site/prod/<active version>/index.html",
			],
		]);
	});

	it("numeric config track without an index file", () => {
		const c = track(
			{ binding: "R2_CONFIG", pointerFile: "current" },
			{ mount: "/config/" },
			{ pinnedPaths: "numeric" },
		);
		expect(rows(c, "shop.json", "7")).toEqual([
			["Pointer object", null, "R2_CONFIG: current"],
			[
				"Stable URL",
				"https://cdn.example.org/config/shop.json",
				"R2_CONFIG: <active version>/shop.json",
			],
			[
				"Version link",
				"https://cdn.example.org/config/7/shop.json",
				"R2_CONFIG: 7/shop.json",
			],
			["Mount root", "https://cdn.example.org/config/", "404"],
		]);
	});

	it("stripped suffix: the suffix is added to the URL and removed from the key", () => {
		const c = track(
			{ prefix: "mobile/", pointerFile: "active" },
			{ mount: "/files/", suffix: ".live" },
			{},
		);
		expect(rows(c, "app.json", "v3")).toEqual([
			["Pointer object", null, "R2_WEB: mobile/active"],
			[
				"Stable URL",
				"https://cdn.example.org/files/app.json.live",
				"R2_WEB: mobile/<active version>/app.json",
			],
			[
				"Version link",
				"https://cdn.example.org/files/~v/v3/app.json.live",
				"R2_WEB: mobile/v3/app.json",
			],
		]);
	});

	it("non-stripped suffix: the suffix is part of the file name", () => {
		const c = track(
			{ prefix: "hls/" },
			{ mount: "/hls/", suffix: ".m3u8", stripSuffix: false },
			{},
		);
		const note = " (the suffix is part of the file name)";
		expect(rows(c, "example.m3u8", "1")).toEqual([
			["Pointer object", null, "R2_WEB: hls/release"],
			[
				"Stable URL",
				"https://cdn.example.org/hls/example.m3u8",
				`R2_WEB: hls/<active version>/example.m3u8${note}`,
			],
			[
				"Version link",
				"https://cdn.example.org/hls/~v/1/example.m3u8",
				`R2_WEB: hls/1/example.m3u8${note}`,
			],
		]);
		// A file without the suffix is not served by this track.
		expect(rows(c, "example.txt", "1")[1][2]).toBe("not served by this track");
	});

	it("shows dashes while hostname, mount or pointer file are empty", () => {
		const c = track({}, { hostname: "" }, {});
		expect(routeExamples(c, "a.txt", "1").map((r) => r.result)).toEqual([
			"—",
			"—",
			"—",
			"—",
		]);
	});
});

describe("setupGate", () => {
	const ok = { apiToken: "ok", r2Token: "ok" } as const;
	const r2Missing = { apiToken: "ok", r2Token: "missing" } as const;

	it("shows Setup instead of Tracks to admins until both tokens are ok; Setup and Users stay", () => {
		const admin = { admin: true, setup: r2Missing };
		for (const path of ["", "tracks/*", "tracks/*/edit", "new"])
			expect(setupGate(path, admin)).toBe("setup");
		expect(setupGate("setup", admin)).toBeNull();
		expect(setupGate("users", admin)).toBeNull();
		expect(
			setupGate("", {
				admin: true,
				setup: { apiToken: "rejected", r2Token: "ok" },
			}),
		).toBe("setup");
	});

	it("gives non-admins the notice until set up, and gates nothing once both are ok", () => {
		expect(setupGate("", { admin: false, setup: r2Missing })).toBe("notice");
		expect(setupGate("", { admin: true, setup: ok })).toBeNull();
		expect(setupGate("tracks/*", { admin: false, setup: ok })).toBeNull();
	});
});
