import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TrackConfig } from "../../worker/api/schemas";
import { type BucketProfile, loadConfig } from "../../worker/env";
import routeSource from "../../worker/shared/route.js?raw";
import runtimeSource from "../../worker/shared/snippet-runtime.js?raw";
import {
	buildSnippet,
	packageHash,
	routeHash,
	ruleExpression,
	ruleHash,
	SNIPPET_MAX_BYTES,
	snippetConfig,
	snippetName,
	snippetPackage,
} from "../../worker/snippet";

const profile = (): BucketProfile => loadConfig(env).buckets.R2_WEB;
const CONFIG: TrackConfig = {
	storage: { binding: "R2_WEB", prefix: "site/", pointerFile: "current" },
	route: {
		zoneId: "a".repeat(32),
		hostname: "cdn.example.org",
		mount: "/app/",
		suffix: "",
		stripSuffix: true,
	},
	delivery: {
		mode: "snippet",
		pointerTtlSeconds: 30,
		indexFile: "index.html",
		pinnedPaths: "tagged",
	},
	enabled: true,
};
const INSTALL = "inst0001";
/** The JSON literal after `const config = ` (it may contain U+2028, so no line regex). */
const configLiteral = (main: string) => {
	const start = main.indexOf("const config = ") + "const config = ".length;
	const end = main.indexOf(";\nexport default");
	return JSON.parse(main.slice(start, end)) as Record<string, unknown>;
};
const bytes = (files: Record<string, string>) =>
	new TextEncoder().encode(Object.values(files).join("")).length;

describe("snippetPackage (01 §10 items 13–16)", () => {
	it("13: exactly main.js, route.js and snippet-runtime.js, shared files byte-for-byte", () => {
		const pkg = snippetPackage("trk", CONFIG, profile(), INSTALL);
		expect(pkg.mainModule).toBe("main.js");
		expect(Object.keys(pkg.files).sort()).toEqual([
			"main.js",
			"route.js",
			"snippet-runtime.js",
		]);
		expect(pkg.files["route.js"]).toBe(routeSource);
		expect(pkg.files["snippet-runtime.js"]).toBe(runtimeSource);
	});

	it("14: main.js is deterministic and its config has exactly the SnippetConfig keys", () => {
		const a = snippetPackage("trk", CONFIG, profile(), INSTALL).files[
			"main.js"
		];
		const b = snippetPackage("trk", CONFIG, profile(), INSTALL).files[
			"main.js"
		];
		expect(a).toBe(b);
		expect(a.split("\n")[0]).toBe(
			"// r-trax inst0001 trk — generated, do not edit: edits are reported as drift",
		);
		expect(a).toContain('import { handle } from "./snippet-runtime.js";');
		expect(a).toContain(
			"export default { fetch: (request) => handle(request, config) };",
		);
		const cfg = configLiteral(a);
		expect(Object.keys(cfg)).toEqual([
			"track",
			"hostname",
			"rule",
			"origin",
			"storagePrefix",
			"pointerFile",
			"pointerTtlSeconds",
		]);
		expect(cfg).toEqual(snippetConfig("trk", CONFIG, profile()));
		expect(cfg).toEqual({
			track: "trk",
			hostname: "cdn.example.org",
			rule: {
				mount: "/app/",
				suffix: "",
				stripSuffix: true,
				indexFile: "index.html",
				pinned: "tagged",
			},
			origin: "https://web-origin.test",
			storagePrefix: "site/",
			pointerFile: "current",
			pointerTtlSeconds: 30,
		});
	});

	it("15: hostile strings stay inside the JSON literal", () => {
		const hostile = `a"b\\c\nd*/e</script>'f${String.fromCharCode(0x2028)}`;
		const config = {
			...CONFIG,
			storage: {
				...CONFIG.storage,
				prefix: `${hostile}/`,
				pointerFile: hostile,
			},
			delivery: { ...CONFIG.delivery, indexFile: hostile },
		};
		const main = snippetPackage("trk", config, profile(), INSTALL).files[
			"main.js"
		];
		expect(main.split("\n")).toHaveLength(5);
		expect(main).not.toContain(String.fromCharCode(0x2028));
		const cfg = configLiteral(main);
		expect(cfg.pointerFile).toBe(hostile);
		expect(cfg.storagePrefix).toBe(`${hostile}/`);
		expect((cfg.rule as { indexFile: string }).indexFile).toBe(hostile);
	});

	it("16: ≤ 24,000 bytes with maximum-length mount, prefix, pointer file and index file", () => {
		const seg = (n: number) => "s".repeat(n);
		const mount = `/${seg(126)}/${seg(127)}/`; // 256 chars
		const config: TrackConfig = {
			...CONFIG,
			storage: {
				binding: "R2_WEB",
				prefix: `${seg(510)}"/`, // 512 bytes
				pointerFile: seg(255),
			},
			route: {
				...CONFIG.route,
				hostname: `${"h".repeat(60)}.${"h".repeat(60)}.${"h".repeat(60)}.${"h".repeat(60)}.example`,
				mount,
				suffix: seg(64),
			},
			delivery: { ...CONFIG.delivery, indexFile: seg(255) },
		};
		const pkg = snippetPackage("t".repeat(32), config, profile(), INSTALL);
		expect(mount).toHaveLength(256);
		expect(bytes(pkg.files)).toBeLessThanOrEqual(24_000);
		expect(SNIPPET_MAX_BYTES).toBe(32_000);
	});

	it("no publicOrigin → origin_not_configured", () => {
		expect(() =>
			snippetConfig("trk", CONFIG, { ...profile(), publicOrigin: null }),
		).toThrow(expect.objectContaining({ code: "origin_not_configured" }));
	});
});

