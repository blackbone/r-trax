import { z } from "zod";
import type { Identity } from "./auth";
import { ApiError } from "./errors";
import type { LogFields } from "./log";

/**
 * True only in the Vite dev server and under Vitest. `vite build` replaces `import.meta.env.DEV`
 * with `false`; a bundle built without Vite has no `import.meta.env` and evaluates to `false`.
 * This is the ONLY definition of the dev flag (architecture §6.4).
 */
export const IS_DEV: boolean = import.meta.env?.DEV === true;

/** Hostnames that count as the admin hostname when IS_DEV is true. */
export const LOCAL_HOSTS: ReadonlySet<string> = new Set([
	"localhost",
	"127.0.0.1",
	"[::1]",
]);

export const DEV_EMAIL = "dev@example.org";

export type BucketProfile = {
	binding: string;
	bucket: string;
	accountId: string;
	jurisdiction: "default" | "eu" | "fedramp" | "us";
	identity: string;
	s3Endpoint: string;
	signer: string | null;
	publicOrigin: string | null;
};

export type Config = {
	adminHostname: string;
	accessTeamDomain: string;
	accessAud: string;
	accountId: string;
	workerName: string;
	buckets: Record<string, BucketProfile>;
	/** Raw BUCKETS entries; one without `bucket` is completed from the Cloudflare API (storage.ts). */
	bucketEntries: Record<string, BucketEntry>;
	/** Why the bucket names of undescribed R2 bindings could not be learned; null = not needed or learned. */
	discoveryFailure: string | null;
	upload: {
		singleMaxBytes: number;
		partBytes: number;
		urlTtlSeconds: number;
		/** Effective value: min(UPLOAD_URLS_PER_REQUEST, STEP_BUDGET + 15). */
		urlsPerRequest: number;
	};
	stepBudget: number;
	verifyPagesPerStep: number;
	routeCacheSeconds: number;
};

export type Actor = {
	actorType: "user" | "service" | "system" | "external";
	actorId: string;
};

export type Ctx = {
	env: Env;
	cfg: Config;
	db: D1Database;
	id: Identity;
	requestId: string;
	log: (
		level: "info" | "warn" | "error",
		event: string,
		fields?: LogFields,
	) => void;
	waitUntil: (p: Promise<unknown>) => void;
};

export const LIMITS = {
	bodyBytes: 2 * 1024 * 1024,
	pageDefault: 100,
	pageMax: 500,
	keyBytes: 1024,
	nameChars: 100,
	prefixBytes: 512,
	mountChars: 256,
	suffixChars: 64,
	maxParts: 1000,
	urlsPerRequestMax: 1000,
	overheadUnits: 20,
	leaseTtlMs: 60_000,
	idempotencyTtlMs: 24 * 3600_000,
	inventoryTtlMs: 300_000,
	cfTimeoutMs: 10_000,
} as const;

const MiB = 1024 * 1024;

