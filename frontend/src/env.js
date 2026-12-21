import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
	PUBLIC_CRESCENT_URL: { public: true, schema: (value) => value ?? '' }
});
