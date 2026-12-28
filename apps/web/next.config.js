const fs = require("fs");
const path = require("path");

function loadRootEnv() {
  const envPath = path.resolve(__dirname, "../../.env");
  if (!fs.existsSync(envPath)) return;

  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadRootEnv();

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...(process.env.DOCKER_BUILD === "true" || process.platform !== "win32"
    ? { output: "standalone" }
    : {}),
  reactStrictMode: true,
  experimental: {
    instrumentationHook: true,
  },
  eslint: {
    // Linting is handled separately; don't fail production builds on lint errors
    ignoreDuringBuilds: true,
  },
  typescript: {
    // Type errors are checked in CI via pnpm typecheck; skip during next build
    ignoreBuildErrors: true,
  },
  transpilePackages: [
    "@colab-code/db",
    "@colab-code/shared",
    "@colab-code/validation",
    "@colab-code/ui",
  ],
  webpack: (config, { isServer: _isServer }) => {
    config.experiments = {
      ...config.experiments,
      asyncWebAssembly: true,
      layers: true,
    };

    config.module.rules.push({
      test: /\.wasm$/,
      type: "webassembly/async",
    });

    config.output.webassemblyModuleFilename = "../static/wasm/[modulehash].wasm";

    return config;
  },
};

module.exports = nextConfig;
