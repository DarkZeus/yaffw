import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import tanstackRouter from "@tanstack/router-plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";
// https://vitejs.dev/config/
export default defineConfig({
	plugins: [
		tanstackRouter({ autoCodeSplitting: true }),
		viteReact(),
		tailwindcss(),
	],
	server: {
		port: 3000,
		open: true,
		host: true,
	},
	test: {
		include: [
			"src/**/*.test.{ts,tsx}",
			"prototypes/nle/**/*.test.ts",
			"verification/**/*.test.mjs",
			"landing/**/*.test.mjs",
		],
		exclude: [
			...configDefaults.exclude,
			"tmp/**",
			"dist/**",
			"marketing/**",
			"coverage/**",
		],
		setupFiles: ["./src/vitest.setup.ts"],
		coverage: {
			provider: "istanbul",
			include: ["src/**/*.{ts,tsx}"],
			reporter: ["text", "json", "json-summary", "html"],
		},
	},
	resolve: {
		alias: {
			"@": resolve(import.meta.dirname, "./src"),
		},
	},
});
