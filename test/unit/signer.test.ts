import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../worker/env";
import { encodeKey } from "../../worker/shared/route.js";
import { getSigner, signerKeys, signingKeys } from "../../worker/signer";
import { network } from "../helpers/network";

const profile = loadConfig(env).buckets.R2_WEB;
const AT = Date.UTC(2026, 11, 1, 12, 0, 0);

afterEach(() => vi.restoreAllMocks());

describe("signPut", () => {
	it("signs exactly host, if-none-match, content-type and content-length", async () => {
		const r = await getSigner(env, profile).signPut(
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
		const r = await getSigner(env, profile).signPut(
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
		const r = await getSigner(env, profile).signPut(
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
		const r = await getSigner(env, profile).signPut(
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
		const s = getSigner(env, profile);
		await s.signPut("a", { contentType: "text/plain" }, 1, 60, AT);
		const first = spy.mock.calls.length;
		await s.signPut("b", { contentType: "text/plain" }, 1, 60, AT);
		expect(spy.mock.calls.length - first).toBe(1);
		expect(first).toBeGreaterThan(1);
		expect(signingKeys.size).toBe(1);
	});

	it("throws signer_not_configured for an unknown profile or without its secrets", () => {
		expect(() => getSigner(env, { ...profile, signer: "NOPE" })).toThrowError(
			expect.objectContaining({ code: "signer_not_configured" }),
		);
		const e = {
			...env,
			R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY: "",
		} as unknown as Env;
		expect(() => getSigner(e, profile)).toThrowError(
			expect.objectContaining({
				code: "signer_not_configured",
				details: { binding: "R2_WEB" },
			}),
		);
	});
});

describe("multipart", () => {
	const OBJ = `${profile.s3Endpoint}/example-web/site/v1/big.bin`;
	const reply = (status: number, body = "") =>
		network.use(http.all(OBJ, () => new HttpResponse(body, { status })));
	const err = (code: string) => `<Error><Code>${code}</Code></Error>`;

	it("signPart signs only host and content-length and keeps partNumber/uploadId in the query", async () => {
		const r = await getSigner(env, profile).signPart(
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
		const s = getSigner(env, profile);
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
		const s = getSigner(env, profile);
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

describe("signing profile", () => {
	const credential = async (e: Env, signer: string | null) =>
		new URL(
			(
				await getSigner(e, { ...profile, signer }).signPut(
					"k",
					{ contentType: "text/plain" },
					1,
					60,
					AT,
				)
			).url,
		).searchParams.get("X-Amz-Credential");

	it("signs with DEFAULT when the bucket names no signer", async () => {
		expect(await credential(env, null)).toMatch(/^test\//);
		expect(signerKeys(env, undefined)).not.toBeTypeOf("string");
	});

	it("uses an explicit profile and never falls back to DEFAULT", async () => {
		const e = {
			...env,
			R2_SIGNER_X_ACCESS_KEY_ID: "x-key",
			R2_SIGNER_X_SECRET_ACCESS_KEY: "x-secret",
		} as unknown as Env;
		expect(await credential(e, "X")).toMatch(/^x-key\//);
		expect(signerKeys(env, "X")).toBe("secret_missing");
		expect(() => getSigner(env, { ...profile, signer: "X" })).toThrowError(
			expect.objectContaining({ code: "signer_not_configured" }),
		);
	});

	it("without DEFAULT secrets a bucket with no signer is no_profile and points to the R2 token", () => {
		const e = {
			...env,
			R2_SIGNER_DEFAULT_ACCESS_KEY_ID: "",
		} as unknown as Env;
		expect(signerKeys(e, null)).toBe("no_profile");
		expect(() => getSigner(e, { ...profile, signer: null })).toThrowError(
			expect.objectContaining({
				code: "signer_not_configured",
				message: expect.stringContaining("R2 token on the Setup page"),
			}),
		);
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
			expect(await getSigner(env, profile).uploadAccess()).toBe(want);
		}
		expect(seen[0].searchParams.get("list-type")).toBe("2");
		expect(seen[0].searchParams.get("max-keys")).toBe("1");
		network.use(http.get(LIST, () => HttpResponse.error()));
		expect(await getSigner(env, profile).uploadAccess()).toBe("unknown");
	});
});
