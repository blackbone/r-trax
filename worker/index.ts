import { api } from "./api/app";
import { assertAccessConfigured, devIdentity, verifyAccessJwt } from "./auth";
import { handlePublic } from "./delivery";
import { IS_DEV, LOCAL_HOSTS, loadConfig } from "./env";
import { ApiError } from "./errors";

function isAdminHost(host: string, env: Env): boolean {
	const admin = env.ADMIN_HOSTNAME.toLowerCase();
	return (admin !== "" && host === admin) || (IS_DEV && LOCAL_HOSTS.has(host));
}

const text = (status: number, body: string, headers?: HeadersInit) =>
	new Response(body, {
		status,
		headers: {
			"Content-Type": "text/plain",
			"Cache-Control": "no-store",
			...headers,
		},
	});

async function handleAdmin(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	if (new URL(request.url).pathname.startsWith("/api/")) {
		return api.fetch(request, env, ctx);
	}
	// SPA shell and static assets (architecture §2): Access JWT (no D1 lookup) or the dev identity.
	if (request.method !== "GET" && request.method !== "HEAD")
		return text(405, "Method Not Allowed", { Allow: "GET, HEAD" });
	if (!devIdentity(request)) {
		try {
			const cfg = loadConfig(env);
			assertAccessConfigured(cfg);
			await verifyAccessJwt(request, cfg);
		} catch (e) {
			if (e instanceof ApiError && e.code === "setup_incomplete")
				return text(503, `r-trax setup incomplete. ${e.message}`);
			return text(401, "Unauthorized");
		}
	}
	const res = await env.ASSETS.fetch(request);
	const headers = new Headers(res.headers);
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Referrer-Policy", "no-referrer");
	if (!IS_DEV)
		headers.set(
			"Content-Security-Policy",
			"default-src 'self'; connect-src 'self' https://*.r2.cloudflarestorage.com; img-src 'self' data:; frame-ancestors 'none'",
		);
	return new Response(res.body, { status: res.status, headers });
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const host = new URL(request.url).hostname.toLowerCase();
		if (isAdminHost(host, env)) return handleAdmin(request, env, ctx);
		// A fresh deploy only has its workers.dev hostname, which never carries a track route.
		if (env.ADMIN_HOSTNAME === "" && host.endsWith(".workers.dev"))
			return text(
				503,
				`r-trax setup incomplete. Set ADMIN_HOSTNAME to ${host} in wrangler.jsonc, protect it with Cloudflare Access (ACCESS_TEAM_DOMAIN, ACCESS_AUD) and deploy again.`,
			);
		return handlePublic(request, env);
	},
} satisfies ExportedHandler<Env>;
