import { env } from "cloudflare:workers";
import { loadConfig } from "../../worker/env";

export const ZONE = "0123456789abcdef0123456789abcdef";

export type SeedTrack = {
	id: string;
	binding?: string;
	prefix?: string;
	pointerFile?: string;
	hostname?: string;
	mount?: string;
	suffix?: string;
	stripSuffix?: boolean;
	indexFile?: string | null;
	pinned?: "tagged" | "numeric";
	/** Overrides the identity recorded at save time (simulates a remapped binding). */
	identity?: string;
};

export function configOf(t: SeedTrack) {
	return {
		storage: {
			binding: t.binding ?? "R2_WEB",
			prefix: t.prefix ?? `${t.id}/`,
			pointerFile: t.pointerFile ?? "current",
		},
		route: {
			zoneId: ZONE,
			hostname: t.hostname ?? `${t.id}.example.org`,
			mount: t.mount ?? "/",
			suffix: t.suffix ?? "",
			stripSuffix: t.stripSuffix ?? true,
		},
		delivery: {
			mode: "worker" as const,
			pointerTtlSeconds: 60,
			indexFile: t.indexFile === undefined ? "index.html" : t.indexFile,
			pinnedPaths: t.pinned ?? "tagged",
		},
		enabled: true,
	};
}

/** A Worker-mode track whose revision 1 is applied (`accepted`), inserted with direct SQL. */
export async function seedFullTrack(t: SeedTrack) {
	const c = configOf(t);
	const json = JSON.stringify(c);
	const identity =
		t.identity ?? loadConfig(env).buckets[c.storage.binding].identity;
	await env.DB.prepare(
		`INSERT INTO tracks (id, short_id, name, binding, bucket_identity, storage_prefix, pointer_file, zone_id,
			hostname, mount, suffix, mode, config, applied_revision, live_config, live_zone_id, live_hostname,
			live_mount, live_suffix, live_mode, route_status, created_by_type, created_by_id, created_at, updated_at)
		 VALUES (?1, ?1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'worker', ?10, 1, ?10, ?6, ?7, ?8, ?9, 'worker',
			'accepted', 'system', 'test', 0, 0)`,
	)
		.bind(
			t.id,
			c.storage.binding,
			identity,
			c.storage.prefix,
			c.storage.pointerFile,
			ZONE,
			c.route.hostname,
			c.route.mount,
			c.route.suffix,
			json,
		)
		.run();
	return c;
}
