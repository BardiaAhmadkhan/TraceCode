import { el } from '/dom.js';
import { assistantCharacter } from './assistant-character.js';

const width = 356,
  height = 120;
const inks = ['#73918f', '#56729b', '#304b92'];
// The two foot contacts are actual curve knots, shared by the illustration and its perch.
const perchX = 47,
  railY = 61,
  characterWidth = 78,
  halfStance = (8 * characterWidth) / 96;
const footL = perchX - halfStance,
  footR = perchX + halfStance;
const lead = [4, 17, 29, footL, footR, 68, 82];
const bands = inks.map((ink, i) => {
  const end = width - 23 + i * 9;
  const points = [...lead, ...Array.from({ length: 27 }, (_, k) => 94 + (k * (end - 94)) / 26)];
  // The fan and spline spacing belong to the drawing and stay fixed through each frame.
  const knots = points.map((x, i) => {
    const t = (x - points[0]) / (end - points[0]);
    const opening = Math.min(1, Math.max(0, (x - 68) / 70));
    const dx = i + 1 < points.length ? points[i + 1] - x : 0;
    return {
      x,
      t,
      fan: opening * opening * (3 - 2 * opening),
      blend: t * t * (3 - 2 * t),
      dx,
      previous: Math.max(0, i - 1),
      next: Math.min(points.length - 1, i + 2),
    };
  });
  return {
    ink,
    knots,
    base: new Float64Array(points.length),
    samples: new Float64Array(points.length),
  };
});

// A compact bump meets the straight rails with zero slope and curvature.
function fold(t, center, radius) {
  const u = (t - center) / radius;
  const v = Math.max(0, 1 - u * u);
  return v * v * v;
}

// Resistance near the frame edges keeps a fully tilted strand in view without
// flattening its tip or stopping its motion abruptly.
function framed(y) {
  if (y < 12) return 4 + 8 * Math.exp((y - 12) / 8);
  if (y > height - 12) return height - 4 - 8 * Math.exp((height - 12 - y) / 8);
  return y;
}

// A brief weight transfer travels outward along the wire and fades with distance.
function impulse(time) {
  const phase = ((time % 6.2) + 6.2) % 6.2;
  if (phase >= 1.5) return 0;
  const u = phase / 1.5;
  return Math.sin(Math.PI * u) ** 2 * Math.sin(2 * Math.PI * u);
}
function supportY(x, seconds, shift) {
  const distance = Math.abs(x - perchX);
  return (
    railY +
    4.8 * fold(x, perchX + 4.5 * shift, 44) +
    4.6 * Math.exp(-distance / 165) * impulse(seconds - distance / 136)
  );
}

function draw(ctx, seconds, lean, lift, mono, character) {
  ctx.clearRect(0, 0, width, height);
  ctx.lineWidth = 0.86;
  ctx.lineCap = 'round';
  const phase = seconds * 0.77;
  const shift = impulse(seconds);
  const left = supportY(footL, seconds, shift),
    right = supportY(footR, seconds, shift);
  const displacement = (left + right) / 2 - railY;
  const tilt = Math.atan2(right - left, footR - footL);
  // Translation uses the sprite's own height so the feet stay on the wire at any zoom.
  character.style.transform =
    'translateY(' +
    ((100 * displacement) / ((characterWidth * 80) / 96)).toFixed(3) +
    '%) rotate(' +
    tilt.toFixed(5) +
    'rad)';
  character.style.setProperty('--perch-wing', (-5 * shift).toFixed(2) + 'deg');
  for (const [band, { ink, knots, base, samples }] of bands.entries()) {
    const delay = band * 0.26;
    const crest = 0.555 + 0.036 * Math.sin(phase - delay) + 0.022 * lean;
    const trough = 0.725 + 0.038 * Math.sin(phase - 0.94 - delay) + 0.016 * lean;
    const rise = 31 + 6.5 * Math.sin(phase - 0.48 - delay) - 6 * lift;
    const fall = 28 + 5.5 * Math.sin(phase - 1.48 - delay) + 5 * lift;
    const spread = 0.032 + 0.012 * Math.cos(phase - delay);
    for (let i = 0; i < knots.length; i++) base[i] = supportY(knots[i].x, seconds, shift);
    ctx.strokeStyle = mono || ink;
    ctx.beginPath();
    for (let strand = 0; strand < 8; strand++) {
      const edge = (strand - 3.5) / 3.5;
      for (let i = 0; i < knots.length; i++) {
        const { t, fan, blend } = knots[i];
        const a = fold(t, crest + edge * spread + (band - 1) * 0.012, 0.246);
        const b = fold(t, trough - edge * spread * 0.66, 0.241);
        samples[i] = framed(
          base[i] +
            fan * ((band - 1) * 7.4 - 6 * blend + edge * 0.85) -
            (rise - edge * 3.6) * a +
            (fall + edge * 4.2) * b,
        );
      }
      ctx.moveTo(knots[0].x, samples[0]);
      for (let i = 0; i < knots.length - 1; i++) {
        const { x, dx, previous, next } = knots[i];
        // Adjacent cubic segments share a tangent, including as the fold travels.
        const left =
          ((samples[i + 1] - samples[previous]) * dx) / (3 * (knots[i + 1].x - knots[previous].x));
        const right = ((samples[next] - samples[i]) * dx) / (3 * (knots[next].x - x));
        ctx.bezierCurveTo(
          x + dx / 3,
          samples[i] + left,
          x + (2 * dx) / 3,
          samples[i + 1] - right,
          x + dx,
          samples[i + 1],
        );
      }
    }
    ctx.stroke();
  }
}

