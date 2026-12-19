import { currentMode, useMode } from '../ThemeToggle';
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { Icon } from './Icon';
import { currentConnectionId } from '../lib/connection';
import { websocketProtocols } from '../lib/oidc';

const themes = {
  light: {
    background: '#fffdf9', foreground: '#302329', cursor: '#9b3549',
    cursorAccent: '#fffdf9', selectionBackground: '#ffc7a7',
    black: '#302329', red: '#a42539', green: '#426022', yellow: '#805007',
    blue: '#315689', magenta: '#843c72', cyan: '#24616c', white: '#59434a',
    brightBlack: '#705b60', brightRed: '#af3347', brightGreen: '#496813', brightYellow: '#925322',
    brightBlue: '#386297', brightMagenta: '#953b76', brightCyan: '#236675', brightWhite: '#302329',
  },
  dark: {
        background: '#19171d',
        foreground: '#fff7ec',
        cursor: '#f08787',
        cursorAccent: '#311e25',
        selectionBackground: '#63454d',
        black: '#26232a',
        red: '#ff9b9e',
        green: '#cbdf91',
        yellow: '#ffc7a7',
        blue: '#f08787',
        magenta: '#e59ad8',
        cyan: '#a8dce5',
        white: '#fff7ec',
        brightBlack: '#c2b7b6',
        brightRed: '#ffb3b3',
        brightGreen: '#9fe6b5',
        brightYellow: '#ffd3a3',
        brightBlue: '#ffc7a7',
        brightMagenta: '#f3c1e8',
        brightCyan: '#a3e0f5',
        brightWhite: '#fff7ec',
      },
};

type TerminalStatus = 'connecting' | 'ready' | 'exited' | 'offline';

interface TerminalPanelProps {
  token: string;
  roomId: string;
  rootName: string;
  onClose: () => void;
  onToast: (kind: 'success' | 'error' | 'info' | 'warning', message: string, detail?: string) => void;
}

export function TerminalPanel({ token, roomId, rootName, onClose, onToast }: TerminalPanelProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const mode = useMode();
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const statusRef = useRef<TerminalStatus>('connecting');
  const setTerminalStatus = (next: TerminalStatus) => {
    statusRef.current = next;
    setStatus(next);
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      theme: themes[currentMode()],
      fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      scrollback: 4000,
      allowProposedApi: true,
      convertEol: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    termRef.current = term;
    fitRef.current = fit;

    // Open on the next frame: React StrictMode mounts, disposes, then mounts
    // again, and disposing an xterm that has already opened leaves a queued
    // render callback that throws on the disposed core.
    let disposed = false;
    const openFrame = window.requestAnimationFrame(() => {
      if (disposed) return;
      term.open(host);
      fit.fit();
      term.focus();
    });

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket: WebSocket;
    try {
      socket = new WebSocket(
        `${protocol}//${window.location.host}/ws/terminal?cid=${encodeURIComponent(currentConnectionId())}&room=${encodeURIComponent(roomId)}`,
        websocketProtocols(token),
      );
    } catch {
      term.writeln('\r\n\x1b[31mCould not open the terminal socket.\x1b[0m');
      setTerminalStatus('offline');
      return () => {
        disposed = true;
        window.cancelAnimationFrame(openFrame);
        term.dispose();
        termRef.current = null;
      };
    }
    socketRef.current = socket;

    socket.onopen = () => setTerminalStatus('connecting');
    socket.onmessage = (event) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.type === 'ready') {
        setTerminalStatus('ready');
      } else if (message.type === 'output' && typeof message.data === 'string') {
        term.write(message.data);
      } else if (message.type === 'exit') {
        setTerminalStatus('exited');
        term.writeln(`\r\n\x1b[38;5;242m[process exited with code ${String(message.exitCode ?? 0)}]\x1b[0m`);
      }
    };
    socket.onclose = () => {
      if (statusRef.current !== 'exited') {
        setTerminalStatus('offline');
        term.writeln('\r\n\x1b[38;5;242m[connection closed]\x1b[0m');
      }
    };
    socket.onerror = () => {
      if (statusRef.current === 'connecting') {
        onToast('error', 'Terminal connection failed', 'The host may have disabled the terminal.');
      }
    };

    const input = term.onData((data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }));
    });

    let resizeTimer = 0;
    const sendResize = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (disposed) return;
        try {
          fit.fit();
          if (socket.readyState === WebSocket.OPEN && term.cols > 0 && term.rows > 0) {
            socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
          }
        } catch {
          // Host not visible yet.
        }
      }, 60);
    };
    const observer = new ResizeObserver(sendResize);
    observer.observe(host);
    sendResize();

    return () => {
      disposed = true;
      window.cancelAnimationFrame(openFrame);
      observer.disconnect();
      window.clearTimeout(resizeTimer);
      input.dispose();
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(1000, 'Terminal closed.');
      } catch {
        // ignore
      }
      term.dispose();
      termRef.current = null;
      socketRef.current = null;
    };
    // The terminal is tied to the panel's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, roomId]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = themes[mode];
  }, [mode]);

  const label = status === 'ready' ? 'Connected' : status === 'connecting' ? 'Connecting' : status === 'exited' ? 'Exited' : 'Offline';

  return (
    <section className="terminalPanel" aria-label="Terminal">
      <header className="terminalPanel__header">
        <div className="terminalPanel__identity">
          <span className={`connection__dot connection__dot--${status === 'ready' ? 'live' : status === 'connecting' ? 'pending' : 'offline'}`} />
          <span className="terminalPanel__title">Terminal</span>
          <span className="terminalPanel__meta">{rootName} · {label}</span>
        </div>
        <div className="terminalPanel__actions">
          <button
            className="terminalButton"
            title="Clear terminal"
            onClick={() => termRef.current?.clear()}
            aria-label="Clear terminal"
          >
            Clear
          </button>
          <button className="icon-button" onClick={onClose} title="Close terminal" aria-label="Close terminal">
            <Icon name="close" size={15} />
          </button>
        </div>
      </header>
      <div className="terminalPanel__body">
        <div className="terminalPanel__xterm" ref={hostRef} />
      </div>
    </section>
  );
}
