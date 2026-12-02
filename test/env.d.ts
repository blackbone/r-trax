// Bindings that exist only in the test environment (vitest.config.ts).
declare namespace Cloudflare {
	interface Env {
		TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
		R2_WEB: R2Bucket;
		R2_CONFIG: R2Bucket;
		R2_WEB_ALIAS: R2Bucket;
		// Optional in production (worker/env.ts defaults or secret()); set by vitest.config.ts.
		ADMIN_HOSTNAME: string;
		CF_ACCOUNT_ID: string;
		WORKER_NAME: string;
		BUCKETS: object;
		R2_SIGNER_DEFAULT_ACCESS_KEY_ID: string;
		R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY: string;
		CF_API_TOKEN: string;
		ROUTE_CACHE_SECONDS: number;
	}
}