// Critically damped response keeps pointer movement continuous at any refresh rate.
function follow(axis, dt) {
  const rate = 9,
    offset = axis.value - axis.target;
  const impulse = (axis.speed + rate * offset) * dt,
    decay = Math.exp(-rate * dt);
  axis.value = axis.target + (offset + impulse) * decay;
  axis.speed = (axis.speed - rate * impulse) * decay;
}
export function createReplyWait(announce) {
  const figure = el('figure', 'reply-wait'),
    art = el('div', 'reply-wait-art'),
    canvas = el('canvas'),
    caption = el('figcaption', 'reply-wait-caption', 'Waiting for a reply'),
    motion = matchMedia('(prefers-reduced-motion: reduce)'),
    contrast = matchMedia('(forced-colors: active)');
  canvas.setAttribute('aria-hidden', 'true');
  art.style.setProperty('--perch-aspect', width + ' / ' + height);
  art.style.setProperty('--perch-width', (100 * characterWidth) / width + '%');
  art.style.setProperty('--perch-left', (100 * (perchX - (characterWidth * 44) / 96)) / width + '%');
  art.append(canvas);
  figure.append(art, caption);
  const x = { value: 0, speed: 0, target: 0 },
    y = { ...x };
  let anchor = null,
    perched = null,
    delay,
    ctx,
    visible = false,
    frame = 0,
    previous = null,
    next = 0,
    seconds = 0,
    mono = '';
  function reset() {
    seconds = 0;
    for (const axis of [x, y]) axis.value = axis.speed = axis.target = 0;
  }
  function paintSize() {
    if (!ctx || !perched || !figure.isConnected) return;
    const box = canvas.getBoundingClientRect(),
      scale = Math.min(devicePixelRatio || 1, 2);
    if (!box.width || !box.height) return;
    const w = Math.round(box.width * scale),
      h = Math.round(box.height * scale);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
    mono = contrast.matches ? getComputedStyle(canvas).color : '';
    draw(ctx, seconds, x.value, y.value, mono, perched);
  }
  function tick(now) {
    if (now + 0.5 >= next) {
      const dt = previous === null ? 0 : Math.min((now - previous) / 1000, 0.075);
      previous = now;
      const interval = 1000 / 60;
      next = next
        ? next + interval * (1 + Math.floor(Math.max(0, now - next) / interval))
        : now + interval;
      seconds += dt;
      follow(x, dt);
      follow(y, dt);
      draw(ctx, seconds, x.value, y.value, mono, perched);
    }
    frame = requestAnimationFrame(tick);
  }
  function playback() {
    cancelAnimationFrame(frame);
    frame = 0;
    previous = null;
    next = 0;
    if (ctx && visible && !document.hidden && !motion.matches && figure.isConnected)
      frame = requestAnimationFrame(tick);
  }
  function preferenceChanged() {
    if (motion.matches) {
      reset();
      paintSize();
    }
    playback();
  }
  const resize = new ResizeObserver(paintSize);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    playback();
  });
  canvas.onpointermove = (event) => {
    if (motion.matches || event.pointerType === 'touch') return;
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    x.target = Math.max(-1, Math.min(1, (2 * (event.clientX - box.left)) / box.width - 1));
    y.target = Math.max(-1, Math.min(1, (2 * (event.clientY - box.top)) / box.height - 1));
  };
  canvas.onpointerleave = canvas.onpointercancel = () => {
    x.target = y.target = 0;
  };
  return function show(turn, provider) {
    // A resumed wait follows the answered decision. Keep its author and any
    // preceding messages in place while the new activity is shown below them.
    const first = turn && !turn.body.hasChildNodes();
    const nextAnchor = turn ? (first ? turn.character : turn.draft) : null;
    if (nextAnchor === anchor) return;
    clearTimeout(delay);
    if (perched) {
      perched.style.removeProperty('transform');
      perched.style.removeProperty('--perch-wing');
      if (perched === anchor) figure.replaceWith(perched);
      else perched.remove();
      perched = null;
    }
    figure.remove();
    resize.disconnect();
    visibility.disconnect();
    document.removeEventListener('visibilitychange', playback);
    motion.removeEventListener('change', preferenceChanged);
    contrast.removeEventListener('change', paintSize);
    cancelAnimationFrame(frame);
    frame = 0;
    visible = false;
    previous = null;
    next = 0;
    reset();
    anchor = nextAnchor;
    if (!anchor) return;
    delay = setTimeout(() => {
      if (!anchor.isConnected) return;
      anchor.after(figure);
      perched = first ? turn.character : assistantCharacter(provider, true);
      perched.dataset.phase = 'working';
      const foot = provider === 'claude' ? 69 : 70;
      art.style.setProperty(
        '--perch-top',
        (100 * (railY - (characterWidth * foot) / 96)) / height + '%',
      );
      art.style.setProperty('--perch-pivot', (100 * 44) / 96 + '% ' + (100 * foot) / 80 + '%');
      art.append(perched);
      ctx ??= canvas.getContext('2d');
      canvas.hidden = !ctx;
      figure.classList.toggle('reply-wait-fallback', !ctx);
      announce();
      if (!ctx) return;
      paintSize();
      resize.observe(canvas);
      visibility.observe(canvas);
      motion.addEventListener('change', preferenceChanged);
      contrast.addEventListener('change', paintSize);
      document.addEventListener('visibilitychange', playback);
    }, 480);
  };
}
