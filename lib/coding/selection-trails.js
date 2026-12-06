import { createHash } from 'node:crypto';
import { SourceContinuity } from './source-continuity.js';
import { relocationGroup } from './refactor-index.js';
import { verifiedText } from './files.js';

// A frame keeps a name-and-digest inventory for the selected language and role.
// Only selected files and alternatives offered to the person need private text.
// Unchanged source can still be read from the project's immutable opening capture.
const maxBytes = 8 * 1024 * 1024,
  maxEntries = 36000,
  maxFrames = 64,
  maxHeads = 512;

// After both retention tiers fill, remember which keys lost their last known
// point. A Bloom filter false positive can only request explicit confirmation.
function evictionBits(key) {
  const hash = createHash('sha256').update(key).digest();
  return [0, 4, 8].map((offset) => hash.readUInt32LE(offset) % (65536 * 8));
}
const keyOf = (s) =>
  s.choiceId || JSON.stringify([s.file, s.anchor, s.column ?? null, s.workingHash ?? null]);
const pointOf = (seed, snapshot) => ({
  file: seed.file,
  line: seed.anchor,
  column: seed.column,
  hash: snapshot.files.get(seed.file)?.hash,
});
function samePoint(a, b) {
  return a.file === b.file && a.line === b.line && a.column === b.column && a.hash === b.hash;
}
export class SelectionTrails {
  constructor(capture) {
    this.capture = capture;
    this.version = 0;
    this.heads = new Map();
    this.offers = new Map();
  }
  begin(current, base, pins) {
    this.current = current;
    this.base = base;
    this.pins = pins;
    this.frames = new Map();
    this.resolvers = new Map();
    this.observed = [];
    this.suppressed = new Set();
    this.narrow = false;
    this.draftBytes = 0;
    this.draftEntries = 0;
  }
  frame(file) {
    const family = relocationGroup(file);
    if (!family) return null;
    if (this.frames.has(family)) return this.frames.get(family);
    if (this.inventoryVersion !== this.current.generation) {
      this.families = new Map();
      for (const [name, meta] of this.current.files) {
        const group = relocationGroup(name);
        if (!group) continue;
        if (!this.families.has(group)) this.families.set(group, new Map());
        this.families.get(group).set(name, meta);
      }
      this.inventoryVersion = this.current.generation;
    }
    const files = this.families.get(family) ?? new Map();
    if (this.draftEntries + files.size > maxEntries) {
      this.frames.set(family, null);
      return null;
    }
    this.draftEntries += files.size;
    const result = {
      origin: this.capture.origin,
      root: this.capture.root,
      files,
      texts: new Map(),
      bytes: 0,
      objectIds: new Map(),
      generation: this.current.generation,
      partial:
        this.current.partial || [...this.current.unexamined].some((f) => relocationGroup(f) === family),
    };
    this.frames.set(family, result);
    return result;
  }
  retain(frame, point, provided) {
    if (!frame || !point.hash || frame.files.get(point.file)?.hash !== point.hash) return false;
    if (this.current.objectIds.has(point.file))
      frame.objectIds.set(point.file, this.current.objectIds.get(point.file));
    if (this.capture.files.get(point.file)?.hash === point.hash || frame.texts.has(point.hash))
      return true;
    const bytes = frame.files.get(point.file).size;
    if (this.draftBytes + bytes > maxBytes) return false;
    try {
      const text = provided ?? verifiedText(this.current.root, point.file, point.hash);
      frame.texts.set(point.hash, text);
      frame.bytes += bytes;
      this.draftBytes += bytes;
      return true;
    } catch {
      return false;
    }
  }
  bind(seed, pin) {
    const key = keyOf(seed);
    if (
      this.heads.has(key) ||
      !pin ||
      seed.file !== pin.file ||
      seed.workingHash !== pin.hash ||
      seed.anchor !== pin.line ||
      seed.column !== pin.column
    )
      return;
    const point = { file: pin.file, line: pin.line, column: pin.column, hash: pin.hash };
    const offer = this.offers.get(pin.revision);
    const offered = offer?.find((o) => samePoint(o.point, point));
    let frame = offered?.frame;
    // A choice may arrive after a worker restart. The current file can establish
    // a fresh starting generation only if its bytes still match the chosen one.
    if (!frame && this.current.files.get(pin.file)?.hash === pin.hash) frame = this.frame(pin.file);
    if (
      frame &&
      !frame.texts.has(point.hash) &&
      this.capture.files.get(point.file)?.hash !== point.hash
    ) {
      // Never add present-day metadata to a previously observed frame.
      if (frame.files.get(pin.file)?.hash === pin.hash && frame.bytes + pin.bytes <= maxBytes) {
        frame.texts.set(pin.hash, pin.text);
        frame.bytes += pin.bytes;
      } else frame = null;
    }
    if (frame) {
      const rejected = new Map((pin.alternatives ?? []).map((f) => [f, frame.files.get(f)?.hash]));
      this.heads.set(key, { point, frame, rejected, former: [], method: 'chosen source' });
      this.version++;
      this.trim();
    }
  }
  resolve(seed, onOptions) {
    const key = keyOf(seed);
    this.bind(seed, this.pins?.get(seed.choiceId));
    const head = this.heads.get(key);
    let hit;
    if (!head) {
      hit = this.base.map(seed, onOptions);
      if (
        hit &&
        this.forgotten &&
        evictionBits(key).every((bit) => this.forgotten[bit >>> 3] & (1 << (bit & 7)))
      ) {
        onOptions?.([pointOf(hit.seed, this.current)]);
        hit = null;
      }
    } else {
      for (const file of head.former) this.suppressed.add(file);
      for (const [file, hash] of head.rejected) {
        this.suppressed.add(file);
        if (this.current.files.get(file)?.hash !== hash) this.narrow = true;
      }
      const point = head.point;
      const { workingHash, ...from } = seed;
      Object.assign(from, { file: point.file, anchor: point.line, column: point.column });
      if (this.current.files.get(point.file)?.hash === point.hash) hit = { seed: from };
      else if (head.frame) {
        if (!this.resolvers.has(head.frame))
          this.resolvers.set(head.frame, new SourceContinuity(head.frame, this.current));
        const resolver = this.resolvers.get(head.frame);
        hit = resolver.followObject(from) ?? resolver.map(from, onOptions);
      } else if (seed.workingHash && point.file === seed.file && point.hash === seed.workingHash)
        hit = this.base.map(seed, onOptions);
      if (
        hit &&
        !hit.followedObject &&
        (head.rejected.has(hit.seed.file) || head.former.includes(hit.seed.file)) &&
        hit.seed.file !== point.file
      ) {
        onOptions?.([pointOf(hit.seed, this.current)]);
        hit = null;
      }
      if (hit) {
        if (
          !hit.method &&
          !samePoint(pointOf(hit.seed, this.current), {
            file: seed.file,
            line: seed.anchor,
            column: seed.column,
            hash: seed.workingHash ?? this.capture.files.get(seed.file)?.hash,
          })
        )
          hit = { ...hit, method: head.method };
        if (hit.method && point.file !== seed.file && point.file !== hit.seed.file)
          hit = { ...hit, via: { file: point.file, line: point.line, column: point.column } };
        else if (head.via && hit.seed.file === point.file) hit = { ...hit, via: head.via };
        if (head.renamed && samePoint(pointOf(hit.seed, this.current), point))
          hit = { ...hit, renamed: true };
        if (hit.method && hit.seed.file !== seed.file) this.suppressed.add(seed.file);
      }
    }
    if (hit && hit.seed.file !== seed.file) this.suppressed.add(seed.file);
    if (hit && (head || hit.method || seed.choiceId))
      this.observed.push({
        key,
        origin: seed.file,
        head,
        point: pointOf(hit.seed, this.current),
        via: hit.via,
        renamed: hit.renamed,
        method: hit.method ?? head?.method ?? 'chosen source',
      });
    return hit;
  }
  stage(packet, { foreground, offers = true }) {
    const updates = [],
      offered = [];
    if (foreground && !this.current.partial)
      for (const pending of this.observed) {
        const { key, origin, head, point, method, via, renamed } = pending;
        if (
          !packet.ledger.some(
            (r) => r.file === point.file && r.hash === point.hash && r.anchors.includes(point.line),
          )
        )
          continue;
        if (head?.frame?.generation === this.current.generation && samePoint(point, head.point))
          continue;
        const frame = this.frame(point.file);
        const former = new Set(head?.former);
        if (point.file !== origin) former.add(origin);
        if (head && point.file !== head.point.file) former.add(head.point.file);
        former.delete(point.file);
        const rejected = head?.rejected ?? new Map();
        const retained = this.retain(frame, point);
        // A vacated source path can be reused before the next request. Keep its
        // intermediate revision to distinguish later additions from surviving controls.
        if (retained)
          for (const file of former) {
            const meta = frame.files.get(file);
            if (meta) this.retain(frame, { file, hash: meta.hash });
          }
        // Keep the old competitor's bytes if they still represent this frame.
        if (retained)
          for (const [file, hash] of rejected) {
            if (frame.files.get(file)?.hash === hash)
              this.retain(frame, { file, hash }, head?.frame?.texts.get(hash));
          }
        updates.push([
          key,
          {
            point,
            method,
            via,
            renamed,
            frame: retained ? frame : null,
            rejected,
            former: [...former].slice(-16),
          },
        ]);
      }
    if (offers) {
      const points = [
        ...(packet.continuity?.items ?? []).flatMap((item) => item.options ?? []),
        ...(packet.brief?.wordingChoice?.options ?? []).map((o) => ({
          ...o,
          hash: o.workingHash ?? o.captureHash,
        })),
      ];
      for (const point of points) {
        const frame = this.frame(point.file);
        if (frame && frame.files.get(point.file)?.hash === point.hash) {
          this.retain(frame, point);
          offered.push({ point, frame });
        }
      }
    }
    this.staged = { id: packet.id, updates, offered, offers };
    this.frames = null;
    this.resolvers = null;
    this.observed = [];
  }
  accept(id, foreground = true) {
    const s = this.staged;
    if (!s || s.id !== id) return;
    if (foreground && s.updates.length) this.version++;
    if (foreground)
      for (const [key, head] of s.updates) {
        this.heads.delete(key);
        this.heads.set(key, head);
      }
    if (s.offers && s.offered.length) {
      this.offers.set(id, s.offered);
      while (this.offers.size > 2) this.offers.delete(this.offers.keys().next().value);
    }
    this.staged = null;
    this.trim();
  }
  trim() {
    while (this.heads.size > maxHeads) {
      const key = this.heads.keys().next().value;
      this.forgotten ??= new Uint8Array(65536);
      for (const bit of evictionBits(key)) this.forgotten[bit >>> 3] |= 1 << (bit & 7);
      this.heads.delete(key);
    }
    const seen = new Set();
    let bytes = 0,
      entries = 0;
    const keep = (frame) => {
      if (!frame) return false;
      if (seen.has(frame)) return true;
      if (bytes + frame.bytes > maxBytes || entries + frame.files.size > maxEntries) return false;
      seen.add(frame);
      bytes += frame.bytes;
      entries += frame.files.size;
      return true;
    };
    for (const [id, points] of [...this.offers].reverse()) {
      const retained = points.filter((o) => keep(o.frame));
      if (retained.length) this.offers.set(id, retained);
      else this.offers.delete(id);
    }
    let recent = 0;
    for (const head of [...this.heads.values()].reverse())
      if (++recent > maxFrames || !keep(head.frame)) head.frame = null;
  }
}
