import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Plugin } from 'vite'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

function macWindowMaterial(): Plugin {
  const source = resolve('src/main/native/windowMaterial.mm')
  return {
    name: 'mac-window-material',
    apply: 'build',
    generateBundle() {
      if (process.platform !== 'darwin') return
      this.addWatchFile(source)

      const headers = resolve(dirname(process.execPath), '../include/node')
      if (!existsSync(join(headers, 'node_api.h'))) {
        this.warn('Node-API headers unavailable. macOS will use sidebar vibrancy.')
        return
      }

      const temp = mkdtempSync(join(tmpdir(), 'agentswitch-material-'))
      try {
        const output = join(temp, 'window-material.node')
        execFileSync('xcrun', ['clang++', '-bundle', '-undefined', 'dynamic_lookup', '-fobjc-arc',
          '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=11.0', '-framework', 'AppKit',
          '-I', headers, source, '-o', output], { stdio: 'pipe' })
        this.emitFile({ type: 'asset', fileName: 'window-material.node', source: readFileSync(output) })
      } catch (error) {
        this.warn(`Window material build failed. macOS will use sidebar vibrancy. ${String(error)}`)
      } finally {
        rmSync(temp, { recursive: true, force: true })
      }
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), macWindowMaterial()],
    resolve: { alias: { '@shared': resolve('src/shared') } },
    build: {
      rollupOptions: {
        external: ['node-pty'],
        // The application chunk resolves its Electron assets alongside the entry.
        output: { chunkFileNames: (chunk) => chunk.name === 'main' ? '[name]-[hash].js' : 'chunks/[name]-[hash].js' },
        input: {
          index: resolve('src/main/bootstrap.ts'),
          threadHistoryServer: resolve('src/main/threadHistoryServer.ts'),
          threadTransferWorker: resolve('src/main/threadTransferWorker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': resolve('src/shared') } }
  },
  renderer: {
    resolve: { alias: { '@shared': resolve('src/shared') } },
    plugins: [react(), tailwindcss()]
  }
})
