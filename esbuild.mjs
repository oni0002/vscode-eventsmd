import * as esbuild from 'esbuild';

const common = { bundle: true, minify: !process.argv.includes('--watch'), logLevel: 'info' };
const targets = [
  { entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', external: ['vscode'] },
  { entryPoints: { webview: 'src/webview/main.ts' }, outdir: 'dist', platform: 'browser', format: 'iife', loader: { '.ttf': 'file' } },
];

for (const target of targets) {
  if (process.argv.includes('--watch')) await (await esbuild.context({ ...common, ...target })).watch();
  else await esbuild.build({ ...common, ...target });
}
