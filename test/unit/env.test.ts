import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { loadConfig, routeCacheSeconds, secret } from "../../worker/env";
import { validateRelativePath } from "../../worker/paths";

describe("loadConfig", () => {
	it("derives bucket profiles and effective limits", () => {
		const cfg = loadConfig(env);
		expect(cfg.buckets.R2_WEB).toEqual({
			binding: "R2_WEB",
			bucket: "example-web",
			accountId: env.CF_ACCOUNT_ID,
			jurisdiction: "default",
			identity: `${env.CF_ACCOUNT_ID}/default/example-web`,
			s3Endpoint: `https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
			publicOrigin: "https://web-origin.test",
		});
		expect(cfg.buckets.R2_WEB_ALIAS.identity).toBe(cfg.buckets.R2_WEB.identity);
		expect(cfg.upload.urlsPerRequest).toBe(5);
		expect(cfg.routeCacheSeconds).toBe(0);
		expect(loadConfig(env)).toBe(cfg); // memoised
	});

	it("caps urlsPerRequest by STEP_BUDGET + 15 and reads JSON strings", () => {
		const cfg = loadConfig({
			...env,
			UPLOAD_URLS_PER_REQUEST: "1000",
			STEP_BUDGET: "8",
			// An old `signer` key is ignored, not an error.
			BUCKETS: '{"R2_X":{"bucket":"x","jurisdiction":"eu","signer":"OLD"}}',
		} as unknown as Env);
		expect(cfg.upload.urlsPerRequest).toBe(23);
		expect(cfg.buckets.R2_X).not.toHaveProperty("signer");
		expect(cfg.buckets.R2_X.s3Endpoint).toBe(
			`https://${env.CF_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`,
		);
	});

	it("names invalid settings without their values", () => {
		const bad = {
			...env,
			BUCKETS: { R2_X: { bucket: "", publicOrigin: "http://x/path" } },
			STEP_BUDGET: 2,
		};
		try {
			loadConfig(bad as unknown as Env);
			expect.unreachable();
		} catch (e) {
			expect(e).toMatchObject({
				code: "setup_incomplete",
				status: 503,
				details: { missing: ["BUCKETS", "STEP_BUDGET"] },
			});
			expect((e as Error).message).not.toContain("http://x/path");
		}
	});

	it("clamps ROUTE_CACHE_SECONDS and reads secrets by name only", () => {
		expect([
			routeCacheSeconds(undefined),
			routeCacheSeconds("abc"),
			routeCacheSeconds(999),
			routeCacheSeconds(-1),
		]).toEqual([60, 60, 300, 0]);
		expect(secret(env, "CF_R2_TOKEN")).toBe("test-r2-token");
		expect(secret(env, "CF_NOPE")).toBeUndefined();
	});
});

describe("validateRelativePath", () => {
	const t = { storagePrefix: "p/", version: "v1", pinned: "tagged" as const };
	it("returns valid paths unchanged and throws invalid_path with the reason", () => {
		expect(validateRelativePath("a b/ü%.txt", t)).toBe("a b/ü%.txt");
		expect(() => validateRelativePath("a/../b", t)).toThrow(
			expect.objectContaining({
				code: "invalid_path",
				details: { path: "a/../b", reason: "dot_segment" },
			}),
		);
	});
});
