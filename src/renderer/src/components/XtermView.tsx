import { useEffect, useRef } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { FitAddon } from '@xterm/addon-fit'
import type { SessionId } from '@shared/types'
import { terminals } from '../lib/terminals'
import { isDark, useTheme } from '../state/theme'

interface Props {
  sessionId: SessionId
  visible: boolean
}

const DARK_THEME: ITheme = {
  background: '#0b0d10',
  foreground: '#d6dae0',
  cursor: '#7dd3fc',
  cursorAccent: '#0b0d10',
  selectionBackground: '#264f78',
  black: '#1b1f24',
  brightBlack: '#5c6370',
  red: '#f47067',
  green: '#8ddb8c',
  yellow: '#e0b45a',
  blue: '#6cb6ff',
  magenta: '#dcbdfb',
  cyan: '#76e3ea',
  white: '#c5cbd3',
  brightWhite: '#f0f3f6'
}

const LIGHT_THEME: ITheme = {
  background: '#fafafa',
  foreground: '#1d1d1f',
  cursor: '#0066d6',
  cursorAccent: '#ffffff',
  selectionBackground: '#b3d7ff',
  black: '#1d1d1f',
  brightBlack: '#6e6e73',
  red: '#c9342b',
  green: '#1d8a3c',
  yellow: '#9a6700',
  blue: '#0066d6',
  magenta: '#8944ab',
  cyan: '#0b7a8a',
  white: '#48484a',
  brightWhite: '#1d1d1f'
}

export function XtermView({ sessionId, visible }: Props) {
  const { dark } = useTheme()
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)

  useEffect(() => {
    const host = hostRef.current!
    const term = new Terminal({
      fontFamily: "'SF Mono', 'JetBrains Mono', Menlo, monospace",
      fontSize: 12,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: isDark() ? DARK_THEME : LIGHT_THEME
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    termRef.current = term
    fitRef.current = fit

    const safeFit = () => {
      if (host.offsetWidth > 0 && host.offsetHeight > 0) {
        try {
          fit.fit()
        } catch {
          /* not attached yet */
        }
      }
    }
    safeFit()

    // Replay scrollback from main, then stream live. Event delivery and the buffer reply
    // are not ordered relative to each other, so chunks are deduped by sequence number.
    let replayedSeq: number | null = null
    const early: { data: string; seq: number }[] = []
    const writeAfterReplay = (chunk: { data: string; seq: number }) => {
      if (replayedSeq === null || chunk.seq <= replayedSeq) return
      const overlap = Math.max(0, replayedSeq - (chunk.seq - chunk.data.length))
      term.write(chunk.data.slice(overlap))
      replayedSeq = chunk.seq
    }
    const offData = window.agentswitch.pty.onData((e) => {
      if (e.sessionId !== sessionId) return
      if (replayedSeq === null) early.push(e)
      else writeAfterReplay(e)
    })
    void window.agentswitch.pty.buffer(sessionId).then((buf) => {
      if (buf.data) term.write(buf.data)
      replayedSeq = buf.seq
      for (const e of early) writeAfterReplay(e)
      early.length = 0
    })

    const inputSub = term.onData((d) => window.agentswitch.pty.write(sessionId, d))
    const resizeSub = term.onResize(({ cols, rows }) => window.agentswitch.pty.resize(sessionId, cols, rows))

    // Native macOS Terminal + full POSIX/readline/vim/zsh keyboard shortcuts while focused
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const key = e.key.toLowerCase()
      const metaOnly = e.metaKey && !e.ctrlKey && !e.altKey
      const altOnly = e.altKey && !e.metaKey && !e.ctrlKey

      if (metaOnly) {
        if (key === 'c') {
          if (term.hasSelection()) {
            void window.agentswitch.sys.copy(term.getSelection())
            term.clearSelection()
            e.preventDefault()
          }
          return false
        }
        // Let Electron's native Edit -> Paste deliver one paste event to xterm's helper textarea
        if (key === 'v') return false
        if (key === 'a') {
          e.preventDefault()
          term.selectAll()
          return false
        }
        if (key === 'k') {
          e.preventDefault()
          term.clear()
          return false
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          window.agentswitch.pty.write(sessionId, '\x01')
          return false
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          window.agentswitch.pty.write(sessionId, '\x05')
          return false
        }
        if (e.key === 'Backspace') {
          e.preventDefault()
          window.agentswitch.pty.write(sessionId, '\x15')
          return false
        }
        // App-level Cmd shortcuts (⌘, / ⌘\ / ⌘N / ⌘Q / ⌘W / ⌘H / ⌘M): let browser/Electron handle
        return false
      }

      if (altOnly) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          window.agentswitch.pty.write(sessionId, '\x1bb')
          return false
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          window.agentswitch.pty.write(sessionId, '\x1bf')
          return false
        }
        if (e.key === 'Backspace') {
          e.preventDefault()
          window.agentswitch.pty.write(sessionId, '\x1b\x7f')
          return false
        }
      }

      if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'Enter') {
        e.preventDefault()
        window.agentswitch.pty.write(sessionId, '\n')
        return false
      }

      // All Ctrl+*, Alt+*, Tab, Esc, Arrows, Home/End, PageUp/PageDown, F1-F12 go straight to PTY
      return true
    })

    // ⌘K from the Electron menu bar clears this terminal when it holds focus
    const onClear = () => {
      if (host.contains(document.activeElement)) term.clear()
    }
    window.addEventListener('agentswitch:xterm-clear', onClear)

    const ro = new ResizeObserver(() => safeFit())
    ro.observe(host)

    terminals.set(sessionId, {
      cols: () => term.cols,
      rows: () => term.rows,
      fit: safeFit,
      focus: () => term.focus(),
      clear: () => term.clear()
    })

    return () => {
      window.removeEventListener('agentswitch:xterm-clear', onClear)
      terminals.delete(sessionId)
      ro.disconnect()
      offData()
      inputSub.dispose()
      resizeSub.dispose()
      term.dispose()
    }
  }, [sessionId])

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = dark ? DARK_THEME : LIGHT_THEME
  }, [dark])

  useEffect(() => {
    if (!visible) return
    const id = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit()
      } catch {
        /* ignore */
      }
      const t = termRef.current
      if (t) window.agentswitch.pty.resize(sessionId, t.cols, t.rows)
    })
    return () => cancelAnimationFrame(id)
  }, [visible, sessionId])

  return (
    <div
      ref={hostRef}
      className="xterm-host absolute inset-0"
      style={{ visibility: visible ? 'visible' : 'hidden', zIndex: visible ? 1 : 0 }}
    />
  )
}
