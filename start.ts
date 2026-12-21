// runs the nest backend and the sveltekit frontend in one container; the frontend is the public port
const backend = Bun.spawn(['bun', 'dist/main.js'], {
	cwd: 'backend',
	env: { ...process.env, PORT: '3001' },
	stdio: ['ignore', 'inherit', 'inherit']
});

const frontend = Bun.spawn(['bun', 'build/index.js'], {
	cwd: 'frontend',
	env: {
		...process.env,
		PORT: '3000',
		NODE_ENV: 'production',
		BACKEND_URL: 'http://127.0.0.1:3001'
	},
	stdio: ['ignore', 'inherit', 'inherit']
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
	process.on(signal, () => {
		backend.kill(signal);
		frontend.kill(signal);
	});
}

const code = await Promise.race([backend.exited, frontend.exited]);
backend.kill();
frontend.kill();
process.exit(code || 1);
