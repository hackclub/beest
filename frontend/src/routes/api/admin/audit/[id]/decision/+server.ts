import { env } from '$lib/server/env';
import { proxyWithRefresh } from '$lib/server/auth';
import type { RequestHandler } from './$types';

const BACKEND_URL = env.BACKEND_URL ?? 'http://localhost:3001';

export const POST: RequestHandler = async ({ cookies, params, request }) => {
	const body = await request.text();
	return proxyWithRefresh(
		cookies,
		`${BACKEND_URL}/api/admin/audit/${params.id}/decision`,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body
		}
	);
};
