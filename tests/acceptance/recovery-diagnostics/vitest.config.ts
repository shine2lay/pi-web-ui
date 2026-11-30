import { defineConfig } from "vitest/config";
import base from "../../../vitest.config.js";
export default defineConfig({
	...base,
	test: { ...base.test, include: ["tests/acceptance/recovery-diagnostics/*.test.ts"] },
});
