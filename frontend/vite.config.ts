import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// CSP is applied to production builds only. In `vite dev`, Vite's HMR client
// uses inline/eval scripts that a strict policy would break — and dev isn't the
// threat surface. Production is where Super Admins issue real HCB grants, so
// that's where the script-src lockdown matters.
const dev = process.env.NODE_ENV !== 'production';

// Origin of the private audit service embedded in the second-pass review panel.
// Must be named in frame-src or the production CSP would block the iframe.
const auditSvcOrigin = (process.env.AUDIT_SVC_ORIGIN ?? 'https://audit.beest.hackclub.com') as `https://${string}.${string}`;

export default defineConfig({
	plugins: [
		sveltekit({
			adapter: adapter(),
			alias: { $lib: 'src/lib' },
			...(dev
				? {}
				: {
						csp: {
							// SvelteKit auto-adds hashes/nonces for its own inline scripts.
							mode: 'auto',
							directives: {
								// The critical control: only first-party scripts run. This
								// blocks injected <script>, inline on* handlers, and
								// javascript: URLs — i.e. the XSS → /api/admin/hcb/card-grant
								// money-theft path. All of the app's assets are same-origin.
								'script-src': ['self'],
								'object-src': ['none'],
								'base-uri': ['self'],
								// The audit heartbeat/anomaly panel is embedded from its own
								// (private) origin; everything else stays same-origin.
								'frame-src': ['self', auditSvcOrigin]
							}
						}
					})
		})
	],
	server: { port: 5173, strictPort: true }
});
