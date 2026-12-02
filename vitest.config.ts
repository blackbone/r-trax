import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Stands in for the static-assets binding: answers every request with the SPA shell.
const assetsStub = () =>
	new Response("<!doctype html><title>r-trax</title>", {
		headers: { "content-type": "text/html" },
	});

// Kept separate from vite.config.ts: contains neither cloudflare() nor react().
export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			// Not read from wrangler.jsonc: the tests bring their own buckets and variables.
			main: "./worker/index.ts",
			miniflare: {
				compatibilityDate: "2026-11-30",
				d1Databases: ["DB"],
				r2Buckets: ["R2_WEB", "R2_CONFIG", "R2_WEB_ALIAS"],
				serviceBindings: {
					ASSETS: assetsStub,
				},
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations("./migrations"),
					ADMIN_HOSTNAME: "admin.test",
					ACCESS_TEAM_DOMAIN: "https://team.test",
					ACCESS_AUD: "test-aud",
					CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					WORKER_NAME: "r-trax",
					CF_API_TOKEN: "test-token",
					R2_SIGNER_DEFAULT_ACCESS_KEY_ID: "test",
					R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY: "test",
					BUCKETS: {
						R2_WEB: {
							bucket: "example-web",
							signer: "DEFAULT",
							publicOrigin: "https://web-origin.test",
						},
						R2_CONFIG: { bucket: "example-config", signer: "DEFAULT" },
						// Same physical bucket as R2_WEB (alias detection).
						R2_WEB_ALIAS: { bucket: "example-web", signer: "DEFAULT" },
					},
					// 6 MiB / 5 MiB: multipart with an 11 MiB object.
					UPLOAD_SINGLE_MAX_BYTES: 6291456,
					UPLOAD_PART_BYTES: 5242880,
					// Small numbers force batching and multi-step operations.
					UPLOAD_URLS_PER_REQUEST: 5,
					STEP_BUDGET: 12,
					// Delivery reads D1 on every request, so tests see live config changes at once.
					ROUTE_CACHE_SECONDS: 0,
				},
			},
		})),
	],
	test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/setup.ts"] },
});
