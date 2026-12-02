import { env } from "cloudflare:workers";
import { AwsV4Signer } from "aws4fetch";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyToken } from "../../worker/cloudflare";
import { loadConfig } from "../../worker/env";
import { encodeKey } from "../../worker/shared/route.js";
import { getSigner, signingKeys } from "../../worker/signer";
import { TOKEN_ID } from "../helpers/cloudflare";
import { network } from "../helpers/network";

const cfg = loadConfig(env);
const deps = { env, cfg, log: () => {} };
const profile = cfg.buckets.R2_WEB;
const API = "https://api.cloudflare.com/client/v4";
const AT = Date.UTC(2026, 11, 1, 12, 0, 0);

afterEach(() => vi.restoreAllMocks());

describe("signPut", () => {
	it("signs exactly host, if-none-match, content-type and content-length", async () => {
		const r = await (await getSigner(deps, profile)).signPut(
			"site/v1/a.txt",
			{ contentType: "text/plain" },
			5,
			900,
			AT,
		);
		const u = new URL(r.url);
		expect(r.method).toBe("PUT");
		expect(r.headers).toEqual({
			"If-None-Match": "*",
			"Content-Type": "text/plain",
			"Content-Length": "5",
		});
		expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe(
			"content-length;content-type;host;if-none-match",
		);
		expect(u.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
		expect(u.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
	});

	it("adds every provided metadata header to the signed set and to the returned headers", async () => {
		const r = await (await getSigner(deps, profile)).signPut(
			"k",
			{
				contentType: "text/html",
				cacheControl: "no-cache",
				contentEncoding: "gzip",
				contentDisposition: "inline",
				contentLanguage: "en",
			},
			0,
			60,
			AT,
		);
		expect(Object.keys(r.headers)).toEqual([
			"If-None-Match",
			"Content-Type",
			"Content-Length",
			"Cache-Control",
			"Content-Encoding",
			"Content-Disposition",
			"Content-Language",
		]);
		expect(new URL(r.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
			"cache-control;content-disposition;content-encoding;content-language;content-length;content-type;host;if-none-match",
		);
	});

	it("puts the key into the URL path with encodeKey, under the bucket", async () => {
		const key = "site/v1/a b/ü%+#?.txt";
		const r = await (await getSigner(deps, profile)).signPut(
			key,
			{ contentType: "text/plain" },
			1,
			60,
			AT,
		);
		const u = new URL(r.url);
		expect(u.origin).toBe(profile.s3Endpoint);
		expect(u.pathname).toBe(`/example-web/${encodeKey(key)}`);
	});

	it("expires after the TTL, counted from the signing time", async () => {
		const r = await (await getSigner(deps, profile)).signPut(
			"k",
			{ contentType: "text/plain" },
			1,
			900,
			AT,
		);
		const q = new URL(r.url).searchParams;
		expect(q.get("X-Amz-Expires")).toBe("900");
		expect(q.get("X-Amz-Date")).toBe("20261201T120000Z");
		expect(r.expiresAt).toBe(AT + 900_000);
	});

	it("reuses the derived signing key across URLs", async () => {
		signingKeys.clear();
		const spy = vi.spyOn(crypto.subtle, "sign");
		const s = await getSigner(deps, profile);
		await s.signPut("a", { contentType: "text/plain" }, 1, 60, AT);
		const first = spy.mock.calls.length;
		await s.signPut("b", { contentType: "text/plain" }, 1, 60, AT);
		expect(spy.mock.calls.length - first).toBe(1);
		expect(first).toBeGreaterThan(1);
		expect(signingKeys.size).toBe(1);
	});

	it("throws signer_not_configured when CF_R2_TOKEN is missing or rejected", async () => {
		const missing = { ...env, CF_R2_TOKEN: "" } as unknown as Env;
		await expect(
			getSigner({ ...deps, env: missing }, profile),
		).rejects.toMatchObject({
			code: "signer_not_configured",
			details: { binding: "R2_WEB" },
			message: expect.stringContaining("wrangler secret put CF_R2_TOKEN"),
		});
		network.use(
			http.get(`${API}/user/tokens/verify`, () =>
				HttpResponse.json({ success: false }, { status: 401 }),
			),
			http.get(`${API}/accounts/:account/tokens/verify`, () =>
				HttpResponse.json({ success: false }, { status: 401 }),
			),
		);
		const bad = { ...env, CF_R2_TOKEN: "revoked-token" } as unknown as Env;
		const e = await getSigner({ ...deps, env: bad }, profile).catch((x) => x);
		expect(e).toMatchObject({
			code: "signer_not_configured",
			message: expect.stringContaining("does not accept CF_R2_TOKEN"),
		});
		expect(JSON.stringify(e)).not.toContain("revoked-token");
	});
});

describe("multipart", () => {
	const OBJ = `${profile.s3Endpoint}/example-web/site/v1/big.bin`;
	const reply = (status: number, body = "") =>
		network.use(http.all(OBJ, () => new HttpResponse(body, { status })));
	const err = (code: string) => `<Error><Code>${code}</Code></Error>`;

	it("signPart signs only host and content-length and keeps partNumber/uploadId in the query", async () => {
		const r = await (await getSigner(deps, profile)).signPart(
			"site/v1/big.bin",
			"r2-id",
			2,
			5242880,
			900,
			AT,
		);
		const q = new URL(r.url).searchParams;
		expect(r.headers).toEqual({ "Content-Length": "5242880" });
		expect(q.get("partNumber")).toBe("2");
		expect(q.get("uploadId")).toBe("r2-id");
		expect(q.get("X-Amz-SignedHeaders")).toBe("content-length;host");
		expect(r.expiresAt).toBe(AT + 900_000);
	});

	it("listParts reads number, size and ETag of every part; 404 is no_such_upload", async () => {
		let seen: URL | null = null;
		network.use(
			http.get(OBJ, ({ request }) => {
				seen = new URL(request.url);
				return new HttpResponse(
					'<ListPartsResult><PartNumberMarker>0</PartNumberMarker><Part><PartNumber>1</PartNumber><LastModified>x</LastModified><ETag>&quot;e1&quot;</ETag><Size>5</Size></Part><Part><PartNumber>2</PartNumber><ETag>"e2"</ETag><Size>3</Size></Part></ListPartsResult>',
				);
			}),
		);
		const s = await getSigner(deps, profile);
		expect(await s.listParts("site/v1/big.bin", "r2-id")).toEqual([
			{ partNumber: 1, size: 5, etag: '"e1"' },
			{ partNumber: 2, size: 3, etag: '"e2"' },
		]);
		const q = (seen as unknown as URL).searchParams;
		expect(q.get("uploadId")).toBe("r2-id");
		expect(q.get("max-parts")).toBe("1000");
		reply(404, err("NoSuchUpload"));
		expect(await s.listParts("site/v1/big.bin", "r2-id")).toBe(
			"no_such_upload",
		);
		reply(500);
		await expect(s.listParts("site/v1/big.bin", "r2-id")).rejects.toMatchObject(
			{
				code: "provider_unavailable",
			},
		);
	});

	it("completeMultipart sends If-None-Match: * and maps every R2 answer", async () => {
		let headers: Headers | null = null;
		let body = "";
		network.use(
			http.post(OBJ, async ({ request }) => {
				headers = request.headers;
				body = await request.text();
				return new HttpResponse("<CompleteMultipartUploadResult/>");
			}),
		);
		const s = await getSigner(deps, profile);
		const parts = [{ partNumber: 1, size: 5, etag: '"e1"' }];
		const done = () => s.completeMultipart("site/v1/big.bin", "r2-id", parts);
		expect(await done()).toBe("completed");
		expect((headers as unknown as Headers).get("if-none-match")).toBe("*");
		expect((headers as unknown as Headers).get("authorization")).toMatch(
			/^AWS4-HMAC-SHA256 /,
		);
		expect(body).toBe(
			"<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;e1&quot;</ETag></Part></CompleteMultipartUpload>",
		);
		for (const [status, text, result] of [
			[412, err("PreconditionFailed"), "exists"],
			[404, err("NoSuchUpload"), "no_such_upload"],
			[400, err("InvalidPart"), "invalid_parts"],
			[400, err("InvalidPartOrder"), "invalid_parts"],
			[400, err("EntityTooSmall"), "invalid_parts"],
		] as const) {
			reply(status, text);
			expect(await done()).toBe(result);
		}
		for (const [status, text] of [
			[503, ""],
			[200, err("InternalError")],
			[400, err("MalformedXML")],
		] as const) {
			reply(status, text);
			await expect(done()).rejects.toMatchObject({
				code: "provider_unavailable",
			});
		}
		network.use(http.post(OBJ, () => HttpResponse.error()));
		await expect(done()).rejects.toMatchObject({
			code: "provider_unavailable",
		});
	});
});

describe("keys from CF_R2_TOKEN", () => {
	it("signs with the token id and the lowercase hex SHA-256 of the token value", async () => {
		const r = await (await getSigner(deps, profile)).signPut(
			"k",
			{ contentType: "text/plain" },
			1,
			60,
			AT,
		);
		const q = new URL(r.url).searchParams;
		expect(q.get("X-Amz-Credential")).toMatch(new RegExp(`^${TOKEN_ID}/`));
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode("test-r2-token"),
		);
		const secretAccessKey = [...new Uint8Array(digest)]
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
		const url = new URL(`${profile.s3Endpoint}/example-web/k`);
		url.searchParams.set("X-Amz-Expires", "60");
		const want = await new AwsV4Signer({
			method: "PUT",
			url: url.toString(),
			headers: r.headers,
			accessKeyId: TOKEN_ID,
			secretAccessKey,
			service: "s3",
			region: "auto",
			datetime: "20261201T120000Z",
			signQuery: true,
			allHeaders: true,
		}).sign();
		expect(q.get("X-Amz-Signature")).toBe(
			want.url.searchParams.get("X-Amz-Signature"),
		);
	});
});

describe("verifyToken", () => {
	const seen: string[] = [];
	const answer = (user: number | object, account: number | object) => {
		seen.length = 0;
		const reply = (a: number | object) =>
			typeof a === "number"
				? HttpResponse.json({ success: false }, { status: a })
				: HttpResponse.json({ success: true, result: a });
		network.use(
			http.get(`${API}/user/tokens/verify`, () => {
				seen.push("user");
				return reply(user);
			}),
			http.get(`${API}/accounts/:account/tokens/verify`, ({ params }) => {
				seen.push(`account:${params.account}`);
				return reply(account);
			}),
		);
	};
	const logged: string[] = [];
	const check = (token: string) =>
		verifyToken(
			{ CF_R2_TOKEN: token } as unknown as Env,
			"CF_R2_TOKEN",
			"acc",
			(_l, event, fields) => logged.push(JSON.stringify({ event, fields })),
		);
	const active = { id: "token-id-1", status: "active" };

	it("asks the account endpoint first for cfat_ tokens, else the user endpoint, the other one on a 4xx", async () => {
		answer(active, active);
		expect(await check("cfat_one")).toEqual({ status: "ok", id: "token-id-1" });
		expect(seen).toEqual(["account:acc"]);
		answer(active, active);
		expect(await check("plain-one")).toEqual({
			status: "ok",
			id: "token-id-1",
		});
		expect(seen).toEqual(["user"]);
		answer(active, 401);
		expect((await check("cfat_two")).status).toBe("ok");
		expect(seen).toEqual(["account:acc", "user"]);
		answer(403, active);
		expect((await check("plain-two")).status).toBe("ok");
		expect(seen).toEqual(["user", "account:acc"]);
		answer(404, 404);
		expect((await check("plain-gone")).status).toBe("rejected");
		expect(logged.join()).not.toMatch(/plain-|cfat_|token-id-1/);
	});

	it("disabled, expired and 5xx are rejected, without trying the other endpoint", async () => {
		for (const [token, user] of [
			["plain-disabled", { id: "x", status: "disabled" }],
			["plain-expired", { id: "x", status: "expired" }],
			["plain-down", 503],
		] as const) {
			answer(user, active);
			expect(await check(token)).toEqual({ status: "rejected" });
			expect(seen).toEqual(["user"]);
		}
		expect(
			await verifyToken({} as Env, "CF_R2_TOKEN", "acc", () => {}),
		).toEqual({ status: "missing" });
	});

	it("keeps success for the isolate and retries a failure after 60 seconds", async () => {
		answer(active, active);
		await check("plain-cached");
		answer(503, 503);
		expect((await check("plain-cached")).status).toBe("ok");
		expect(seen).toEqual([]);
		expect((await check("plain-flaky")).status).toBe("rejected");
		answer(active, active);
		expect((await check("plain-flaky")).status).toBe("rejected");
		expect(seen).toEqual([]);
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
		expect((await check("plain-flaky")).status).toBe("ok");
		expect(seen).toEqual(["user"]);
		vi.spyOn(Date, "now").mockReturnValue(now + 10 * 86_400_000);
		answer(503, 503);
		expect((await check("plain-cached")).status).toBe("ok");
	});
});

describe("uploadAccess", () => {
	const LIST = `${profile.s3Endpoint}/example-web`;

	it("maps 200 / 403 / other / network failure to reachable / not_in_token / unknown", async () => {
		const seen: URL[] = [];
		for (const [status, want] of [
			[200, "reachable"],
			[403, "not_in_token"],
			[404, "unknown"],
			[500, "unknown"],
		] as const) {
			network.use(
				http.get(LIST, ({ request }) => {
					seen.push(new URL(request.url));
					return new HttpResponse("", { status });
				}),
			);
			expect(await (await getSigner(deps, profile)).uploadAccess()).toBe(want);
		}
		expect(seen[0].searchParams.get("list-type")).toBe("2");
		expect(seen[0].searchParams.get("max-keys")).toBe("1");
		network.use(http.get(LIST, () => HttpResponse.error()));
		expect(await (await getSigner(deps, profile)).uploadAccess()).toBe(
			"unknown",
		);
	});
});
