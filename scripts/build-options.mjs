/**
 * The options of the bundles of the extension, built by esbuild.mjs: the extension (Node.js) and the script and the
 * stylesheet of the webview of the panel (dist/panel.js and dist/panel.css, loaded from the extension only).
 *
 * @param {{ production: boolean }} options
 * @returns {import('esbuild').BuildOptions[]}
 */
export function buildOptions({ production }) {
  /** @type {import('esbuild').BuildOptions} */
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
    {
      ...common,
      entryPoints: [
        { in: 'src/webview/main.ts', out: 'panel' },
        { in: 'src/webview/panel.css', out: 'panel' },
      ],
      outdir: 'dist',
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
    },
  ];
}
