// ffmpeg writes length-delimited JPEG frames. Keep one frame and skip slow
// subscribers instead of queuing an application's entire display history.
export class DisplayFeed {
  constructor(proc) {
    this.proc = proc;
    this.buffer = Buffer.alloc(0);
    this.clients = new Set();
    this.waiting = new Set();
    this.error = null;
    this.frames = 0;
    proc.stdout.on('data', (b) => this.consume(b));
    let stderr = '';
    proc.stderr.on('data', (b) => (stderr = (stderr + b).slice(-700)));
    proc.on('error', (e) => this.close(e));
    proc.on('close', () => this.close(new Error(stderr || 'Native display stopped.')));
  }
  consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > 6 * 1024 * 1024) {
      this.close(new Error('Display frame exceeds its size budget.'));
      return;
    }
    for (;;) {
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const size = Number(/Content-length:\s*(\d+)/i.exec(this.buffer.toString('ascii', 0, end))?.[1]);
      if (!Number.isSafeInteger(size) || size < 1 || size > 3 * 1024 * 1024) {
        this.close(new Error('Invalid display stream.'));
        return;
      }
      if (this.buffer.length < end + 4 + size) return;
      this.last = Buffer.from(this.buffer.subarray(end + 4, end + 4 + size));
      this.buffer = this.buffer.subarray(end + 4 + size);
      this.frames++;
      for (const w of this.waiting) w.resolve(this.last);
      this.waiting.clear();
      if (this.clients.size) {
        const packet = Buffer.concat([
          Buffer.from(
            '--tracecode\r\nContent-Type: image/jpeg\r\nContent-Length: ' + size + '\r\n\r\n',
          ),
          this.last,
          Buffer.from('\r\n'),
        ]);
        for (const res of this.clients) if (!res.destroyed && !res.writableNeedDrain) res.write(packet);
      }
    }
  }
  frame() {
    if (this.error) return Promise.reject(this.error);
    if (this.last) return Promise.resolve(this.last);
    return new Promise((resolve, reject) => {
      const w = {
        resolve: (b) => {
          clearTimeout(timer);
          resolve(b);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      const timer = setTimeout(() => {
        this.waiting.delete(w);
        reject(new Error('The native display has not produced a frame.'));
      }, 8000);
      this.waiting.add(w);
    });
  }
  subscribe(res) {
    if (this.error) throw this.error;
    if (this.clients.size >= 5) throw new Error('Native display client limit reached.');
    res.writeHead(200, {
      'content-type': 'multipart/x-mixed-replace; boundary=tracecode',
      'cache-control': 'no-store',
    });
    res.flushHeaders();
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }
  close(error = new Error('Native display closed.')) {
    if (this.error) return;
    this.error = error;
    for (const r of this.clients) r.end();
    this.clients.clear();
    for (const w of this.waiting) w.reject(error);
    this.waiting.clear();
    this.proc.kill();
  }
}
