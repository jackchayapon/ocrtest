import type { NextConfig } from "next";

// Context root, e.g. "/iocrapp" (lib/base-path.ts). Empty = served at the domain root.
const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
if (!/^(\/[A-Za-z0-9._-]+)*$/.test(basePath)) throw new Error(`NEXT_PUBLIC_BASE_PATH must look like /iocrapp, got ${JSON.stringify(basePath)}`);

const nextConfig: NextConfig = {
  basePath,
  output: process.env.VERCEL ? undefined : "standalone",
  poweredByHeader: false,
  turbopack: { root: process.cwd() },
};

export default nextConfig;
