import { env, exports } from "cloudflare:workers";
import { mintJwt, type Principal } from "./access";

export const SERVICE: Principal = { commonName: "ci.access" };

/** Calls the Worker on the admin hostname: `call("GET", "/me", { as: { email } })`. */
export async function call(
	method: string,
	path: string,
	o: {
		as?: Principal;
		body?: unknown;
		headers?: Record<string, string>;
		base?: string;
	} = {},
): Promise<Response> {
	const headers = new Headers(o.headers);
	if (o.as) headers.set("Cf-Access-Jwt-Assertion", await mintJwt(o.as));
	if (o.body !== undefined) headers.set("Content-Type", "application/json");
	return exports.default.fetch(
		new Request(`${o.base ?? "https://admin.test"}/api/v1${path}`, {
			method,
			headers,
			body:
				o.body === undefined
					? undefined
					: typeof o.body === "string"
						? o.body
						: JSON.stringify(o.body),
		}),
	);
}

/** Direct SQL seeding of users, permissions and tracks. */
export async function seedUser(
	email: string,
	admin: boolean,
	tracks: Record<
		string,
		{ read: boolean; upload: boolean; activate: boolean }
	> = {},
): Promise<void> {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO users (email, is_admin, created_by, created_at, updated_at) VALUES (?1, ?2, 'test', 0, 0)",
		).bind(email, admin ? 1 : 0),
		...Object.entries(tracks).map(([t, p]) =>
			env.DB.prepare(
				"INSERT INTO user_track_permissions VALUES (?1, ?2, ?3, ?4, ?5)",
			).bind(email, t, +p.read, +p.upload, +p.activate),
		),
	]);
}

export async function seedTrack(id: string): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO tracks (id, short_id, name, binding, bucket_identity, storage_prefix, pointer_file, zone_id, hostname, mount, mode, config, created_by_type, created_by_id, created_at, updated_at)
		 VALUES (?1, ?1, ?1, 'R2_WEB', 'acc/default/example-web', ?1 || '/', 'current', 'zone', ?1 || '.example.test', '/', 'worker', '{}', 'user', 'test', 0, 0)`,
	)
		.bind(id)
		.run();
}