/** Optional secrets are not part of Env; this is the only accessor. */
export function secret(env: Env, name: string): string | undefined {
	const v = (env as unknown as Record<string, unknown>)[name];
	return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * The admin UI and API hostname test. ADMIN_HOSTNAME set: only that hostname. Empty: the Worker's
 * own *.workers.dev hostname. Either way every admin request still needs a verified Access JWT.
 */
export function isAdminHostname(host: string, adminHostname: string): boolean {
	return adminHostname !== ""
		? host === adminHostname
		: host.endsWith(".workers.dev");
}

/** ROUTE_CACHE_SECONDS: clamped to 0..300, non-numeric → 60 (also parsed by delivery without loadConfig). */
export function routeCacheSeconds(raw: unknown): number {
	const n = Number(raw ?? 60);
	return Number.isFinite(n) ? Math.min(300, Math.max(0, n)) : 60;
}

const int = (min: number, max: number, dflt: number) =>
	z.coerce.number().int().min(min).max(max).default(dflt);
const str = z.string().default("");

export type BucketEntry = z.infer<typeof BucketEntry>;
const BucketEntry = z.object({
	bucket: z.string().min(1).optional(),
	jurisdiction: z.enum(["eu", "fedramp", "us"]).optional(),
	accountId: z.string().min(1).optional(),
	signer: z
		.string()
		.regex(/^[A-Z][A-Z0-9_]*$/)
		.optional(),
	publicOrigin: z
		.string()
		.refine((s) => {
			try {
				const u = new URL(s);
				return u.protocol === "https:" && u.origin === s.replace(/\/$/, "");
			} catch {
				return false;
			}
		})
		.optional(),
});

const Vars = z.object({
	ADMIN_HOSTNAME: str,
	ACCESS_TEAM_DOMAIN: str,
	ACCESS_AUD: str,
	CF_ACCOUNT_ID: str,
	// Must equal the deployed Worker name (wrangler.jsonc "name"); the Worker cannot learn it.
	WORKER_NAME: z.string().default("r-trax"),
	BUCKETS: z.preprocess(
		(v) => (typeof v === "string" ? JSON.parse(v) : (v ?? {})),
		z.record(z.string(), BucketEntry),
	),
	UPLOAD_SINGLE_MAX_BYTES: int(1, 5 * 1024 * MiB - 5 * MiB, 512 * MiB),
	UPLOAD_PART_BYTES: int(5 * MiB, 5 * 1024 * MiB, 64 * MiB),
	UPLOAD_URL_TTL_SECONDS: int(60, 604800, 900),
	UPLOAD_URLS_PER_REQUEST: int(1, LIMITS.urlsPerRequestMax, 25),
	STEP_BUDGET: int(8, 1000, 28),
	VERIFY_PAGES_PER_STEP: int(1, 100, 1),
});

/** The profile of `binding`; `bucket` and `fallback` (jurisdiction) are used where the entry names none. */
export function bucketProfile(
	binding: string,
	b: BucketEntry,
	bucket: string,
	defaultAccountId: string,
	fallback?: BucketEntry["jurisdiction"],
): BucketProfile {
	const accountId = b.accountId ?? defaultAccountId;
	const j = b.jurisdiction ?? fallback;
	return {
		binding,
		bucket: b.bucket ?? bucket,
		accountId,
		jurisdiction: j ?? "default",
		identity: `${accountId}/${j ?? "default"}/${b.bucket ?? bucket}`,
		s3Endpoint: `https://${accountId}${j ? `.${j}` : ""}.r2.cloudflarestorage.com`,
		signer: b.signer ?? null,
		publicOrigin: b.publicOrigin?.replace(/\/$/, "") ?? null,
	};
}

const memo = new WeakMap<object, Config>();

/** zod-validated, memoised per isolate. Throws ApiError("setup_incomplete", …, { missing }) — names only, never values. */
export function loadConfig(env: Env): Config {
	const hit = memo.get(env);
	if (hit) return hit;
	const raw = env as unknown as Record<string, unknown>;
	let parsed: z.infer<typeof Vars>;
	try {
		parsed = Vars.parse(raw);
	} catch (e) {
		const missing =
			e instanceof z.ZodError
				? [...new Set(e.issues.map((i) => String(i.path[0])))]
				: ["BUCKETS"];
		throw new ApiError(
			"setup_incomplete",
			`The Worker configuration is invalid: check ${missing.join(", ")} in wrangler.jsonc and deploy again.`,
			{ missing },
		);
	}
	const buckets: Record<string, BucketProfile> = {};
	for (const [binding, b] of Object.entries(parsed.BUCKETS))
		if (b.bucket)
			buckets[binding] = bucketProfile(
				binding,
				b,
				b.bucket,
				parsed.CF_ACCOUNT_ID,
			);
	const cfg: Config = {
		adminHostname: parsed.ADMIN_HOSTNAME.toLowerCase(),
		// "team.cloudflareaccess.com" and "https://team.cloudflareaccess.com/" both mean the issuer origin.
		accessTeamDomain: parsed.ACCESS_TEAM_DOMAIN.trim()
			.replace(/\/$/, "")
			.replace(/^(?!https:\/\/)(?=.)/, "https://"),
		accessAud: parsed.ACCESS_AUD,
		accountId: parsed.CF_ACCOUNT_ID,
		workerName: parsed.WORKER_NAME,
		buckets,
		bucketEntries: parsed.BUCKETS,
		discoveryFailure: null,
		upload: {
			singleMaxBytes: parsed.UPLOAD_SINGLE_MAX_BYTES,
			partBytes: parsed.UPLOAD_PART_BYTES,
			urlTtlSeconds: parsed.UPLOAD_URL_TTL_SECONDS,
			urlsPerRequest: Math.min(
				parsed.UPLOAD_URLS_PER_REQUEST,
				parsed.STEP_BUDGET + 15,
			),
		},
		stepBudget: parsed.STEP_BUDGET,
		verifyPagesPerStep: parsed.VERIFY_PAGES_PER_STEP,
		routeCacheSeconds: routeCacheSeconds(raw.ROUTE_CACHE_SECONDS),
	};
	memo.set(env, cfg);
	return cfg;
}
