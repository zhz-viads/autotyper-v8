const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')
const packager = require('@electron/packager')
const asar = require('@electron/asar')
const { finalizeRelease } = require('./finalize-release')
process.noAsar = true

const ROOT = path.resolve(__dirname, '..')
const TEMP_ROOT = path.join(ROOT, '.tmp')
const STAGE = path.join(TEMP_ROOT, 'protected-release-app')
const NEXT_OUT = path.join(ROOT, 'dist-share-protected-next')
const OUTPUT = path.join(ROOT, 'dist-share')
const BACKUP = path.join(TEMP_ROOT, 'dist-share-backup')
const REPORT = path.join(TEMP_ROOT, 'protected-release-report.json')
const APP_NAME = '自动打字器v8'
const APP_FOLDER = `${APP_NAME}-win32-x64`
const CRITICAL_FILES = [
  `${APP_NAME}.exe`,
  path.join('resources', 'app.asar'),
  path.join('resources', 'app.asar.unpacked', 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node')
]
function assertManaged(target, expectedLeaf) {
  const resolved = path.resolve(target)
  const prefix = `${ROOT}${path.sep}`
  if (!resolved.startsWith(prefix) || path.basename(resolved) !== expectedLeaf) {
    throw new Error(`Refusing unmanaged path: ${resolved}`)
  }
}
function removeManaged(target, expectedLeaf) {
  assertManaged(target, expectedLeaf)
  fs.rmSync(target, { recursive: true, force: true })
}
function copyFile(relativeSource, relativeTarget = relativeSource) {
  const source = path.join(ROOT, relativeSource)
  const target = path.join(STAGE, relativeTarget)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(source, target)
}
function bundle(entry, outfile, extraExternal = []) {
  fs.mkdirSync(path.dirname(outfile), { recursive: true })
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, entry)],
    outfile,
    bundle: true,
    minify: true,
    legalComments: 'none',
    sourcemap: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    charset: 'utf8',
    drop: ['debugger'],
    external: ['electron', 'koffi', 'original-fs', ...extraExternal],
    logLevel: 'silent'
  })
}
function prepareStage() {
  removeManaged(STAGE, 'protected-release-app')
  fs.mkdirSync(STAGE, { recursive: true })

  const sourcePackage = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const releasePackage = {
    name: sourcePackage.name,
    version: sourcePackage.version,
    description: sourcePackage.description,
    main: 'electron/main.js',
    dependencies: { koffi: sourcePackage.dependencies.koffi }
  }
  fs.writeFileSync(path.join(STAGE, 'package.json'), `${JSON.stringify(releasePackage, null, 2)}\n`)
  fs.cpSync(path.join(ROOT, 'dist'), path.join(STAGE, 'dist'), { recursive: true })
  copyFile('icon.png')
  copyFile('UNICODE-LICENSE.txt')
  copyFile('electron/diagnostics/panel.html')

  bundle('electron/main.js', path.join(STAGE, 'electron/main.js'), ['./diagnostics'])
  bundle('electron/preload.js', path.join(STAGE, 'electron/preload.js'))
  bundle('electron/typer/worker.js', path.join(STAGE, 'electron/typer/worker.js'))
  bundle('electron/duration-worker.js', path.join(STAGE, 'electron/duration-worker.js'))
  bundle('electron/diagnostics/index.js', path.join(STAGE, 'electron/diagnostics/index.js'))
  bundle('electron/diagnostics/preload.js', path.join(STAGE, 'electron/diagnostics/preload.js'))
  const runtimeFiles = [
    'node_modules/koffi/package.json',
    'node_modules/koffi/index.cjs',
    'node_modules/koffi/LICENSE.txt',
    'node_modules/koffi/src/koffi/index.cjs',
    'node_modules/koffi/src/koffi/src/static.cjs',
    'node_modules/@koromix/koffi-win32-x64/package.json',
    'node_modules/@koromix/koffi-win32-x64/index.js',
    'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node'
  ]
  for (const file of runtimeFiles) copyFile(file)
}
function normalizeEntry(entry) {
  return entry.replace(/\\/g, '/').replace(/^\/+/, '')
}
function verifyRelease(appDir) {
  const [exe, archive, native] = CRITICAL_FILES.map((file) => path.join(appDir, file))
  for (const required of [exe, archive, native]) {
    if (!fs.existsSync(required) || fs.statSync(required).size === 0) {
      throw new Error(`Protected release is missing: ${required}`)
    }
  }
  const entries = asar.listPackage(archive).map(normalizeEntry)
  const requiredEntries = [
    'electron/main.js',
    'electron/preload.js',
    'electron/typer/worker.js',
    'electron/duration-worker.js',
    'electron/diagnostics/index.js',
    'electron/diagnostics/preload.js',
    'electron/diagnostics/panel.html',
    'UNICODE-LICENSE.txt',
    'node_modules/koffi/LICENSE.txt'
  ]
  for (const entry of requiredEntries) {
    if (!entries.includes(entry)) throw new Error(`ASAR entry missing: ${entry}`)
  }
  const forbidden = entries.filter((entry) =>
    /^(test|src)\//i.test(entry) ||
    /\.map$/i.test(entry) ||
    /(^|\/)(CHANGELOG|TASK_BRIEF|CLAUDE|MEMORY|AUTHOR)\.md$/i.test(entry) ||
    /(^|\/)(debug|development|developer|build[-_]?report|release[-_]?report).*|\.log$/i.test(entry) ||
    /^electron\/typer\/(?!worker\.js$)/i.test(entry) ||
    /^electron\/diagnostics\/checks\.js$/i.test(entry) ||
    /^node_modules\/koffi\/(README|CHANGELOG|cnoke)/i.test(entry)
  )
  if (forbidden.length) throw new Error(`Source exposure in ASAR: ${forbidden.join(', ')}`)

  for (const entry of ['electron/main.js', 'electron/typer/worker.js', 'electron/diagnostics/index.js']) {
    const code = asar.extractFile(archive, entry.replace(/\//g, path.sep)).toString('utf8')
    if (/sourceMappingURL|electron[\\/]typer[\\/](rhythm|typo|model)/i.test(code)) {
      throw new Error(`Source metadata leaked by ${entry}`)
    }
  }

  return {
    appDir,
    asarEntries: entries.length,
    asarBytes: fs.statSync(archive).size,
    nativeBytes: fs.statSync(native).size,
    forbiddenEntries: forbidden
  }
}

function replaceOutput() {
  removeManaged(BACKUP, 'dist-share-backup')
  let oldMoved = false
  try {
    if (fs.existsSync(OUTPUT)) {
      fs.renameSync(OUTPUT, BACKUP)
      oldMoved = true
    }
    fs.renameSync(NEXT_OUT, OUTPUT)
    if (oldMoved) removeManaged(BACKUP, 'dist-share-backup')
  } catch (error) {
    if (!fs.existsSync(OUTPUT) && oldMoved && fs.existsSync(BACKUP)) {
      fs.renameSync(BACKUP, OUTPUT)
    }
    throw error
  }
}

async function main() {
  fs.mkdirSync(TEMP_ROOT, { recursive: true })
  prepareStage()
  removeManaged(NEXT_OUT, 'dist-share-protected-next')
  const electronVersion = require(path.join(ROOT, 'node_modules/electron/package.json')).version
  const appPaths = await packager({
    dir: STAGE,
    name: APP_NAME,
    platform: 'win32',
    arch: 'x64',
    out: NEXT_OUT,
    overwrite: true,
    icon: path.join(ROOT, 'icon.ico'),
    appCopyright: '© z-fdg',
    win32metadata: { CompanyName: 'z-fdg', ProductName: '自动打字器 V8', FileDescription: '自动打字器 V8 · z-fdg' },
    asar: { unpack: '**/*.node' },
    electronVersion,
    // The installed official package carries the checksum for its runtime.
    // Validate cached downloads without a redundant SHASUMS network request.
    download: { checksums: require(path.join(ROOT, 'node_modules/electron/checksums.json')) },
    prune: false
  })
  const appDir = appPaths[0] || path.join(NEXT_OUT, APP_FOLDER)
  const result = verifyRelease(appDir)
  finalizeRelease(appDir, APP_FOLDER, CRITICAL_FILES, process.env.AUTOTYPER_SIGN_THUMBPRINT)
  replaceOutput()
  result.appDir = path.join(OUTPUT, path.basename(appDir))
  result.electronVersion = electronVersion
  result.protection = 'bundled-minified-no-sourcemaps-minimal-runtime'
  fs.writeFileSync(REPORT, `${JSON.stringify(result, null, 2)}\n`)
  console.log(`Protected release ready: ${result.appDir}`)
}

main()
  .catch((error) => {
    console.error(error && error.stack ? error.stack : error)
    process.exitCode = 1
  })
  .finally(() => {
    if (fs.existsSync(STAGE)) removeManaged(STAGE, 'protected-release-app')
  })
