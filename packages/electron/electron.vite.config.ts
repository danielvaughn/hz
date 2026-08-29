import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'electron-vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
	main: {},
	preload: {
		build: {
			rollupOptions: {
				output: { format: 'cjs' }
			}
		}
	},
	renderer: {
		publicDir: fileURLToPath(new URL('../../node_modules/material-icon-theme/icons', import.meta.url)),
		plugins: [svelte()]
	}
});
