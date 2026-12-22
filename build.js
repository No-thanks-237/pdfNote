const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

async function build() {
  const distDir = path.join(__dirname, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  // 1. Bundle Web Worker into a standalone JS string
  const workerRes = await esbuild.build({
    entryPoints: [path.join(__dirname, 'src', 'worker.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'es2020',
    platform: 'browser',
    write: false,
    legalComments: 'none',
  });
  const workerCode = workerRes.outputFiles[0].text;
  console.log(`Built worker bundle: ${(workerCode.length / 1024).toFixed(1)} KB`);

  // 2. Bundle main plugin with inlined worker string
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'src', 'main.js')],
    bundle: true,
    minify: true,
    format: 'cjs',
    target: 'es2020',
    platform: 'browser',
    external: ['obsidian'],
    define: {
      __PDFNOTE_WORKER_CODE__: JSON.stringify(workerCode),
    },
    outfile: path.join(distDir, 'main.js'),
    legalComments: 'none',
  });

  const mainStat = fs.statSync(path.join(distDir, 'main.js'));
  console.log(`Built main.js: ${(mainStat.size / 1024).toFixed(1)} KB`);

  fs.copyFileSync(path.join(__dirname, 'manifest.json'), path.join(distDir, 'manifest.json'));
  fs.copyFileSync(path.join(__dirname, 'styles.css'), path.join(distDir, 'styles.css'));
  console.log('Copied manifest.json and styles.css to dist/');
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
