import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { env } from '$lib/server/env';

const BACKEND_URL = env.BACKEND_URL ?? 'http://localhost:3001';

// server-to-server callers (sidekick, the audit service, health checks) reach the backend through this origin
const isBackendPath = (path: string) =>
	path === '/api/health' || path === '/api/sidekick' || path.startsWith('/api/internal/');

export const handle: Handle = async ({ event, resolve }) => {
	const host = event.request.headers.get('host');
	if (host === 'beast.hackclub.com') {
		const target = `https://beest.hackclub.com${event.url.pathname}${event.url.search}`;
		throw redirect(308, target, { external: ['https://beest.hackclub.com'] });
	}

	if (isBackendPath(event.url.pathname)) {
		const { method } = event.request;
		const headers = new Headers(event.request.headers);
		headers.delete('host');
		const res = await fetch(`${BACKEND_URL}${event.url.pathname}${event.url.search}`, {
			method,
			headers,
			body: method === 'GET' || method === 'HEAD' ? undefined : await event.request.arrayBuffer(),
			redirect: 'manual'
		});
		const out = new Headers(res.headers);
		out.delete('content-encoding');
		out.delete('content-length');
		return new Response(res.body, { status: res.status, headers: out });
	}

	return resolve(event);
};
