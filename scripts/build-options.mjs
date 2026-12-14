/**
 * The options of the bundles of the extension, built by esbuild.mjs. The webview of the panel is added here when it
 * gets its own script.
 */
export function buildOptions({ production }) {
  const common = {
    bundle: true,
    minify: production,
    sourcemap: !production,
    logLevel: 'info',
  };
  return [
    {
      ...common,
      entryPoints: ['src/extension.ts'],
      outfile: 'dist/extension.js',
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      external: ['vscode'],
    },
  ];
}
