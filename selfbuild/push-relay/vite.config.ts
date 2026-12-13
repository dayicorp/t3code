import { defineConfig } from "vite-plus";

// `vp pack` bundles the relay and the upstream modules it imports into dist/relay.mjs,
// which runs on Node alone.
export default defineConfig({
  pack: {
    entry: { relay: "relay.ts" },
    outDir: "dist",
    format: "esm",
    platform: "node",
    target: "node26",
    clean: true,
    dts: false,
    sourcemap: false,
    outputOptions: { codeSplitting: false },
    deps: { alwaysBundle: () => true },
  },
});
