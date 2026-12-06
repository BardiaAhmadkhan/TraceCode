// ConPTY can ask for Win32 key records. A standalone Return then needs the
// VK_RETURN key-down and key-up events. Bracketed pastes and terminal replies
// remain byte-for-byte intact.
export class TerminalInput {
  constructor(platform = process.platform) {
    this.windows = platform === 'win32';
    this.keyRecords = false;
    this.pending = '';
  }
  observe(chunk) {
    if (!this.windows) return;
    const text = this.pending + chunk;
    for (const match of text.matchAll(/\x1b\[\?([\d;]+)([hl])/g)) {
      if (match[1].split(';').includes('9001')) this.keyRecords = match[2] === 'h';
    }
    this.pending = text.slice(-40).match(/\x1b(?:\[(?:\?[\d;]*)?)?$/)?.[0] ?? '';
  }
  encode(data) {
    return this.keyRecords && data === '\r' ? '\x1b[13;28;13;1;0;1_\x1b[13;28;13;0;0;1_' : data;
  }
}
