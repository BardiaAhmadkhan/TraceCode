import { inlineParts, sourceToken } from '/studio/source-links.js';
import { el } from '/dom.js';
function inline(p, text, resolve) {
  for (const part of inlineParts(text)) {
    const { link, file, line, column, label } = sourceToken(part);
    const reference = resolve?.({ link, file, line, column, label });
    if (reference) {
      p.append(reference);
      continue;
    }
    if (link) {
      let u;
      try {
        u = new URL(link[2].replace(/^<|>$/g, ''));
      } catch {}
      if (u && u.protocol === 'https:' && !u.username && !u.password) {
        const a = el('a', '', link[1]);
        a.href = u.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        p.append(a);
      } else p.append(link[1]);
    } else if (part.startsWith('**') && part.endsWith('**'))
      p.append(el('strong', '', part.slice(2, -2)));
    else if (part.startsWith('\x60') && part.endsWith('\x60'))
      p.append(el('code', '', part.slice(1, -1)));
    else p.append(part);
  }
}
export function renderProse(text, resolve, className = 'chat-prose') {
  const dest = el('div', className);
  let paragraph, list, code;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*\x60\x60\x60/.test(line)) {
      if (code) code = null;
      else {
        code = el('pre');
        dest.append(code);
      }
      list = paragraph = null;
      continue;
    }
    if (code) {
      code.append((code.textContent ? '\n' : '') + line);
      continue;
    }
    if (!line.trim()) {
      paragraph = list = null;
      continue;
    }
    const bullet = line.match(/^\s*([-*]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      const tag = /^\d/.test(bullet[1]) ? 'ol' : 'ul';
      if (list?.localName !== tag) {
        list = el(tag);
        dest.append(list);
      }
      const item = el('li');
      inline(item, bullet[2], resolve);
      list.append(item);
      paragraph = null;
      continue;
    }
    const head = line.match(/^#{1,6}\s+(.*)$/);
    if (head) {
      const title = el('h4');
      inline(title, head[1], resolve);
      dest.append(title);
      paragraph = list = null;
      continue;
    }
    list = null;
    if (!paragraph) {
      paragraph = el('p');
      dest.append(paragraph);
    } else paragraph.append(' ');
    inline(paragraph, line, resolve);
  }
  return dest;
}
