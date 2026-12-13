// src/lib/security-headers.ts reads process.env at build time. The Worker has `process` through nodejs_compat,
// but these tests do not load the Node types, so this file declares the one part that the module uses.
declare const process: { env: Record<string, string | undefined> };
