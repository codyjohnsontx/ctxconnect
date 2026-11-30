import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  // Next 16.4's `next dev` otherwise appends a managed block to AGENTS.md on
  // every start. AGENTS.md and CLAUDE.md are kept in sync by hand, and a dev
  // server must not dirty the working tree.
  agentRules: false,
};

export default nextConfig;
