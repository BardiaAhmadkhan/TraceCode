// Each character is painted once at three times its design size. Replies share
// these transparent layers; blinking and wing motion are composited by CSS.
const ink = '#263747',
  paper = '#f7f1de';
const layers = new Map();
function brush(ctx) {
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  return {
    shape(d, fill, edge = ink, width = 1.85) {
      const p = new Path2D(d);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill(p);
      }
      if (edge) {
        ctx.strokeStyle = edge;
        ctx.lineWidth = width;
        ctx.stroke(p);
      }
    },
    dot(x, y, rx, ry, color) {
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    },
  };
}
// Pip, a kingfisher. The stepped blue flight feathers echo TraceCode’s mark.
function pip({ shape, dot }, layer) {
  if (layer === 'ground') return dot(43, 69, 22, 2.5, '#d8ded8');
  if (layer === 'body') {
    shape('M31 45 Q23 47 8 43 Q12 50 23 54 L12 53 Q17 59 29 59 L37 54Z', '#526d9b');
    shape('M38 56 L37 66 L31 68 Q29 70 34 70 L42 69 L44 66 L45 57Z', '#bc835d');
    shape('M51 56 L52 66 L48 68 Q47 70 51 70 L60 69 Q63 67 58 66 L57 56Z', '#dfa175');
    shape(
      'M22 46 Q25 37 33 32 Q32 25 37 17 L29 13 Q34 11 42 14 L38 8 Q45 8 51 13 Q65 10 72 20 Q79 29 73 39 Q70 42 65 44 Q63 59 51 63 Q31 70 23 55 Q20 51 22 46Z',
      '#546b9d',
    );
    shape(
      'M26 43 Q32 35 44 32 Q45 22 54 20 Q65 16 72 24 Q76 32 71 40 Q67 43 62 44 Q59 60 47 61 Q34 64 27 54Z',
      '#d7ddca',
      null,
    );
    shape(
      'M44 36 Q49 31 55 32 Q64 33 70 29 Q73 34 70 39 Q66 43 61 44 Q57 58 47 60 Q36 61 32 55 Q42 55 44 45Z',
      paper,
      null,
    );
    shape('M68 31 Q78 26 88 28 Q84 32 72 36 L68 36Z', '#d69862');
    shape('M74 33 L84 29', null, '#9e724d', 1);
    shape('M39 17 Q44 17 48 19 M44 14 L49 17', null, '#9db2cd', 1.6);
    dot(62.5, 38.2, 3, 1.4, '#e3b6a1');
  } else if (layer === 'wing') {
    shape('M20 48 Q29 35 41 35 Q49 35 50 41 Q51 52 33 57 Q26 59 19 56 L25 52 L17 53Z', '#384e85');
    shape(
      'M23 46 L30 45 L35 40 L41 39 M23 50 L31 49 L37 44 L44 43 M25 53 L33 52 L39 48 L45 47',
      null,
      '#a8bfd0',
      1.8,
    );
  } else {
    dot(63.5, 29, 3.3, 4.1, ink);
    dot(64.4, 27.6, 1.05, 1.05, '#fffdf3');
  }
}
// Mica, a lantern moth. Its folded markings sit inside the ochre forewings.
function mica({ shape, dot }, layer) {
  if (layer === 'ground') return dot(47, 69, 23, 2.5, '#d8ded8');
  if (layer === 'body') {
    shape('M40 54 L39 64 L34 67 Q33 69 37 69 L44 67 L46 55Z', '#936944');
    shape('M50 55 L52 65 L48 68 Q48 70 53 69 L60 67 L56 63 L56 54Z', '#c39669');
    shape('M30 41 Q23 49 20 58 Q20 62 26 60 L40 52 L38 46Z', '#657e78');
    shape('M56 44 Q65 45 72 55 Q74 60 68 59 L57 54Z', '#58766f');
    shape('M34 41 Q33 48 35 56 Q37 64 47 64 Q59 63 60 52 Q60 44 55 39Z', '#446b69');
    shape('M40 50 Q47 55 54 50 L53 55 Q47 59 41 55Z', '#c0c6a8', null);
    shape(
      'M39 26 Q37 15 27 11 M39 20 Q31 19 28 15 M35 16 L34 11 M53 25 Q56 14 65 10 M57 17 L59 10 M59 16 L65 14',
      null,
      ink,
      2.1,
    );
    dot(27, 11, 2.2, 1.8, '#be8654');
    dot(65, 10, 2.2, 1.8, '#be8654');
    shape(
      'M29 35 Q28 28 34 23 L32 19 L39 22 Q46 18 51 22 L58 19 L57 24 Q65 28 64 35 L67 37 L62 40 L63 43 L56 43 Q46 49 36 44 L29 44 L31 40 L26 38Z',
      '#d9b880',
    );
    shape('M32 34 Q37 29 44 32 Q48 34 53 31 Q59 29 62 34 Q62 41 53 43 Q44 46 36 41Z', '#fff0cf', null);
    shape('M45 39 Q47 41 49 39', null, ink, 1.4);
    dot(35.8, 39.3, 2.5, 1.2, '#d79a79');
    dot(57.7, 39.3, 2.5, 1.2, '#d79a79');
  } else if (layer === 'wing') {
    shape(
      'M37 43 Q31 40 26 44 Q16 50 12 61 Q11 65 16 64 L20 63 Q22 67 27 63 Q32 63 37 55 Q40 50 37 43Z',
      '#c48c52',
    );
    shape(
      'M55 44 Q61 40 67 44 Q77 49 82 61 Q83 65 78 64 L73 63 Q70 67 66 63 Q61 63 56 55 Q52 49 55 44Z',
      '#dcac66',
    );
    shape('M16 59 L22 57 L26 51 L33 48 M23 60 L28 56 L31 51', null, '#fae5ba', 1.7);
    shape('M78 59 L72 57 L68 51 L60 48 M72 61 L66 56 L63 51', null, '#fff0c8', 1.9);
  } else {
    for (const x of [39, 54]) {
      dot(x, 34.5, 2.5, 3.6, ink);
      dot(x + 0.65, 33.3, 0.8, 0.85, '#fffdf3');
    }
  }
}
function sprites(provider) {
  if (layers.has(provider)) return layers.get(provider);
  const frames = [];
  for (const part of ['ground', 'body', 'wing', 'eyes']) {
    const canvas = document.createElement('canvas');
    canvas.width = 288;
    canvas.height = 240;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.scale(3, 3);
    (provider === 'claude' ? mica : pip)(brush(ctx), part);
    frames.push([part, canvas.toDataURL('image/png')]);
  }
  layers.set(provider, frames);
  return frames;
}
export function assistantCharacter(provider, decorative = false) {
  const claude = provider === 'claude',
    name = claude ? 'Claude Code' : 'Codex';
  const mark = document.createElement('span');
  mark.className = 'assistant-character ' + (claude ? 'character-mica' : 'character-pip');
  if (decorative) mark.setAttribute('aria-hidden', 'true');
  else {
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', name);
    mark.title = (claude ? 'Mica' : 'Pip') + ' · ' + name;
  }
  const frames = sprites(provider);
  if (!frames) {
    mark.textContent = decorative ? '' : name;
    return mark;
  }
  const pose = document.createElement('span');
  pose.className = 'character-pose';
  mark.append(pose);
  for (const [part, src] of frames) {
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.src = src;
    img.className = 'character-' + part;
    if (part === 'ground') mark.prepend(img);
    else pose.append(img);
  }
  return mark;
}
