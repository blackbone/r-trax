// Scenario 02: two zones, a DNS list longer than one page, a wildcard hostname check, and an unproxied
// record told apart from a token without DNS Read.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type {
	ZoneDetailResponse,
	ZonesResponse,
} from "../../worker/api/schemas";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";

serveJwks();

const ZA = "1".repeat(32);
const ZB = "2".repeat(32);

beforeEach(async () => {
	await env.DB.prepare("DELETE FROM inventory_cache").run();
});

async function get<T>(path: string): Promise<T> {
	const res = await call("GET", path, { as: SERVICE });
	expect(res.status).toBe(200);
	return res.json<T>();
}

describe("scenario 02: zones and DNS", () => {
	it("lists both zones and checks hostnames independently of DNS size", async () => {
		const cf = fakeCloudflare([
			{
				id: ZA,
				name: "example.org",
				plan: "pro",
				dns: [
					{ type: "A", name: "a.example.org", proxied: true },
					{ type: "A", name: "b.example.org", proxied: true },
					{ type: "A", name: "c.example.org", proxied: true },
					{ type: "CNAME", name: "*.apps.example.org", proxied: true },
					{ type: "A", name: "mail.example.org", proxied: false },
				],
			},
			{ id: ZB, name: "example.net", plan: "free" },
		]);

		const zones = await get<ZonesResponse>("/zones");
		expect(zones.items.map((z) => z.name)).toEqual([
			"example.net",
			"example.org",
		]);
		expect(zones.complete).toBe(true);

		// Five records, fake DNS page size 2: one page is read and the list says it is truncated.
		const a = await get<ZoneDetailResponse>(`/zones/${ZA}/hosts`);
		expect(a.dns).toMatchObject({ status: "ok", truncated: true });
		expect(a.items.map((h) => h.hostname)).toEqual([
			"a.example.org",
			"b.example.org",
		]);

		// The targeted check sees records beyond the first page.
		const q = (h: string) =>
			get<ZoneDetailResponse>(`/zones/${ZA}/hosts?hostname=${h}`).then(
				(r) => r.check,
			);
		expect(await q("c.example.org")).toMatchObject({ status: "ok" });
		expect(await q("shop.apps.example.org")).toMatchObject({
			status: "wildcard",
			coveredBy: "*.apps.example.org",
		});
		expect(await q("mail.example.org")).toMatchObject({
			status: "not_proxied",
		});
		expect(await q("nothing.example.org")).toMatchObject({
			status: "no_record",
		});

		// Unproxied record vs a token without DNS Read: two different answers.
		cf.zone(ZA).deny.add("dns");
		const denied = await get<ZoneDetailResponse>(
			`/zones/${ZA}/hosts?refresh=true&hostname=mail.example.org`,
		);
		expect(denied.dns.status).toBe("permission_missing");
		expect(denied.check?.status).toBe("unknown");
		expect(denied.check?.message).toContain("DNS Read");

		const b = await get<ZoneDetailResponse>(`/zones/${ZB}/hosts`);
		expect(b.zone.name).toBe("example.net");
		expect(b.items).toEqual([]);
		expect(b.dns.truncated).toBe(false);
	});
});
