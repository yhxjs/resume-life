import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { availableParallelism } from "node:os";

const ciOrWindows = process.env.CI === "true" || process.platform === "win32";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "node",
    globals: true,
    // PDF/OCR/崩溃恢复测试还会启动子进程；CI 和 Windows 至多两个 worker，
    // 并且不超过可用 CPU，避免大载荷测试争用托管 runner 的资源。
    maxWorkers: Math.min(availableParallelism(), ciOrWindows ? 2 : 4),
    // CI 包含多 MiB 检查点与完整分页的功能验证，沿用 Windows 的 30s 预算。
    // 检索耗时由独立基准测量；生产请求时限不受测试配置影响。
    testTimeout: ciOrWindows ? 30_000 : 5_000,
    // SQLite 夹具建库和磁盘清理同样受 CI/Windows I/O 波动影响，
    // hook 使用与正文相同的 30s 上限；本地其它平台保留默认 10s。
    hookTimeout: ciOrWindows ? 30_000 : 10_000,
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/__tests__/**",
        "src/**/*.test.{ts,tsx}",
        "src/**/*.spec.{ts,tsx}",
      ],
      thresholds: {
        // 2026-11-03 全量实测 87.84 / 81.57 / 80.30，留出平台与工具波动余量。
        lines: 85,
        functions: 78,
        branches: 77,
      },
    },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
