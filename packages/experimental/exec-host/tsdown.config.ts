import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsdown'
import { EXEC_HOST_CAPABILITIES, EXEC_HOST_PROTOCOL_VERSION } from './src/protocol.ts'

const { version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8')) as { version: string }
const { engines } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { engines: { node: string } }
const daemonBanner = `// dsh-exec-host-daemon ${JSON.stringify({ version, protocol: EXEC_HOST_PROTOCOL_VERSION, capabilities: EXEC_HOST_CAPABILITIES, node: engines.node })}`

const shared = { outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024', fixedExtension: false, dts: false, clean: false } as const

// The SSH provider imports the daemon from a `data:` URL, where Node rejects `createRequire(import.meta.url)`.
// Bundled CommonJS dependencies (iconv-lite via the fork's GBK support) need a file-backed base in that case.
const dataUrlSafeRequire = {
  name: 'dsh-exec-host-daemon-data-url-require',
  renderChunk(code: string) {
    const needle = 'createRequire(import.meta.url)'
    if (!code.includes(needle)) return null
    return code.replaceAll(needle, 'createRequire(import.meta.url.startsWith("data:") ? (process.argv[1] ?? process.cwd()) : import.meta.url)')
  },
}

export default defineConfig([
  { ...shared, entry: { index: 'lib/types/index.js' } },
  // The daemon is copied alone to the remote machine, so it bundles every dependency.
  { ...shared, entry: { daemon: 'lib/types/daemon-entry.js' }, plugins: [dataUrlSafeRequire], noExternal: [/.*/], outputOptions: { inlineDynamicImports: true, banner: daemonBanner } },
])
