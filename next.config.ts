import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // enrich.ts reads the scoring system prompt from disk at runtime; make sure
  // it ships in the serverless bundle for every API route.
  outputFileTracingIncludes: {
    "/api/**": ["./src/llm/prompts/**"],
  },
  experimental: {
    // Watchlist CSV uploads (up to 2 MB) go through a server action; the
    // default server-action body limit is 1 MB.
    serverActions: {
      bodySizeLimit: "8mb",
    },
  },
};

export default nextConfig;
