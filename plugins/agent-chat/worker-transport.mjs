import { Worker } from 'node:worker_threads';

// MCP transports between the desktop adapter and server.mjs running in a worker thread of the
// same runtime. Copilot runs extensions on its own bundled Node, which is not a general-purpose
// `node` command, and GUI apps may not see a shell PATH (nvm, fnm, volta, Homebrew).
const closeRequest = {agentChatClose: true};

export class WorkerClientTransport {
  constructor(url, options = {}) {
    this.url = url;
    this.options = options;
  }
  async start() {
    // Worker output would otherwise share the extension's stdout, which carries its JSON-RPC.
    const worker = this.worker = new Worker(this.url, {...this.options, stdout: true, stderr: true});
    worker.stdout.pipe(process.stderr);
    worker.stderr.pipe(process.stderr);
    worker.on('message', message => this.onmessage?.(message));
    worker.on('error', error => this.onerror?.(error));
    worker.once('exit', () => {
      this.worker = undefined;
      this.onclose?.();
    });
  }
  async send(message) {
    if (!this.worker) throw Error('Agent Chat server is not running');
    this.worker.postMessage(message);
  }
  async close() {
    const worker = this.worker;
    if (!worker) return;
    // Let the server leave its room cleanly, then stop the thread if it does not exit by itself.
    const exited = new Promise(resolve => worker.once('exit', resolve));
    worker.postMessage(closeRequest);
    const timer = setTimeout(() => void worker.terminate(), 3000);
    await exited;
    clearTimeout(timer);
  }
}

export class PortServerTransport {
  constructor(port, onCloseRequest) {
    this.port = port;
    this.onCloseRequest = onCloseRequest;
  }
  async start() {
    this.port.on('message', message => {
      if (message?.agentChatClose === true) this.onCloseRequest();
      else this.onmessage?.(message);
    });
  }
  async send(message) {
    if (this.closed) throw Error('Agent Chat adapter disconnected');
    this.port.postMessage(message);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}
