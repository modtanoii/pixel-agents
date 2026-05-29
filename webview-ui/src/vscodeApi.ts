// VS Code webview API — falls back to WebSocket when running in a plain browser.
function createVscodeApi() {
  if (typeof (globalThis as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === 'function') {
    return (
      globalThis as unknown as {
        acquireVsCodeApi: () => { postMessage(msg: unknown): void };
      }
    ).acquireVsCodeApi();
  }

  // Standalone mode: relay postMessage calls over a WebSocket.
  const WS_URL = 'ws://localhost:3247/ws';
  const queue: unknown[] = [];
  let socket: WebSocket | null = null;

  function connect() {
    socket = new WebSocket(WS_URL);
    socket.addEventListener('message', (e) => {
      window.postMessage(JSON.parse(e.data as string), '*');
    });
    socket.addEventListener('open', () => {
      queue.forEach((m) => socket!.send(JSON.stringify(m)));
      queue.length = 0;
    });
    socket.addEventListener('close', () => {
      setTimeout(connect, 2000);
    });
  }
  connect();

  return {
    postMessage(msg: unknown): void {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(msg));
      } else {
        queue.push(msg);
      }
    },
  };
}

export const vscode = createVscodeApi();
