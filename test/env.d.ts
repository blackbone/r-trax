// Bindings that exist only in the test environment (vitest.config.ts).
declare namespace Cloudflare {
	interface Env {
		TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
		R2_WEB_ALIAS: R2Bucket;
	}
}