describe("snippet name, rule and hashes (03 §11)", () => {
	it("snippetName sanitises and caps at 64 characters", () => {
		expect(snippetName("cdn.example.org", "/app/", "abcd1234")).toBe(
			"rtrax_cdn_example_org_app_abcd1234",
		);
		expect(snippetName("CDN.Example.org", "/", "abcd1234")).toBe(
			"rtrax_cdn_example_org_abcd1234",
		);
		expect(snippetName("x.example.org", "/A~b..c/d-e/", "k")).toBe(
			"rtrax_x_example_org_a_b_c_d_e_k",
		);
		const long = snippetName(
			`${"a".repeat(80)}.example.org`,
			"/m/",
			"abcd1234",
		);
		expect(long).toHaveLength(64);
		expect(long.startsWith("rtrax_aaaa")).toBe(true);
		expect(long.endsWith("_abcd1234")).toBe(true);
		expect(long).toMatch(/^[a-z0-9_]+$/);
	});

	it("ruleExpression for the four mount/suffix combinations", () => {
		const P = "http.request.uri.path";
		expect(ruleExpression("h.example", "/", "")).toBe(
			'http.host eq "h.example"',
		);
		expect(ruleExpression("h.example", "/m/", "")).toBe(
			`http.host eq "h.example" and (${P} eq "/m" or starts_with(${P}, "/m/"))`,
		);
		expect(ruleExpression("h.example", "/", ".json")).toBe(
			`http.host eq "h.example" and ends_with(${P}, ".json")`,
		);
		expect(ruleExpression("h.example", "/m/", ".json")).toBe(
			`http.host eq "h.example" and starts_with(${P}, "/m/") and ends_with(${P}, ".json")`,
		);
	});

	it.each([
		['h".example', "/", ""],
		["h.example", '/m"/', ""],
		["h.example", "/", '.j"s'],
		["H.example", "/", ""],
		["h.example", "/m m/", ""],
	])("ruleExpression(%j, %j, %j) throws", (h, m, s) => {
		expect(() => ruleExpression(h, m, s)).toThrow(
			expect.objectContaining({ code: "internal_error" }),
		);
	});

	it("buildSnippet: rule names the snippet, is enabled and describes installation and track", async () => {
		const s = await buildSnippet(
			{ id: "trk", shortId: "abcd1234", config: CONFIG },
			profile(),
			INSTALL,
		);
		expect(s.name).toBe("rtrax_cdn_example_org_app_abcd1234");
		expect(s.rule).toEqual({
			expression: s.expression,
			snippet_name: s.name,
			description: "r-trax inst0001 trk",
			enabled: true,
		});
		expect(s.hash).toBe(await packageHash(s.pkg));
		expect(s.ruleHash).toBe(await ruleHash(s.rule));
		expect(s.hash).toMatch(/^[0-9a-f]{64}$/);
	});

	it("the same config at two revisions gives the same hash; a used field changes it", async () => {
		const t = { id: "trk", shortId: "abcd1234", config: CONFIG };
		const a = await buildSnippet(t, profile(), INSTALL);
		const b = await buildSnippet({ ...t }, profile(), INSTALL);
		expect(b.hash).toBe(a.hash);
		const c = await buildSnippet(
			{
				...t,
				config: {
					...CONFIG,
					delivery: { ...CONFIG.delivery, pointerTtlSeconds: 31 },
				},
			},
			profile(),
			INSTALL,
		);
		expect(c.hash).not.toBe(a.hash);
		expect(c.ruleHash).toBe(a.ruleHash);
	});

	it("packageHash ignores file order and CRLF vs LF", async () => {
		const pkg = snippetPackage("trk", CONFIG, profile(), INSTALL);
		const h = await packageHash(pkg);
		const reordered = {
			mainModule: "main.js",
			files: Object.fromEntries(
				Object.entries(pkg.files)
					.reverse()
					.map(([n, t]) => [n, t.replaceAll("\n", "\r\n")]),
			),
		};
		expect(await packageHash(reordered)).toBe(h);
		expect(
			await packageHash({
				...pkg,
				files: { ...pkg.files, "main.js": `${pkg.files["main.js"]} ` },
			}),
		).not.toBe(h);
		expect(await packageHash({ ...pkg, mainModule: "route.js" })).not.toBe(h);
	});

	it("ruleHash ignores id and last_updated; a missing description counts as empty", async () => {
		const r = {
			expression: "e",
			snippet_name: "n",
			description: "",
			enabled: true,
		};
		const h = await ruleHash(r);
		expect(
			await ruleHash({ ...r, id: "x", last_updated: "t" } as typeof r),
		).toBe(h);
		expect(
			await ruleHash({ expression: "e", snippet_name: "n", enabled: true }),
		).toBe(h);
		expect(await ruleHash({ ...r, enabled: false })).not.toBe(h);
		expect(await routeHash("h/*", "w")).not.toBe(await routeHash("h/*", "x"));
	});
});
