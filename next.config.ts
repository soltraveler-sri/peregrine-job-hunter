import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // enrich.ts reads the scoring system prompt from disk at runtime —
  // guarantee it ships in the serverless bundle for every API route.
  outputFileTracingIncludes: {
    "/api/**": ["./src/llm/prompts/**"],
  },
  experimental: {
    // Resume uploads go through a server action (default limit is 1MB).
    serverActions: {
      bodySizeLimit: "8mb",
    },
  },
};

export default nextConfig;
