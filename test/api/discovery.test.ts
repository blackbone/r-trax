import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BucketInfo } from "../../worker/api/schemas";
import worker from "../../worker/index";
import { mintJwt, serveJwks } from "../helpers/access";
import { SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";
import { network } from "../helpers/network";
import { input, zones } from "../helpers/tracks";

serveJwks();

const SETTINGS = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/r-trax/settings`;
const ctx = {
	waitUntil: () => {},
	passThroughOnException: () => {},
	props: {},
} as unknown as ExecutionContext;

afterEach(() => vi.restoreAllMocks());

/** The test env plus R2_EXTRA, an R2 binding with no bucket in BUCKETS. Each call is a new isolate cache key. */
const envWith = (o: Record<string, unknown> = {}) =>
	({ ...env, R2_EXTRA: env.R2_CONFIG, ...o }) as unknown as Env;

/** Answers the Worker settings call with `answer` and counts the calls. */
function settings(answer: () => Response) {
	const calls = { n: 0 };
	network.use(
		http.get(SETTINGS, () => {
			calls.n++;
			return answer();
		}),
	);
	return calls;
}
const bindings = (...b: unknown[]) =>
	HttpResponse.json({ success: true, errors: [], result: { bindings: b } });
const extra = (o: Record<string, unknown> = {}) => ({
	type: "r2_bucket",
	name: "R2_EXTRA",
	bucket_name: "extra-bucket",
	...o,
});

async function admin(e: Env, method: string, path: string, body?: unknown) {
	return worker.fetch(
		new Request(`https://admin.test/api/v1${path}`, {
			method,
			headers: {
				"Cf-Access-Jwt-Assertion": await mintJwt(SERVICE),
				...(body !== undefined && { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		e,
		ctx,
	);
}
async function bucket(e: Env, name = "R2_EXTRA"): Promise<BucketInfo> {
	const res = await admin(e, "GET", "/buckets");
	expect(res.status).toBe(200);
	const { items } = await res.json<{ items: BucketInfo[] }>();
	return items.find((b) => b.binding === name) as BucketInfo;
}

describe("bucket names learned from the Cloudflare API", () => {
	it("maps an undescribed binding, caches the answer and creates a track on it", async () => {
		const e = envWith();
		fakeCloudflare(zones());
		const calls = settings(() =>
			bindings({ type: "d1", name: "DB" }, extra({ jurisdiction: "eu" })),
		);
		expect(await bucket(e)).toMatchObject({
			status: "ok",
			bucket: "extra-bucket",
			jurisdiction: "eu",
			signer: "no_profile",
		});
		const res = await admin(
			e,
			"POST",
			"/tracks",
			input({ id: "disc", binding: "R2_EXTRA" }),
		);
		expect(res.status).toBe(201);
		const row = await env.DB.prepare(
			"SELECT bucket_identity FROM tracks WHERE id = 'disc'",
		).first<{ bucket_identity: string }>();
		expect(row?.bucket_identity).toBe(`${env.CF_ACCOUNT_ID}/eu/extra-bucket`);
		await bucket(e);
		expect(calls.n).toBe(1);
	});

	it("merges a BUCKETS entry without bucket; its values win", async () => {
		const e = envWith({
			BUCKETS: {
				...(env.BUCKETS as object),
				R2_EXTRA: { signer: "DEFAULT", jurisdiction: "us" },
			},
		});
		settings(() => bindings(extra({ jurisdiction: "eu" })));
		expect(await bucket(e)).toMatchObject({
			status: "ok",
			bucket: "extra-bucket",
			jurisdiction: "us",
			signer: "configured",
		});
	});

	it("makes no call when every binding is described, or without authentication", async () => {
		const calls = settings(() => bindings());
		expect(
			(await bucket(envWith({ R2_EXTRA: undefined }), "R2_WEB")).status,
		).toBe("ok");
		const res = await worker.fetch(
			new Request("https://admin.test/api/v1/buckets"),
			envWith(),
			ctx,
		);
		expect(res.status).toBe(401);
		const pub = await worker.fetch(
			new Request("https://www.example.test/x"),
			envWith(),
			ctx,
		);
		await pub.text();
		expect(calls.n).toBe(0);
	});

	it.each([
		[403, "token_permission_missing"],
		[401, "token_permission_missing"],
		[404, "worker_not_found"],
		[500, "cloudflare_unavailable"],
	])(
		"HTTP %i leaves the binding unmapped with %s, retried after 60 s",
		async (status, reason) => {
			const e = envWith();
			const calls = settings(() =>
				HttpResponse.json(
					{ success: false, errors: [{ code: 1 }] },
					{ status },
				),
			);
			const b = await bucket(e);
			expect(b.status).toBe("unmapped");
			expect(b.reasons.filter((r) => r === reason || r === "unmapped")).toEqual(
				["unmapped", reason],
			);
			await bucket(e);
			expect(calls.n).toBe(1);
			const t = Date.now() + 61_000;
			vi.spyOn(Date, "now").mockReturnValue(t);
			await bucket(e);
			expect(calls.n).toBe(2);
		},
	);

	it("reports a missing token or account id without a call", async () => {
		const calls = settings(() => bindings(extra()));
		expect((await bucket(envWith({ CF_API_TOKEN: "" }))).reasons).toContain(
			"no_api_token",
		);
		expect((await bucket(envWith({ CF_ACCOUNT_ID: "" }))).reasons).toContain(
			"no_account_id",
		);
		expect(calls.n).toBe(0);
	});

	it("leaves fedramp-high and bindings missing from the answer unmapped, without a reason", async () => {
		settings(() => bindings(extra({ jurisdiction: "fedramp-high" })));
		const b = await bucket(envWith());
		expect(b).toMatchObject({ status: "unmapped", bucket: null });
		expect(b.reasons[0]).toBe("unmapped");
		expect(b.reasons).not.toContain("cloudflare_unavailable");
		settings(() => bindings());
		const m = await bucket(envWith());
		expect(m.status).toBe("unmapped");
		expect(m.reasons).toEqual([
			"unmapped",
			"no_signer_profile",
			"no_public_origin",
		]);
	});
});
