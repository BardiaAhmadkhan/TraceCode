import { crossFileChanges, changeSeeds } from './change-context.js';
import { factualPassages } from './fact-facets.js';
import { reportValueEvidence } from './report-evidence.js';
import { combineContext } from './batched-context.js';
import { symbolEvidence, symbolSeeds } from './symbol-evidence.js';
import { copyWording, factualSearchText } from './request-language.js';
import { parentPort, workerData } from 'node:worker_threads';
import { connectedSources } from './connected-sources.js';
import { ModuleContext, firstPartySource } from './module-context.js';
import { ModuleReferences } from './module-references.js';
import { TaskSearch } from './task-search.js';
import { PathSuffixes } from './path-suffixes.js';
import { maskedText } from '../security/credentials.js';
import {
  collectionQuery,
  documentedCollection,
  guideOwner,
  targetsCollection,
} from './project-collections.js';
import { assembleSelection, groupedBasis } from './selection.js';
import { styleSources } from './style-source.js';
import { approaches, evidenceQuery } from './task-intent.js';
import { RefactorIndex } from './refactor-index.js';
import { WorkingSources } from './working-sources.js';
import { SelectionTrails } from './selection-trails.js';
import { SourceContinuity } from './source-continuity.js';
const capture = workerData.snapshot,
  catalog = new WorkingSources(capture);
let globalSearch, globalAtlas, collection, indexedGeneration, last, refactors, lastWording;
function refreshSearch(snapshot) {
  const rebuild =
    !globalSearch ||
    globalSearch.snapshot.generation !== snapshot.generation ||
    globalSearch.unreadable;
  if (!globalSearch) globalSearch = new TaskSearch(snapshot, capture.searchBytes);
  else if (rebuild) globalSearch.update(snapshot);
  if (!globalAtlas || rebuild) {
    globalAtlas = new ModuleContext(globalSearch);
    globalAtlas.generation = snapshot.generation;
    collection?.search.resetIndex();
    collection = undefined;
  }
}
function applicationView(blocked) {
  if (collection === undefined) {
    // An excluded guide cannot determine the ranking or poison later, unrestricted requests.
    if (
      globalSearch.documents.some(
        (d) => /^readme(?:\.(?:md|rst|txt))?$/i.test(d.file) && blocked.has(d.file),
      )
    )
      return null;
    collection = documentedCollection(globalSearch, blocked);
  }
  return collection && !blocked.has(collection.guide) ? collection : null;
}
const pins = new Map(),
  trails = new SelectionTrails(capture);

function rankNavigation(snapshot, policy, query, file, offset, allowed, omit) {
  let search = globalSearch,
    atlas = globalAtlas,
    hits = [];
  if (query) {
    const local = !file && !policy.only && policy.application && applicationView(omit);
    if (local && targetsCollection(local, query)) {
      hits = local.search.find(query, policy.kind, omit, new Set(), false, omit);
      if (hits.length) ({ search, atlas } = local);
    }
    if (!hits.length) hits = search.find(query, policy.kind, omit, new Set(), false, omit);
  }
  if (file)
    hits = [
      ...atlas.neighbors(file, query || policy.query),
      ...hits,
      ...atlas.importers(file, allowed),
    ];
  else
    hits = [
      ...hits.slice(0, 2),
      ...atlas.concepts(query, omit).slice(0, 2),
      ...atlas.expand(hits, [], query, omit),
      ...hits.slice(2),
    ];
  const symbols = query ? symbolSeeds(symbolEvidence(search, query, omit)) : [];
  hits = [...symbols, ...hits];
  const seen = new Set();
  return {
    ...(file && { outline: atlas.outline(file, offset) }),
    hits: hits
      .filter((h) => {
        const key = h.file + '#' + (h.moduleHint ? h.anchor : 'file');
        return allowed(h.file) && !seen.has(key) && seen.add(key);
      })
      .slice(0, 5)
      .map((h) => ({
        file: h.file,
        line: h.anchor,
        ...(h.first && { first: h.first, last: h.last }),
        hash: snapshot.files.get(h.file)?.hash,
        reason: h.reason,
      })),
  };
}

parentPort.on('message', ({ id, args, choices, allowed, accept, promote, navigation }) => {
  if (accept) {
    trails.accept(accept, promote);
    return;
  }
  if (navigation) {
    try {
      const { policy, query = '', file, module = '', offset = 0, dirty = false } = navigation;
      if (!policy) throw Error('The request context expired. Prepare the request again.');
      const allowed = (f) =>
        !policy.blocked.has(f) &&
        (!policy.only || policy.only.has(f)) &&
        (!module || f.startsWith(module + '/'));
      if (
        navigation.windows &&
        navigation.windows.every((w) => allowed(w.file) && globalAtlas?.docs.has(w.file)) &&
        catalog.knownWindows(
          navigation.windows.map((w) => w.file),
          policy.privacyRevision,
        )
      ) {
        parentPort.postMessage({ navigation: id, value: { authorized: true } });
        return;
      }
      const snapshot = catalog.refresh({
        drafting: !dirty && !navigation.windows && !navigation.suffixes && !navigation.importers,
      });
      if (snapshot.privacyRevision !== policy.privacyRevision)
        throw Error('Project privacy settings changed. Prepare the request again.');
      refreshSearch(snapshot);
      const atlas = globalAtlas;

      if (file && (!allowed(file) || !atlas.docs.has(file)))
        throw Error('The requested source is unavailable in this context.');
      let value;
      if (navigation.importers) {
        if (!policy.largeProject || !file || !policy.navigationRequest)
          throw Error('Static import lookup is unavailable in this context.');
        atlas.references ??= new ModuleReferences(atlas);
        value = atlas.references.find(
          file,
          !!navigation.importers.testsOnly,
          allowed,
          navigation.importers.cursor,
          policy.navigationRequest,
          snapshot.partial ||
            Array.from(snapshot.unexamined).some((f) => allowed(f) && maskedText(f) === f),
        );
      } else if (navigation.suffixes) {
        if (
          !policy.largeProject ||
          !Array.isArray(navigation.suffixes) ||
          navigation.suffixes.length > 4
        )
          throw Error('Path resolution is unavailable for this request.');
        atlas.suffixes ??= new PathSuffixes(atlas.docs.keys());
        value = {
          resolutions: navigation.suffixes.map((suffix) => {
            if (
              snapshot.partial ||
              [...snapshot.unexamined].some(
                (f) => allowed(f) && (f === suffix || f.endsWith('/' + suffix)) && maskedText(f) === f,
              )
            )
              return { status: 'incomplete' };
            const { matches, more } = atlas.suffixes.lookup(
              suffix,
              (f) => allowed(f) && maskedText(f) === f,
            );
            if (matches.length === 1 && !more)
              return { file: matches[0], hash: snapshot.files.get(matches[0]).hash };
            return matches.length
              ? { status: 'ambiguous', choices: matches, more }
              : { status: 'not_found' };
          }),
        };
      } else if (navigation.windows) {
        if (!navigation.windows.every((w) => allowed(w.file) && atlas.docs.has(w.file)))
          throw Error('A source window falls outside this request context.');
        value = { authorized: true };
      } else if (!query && !file && !navigation.questions)
        value = atlas.directory(module, allowed, offset);
      else {
        const omit = new Set([...atlas.docs.keys()].filter((f) => !allowed(f)));
        if (navigation.questions) {
          if (
            !Array.isArray(navigation.questions) ||
            navigation.questions.length < 2 ||
            navigation.questions.length > 4 ||
            navigation.questions.some((q) => typeof q !== 'string' || !q.trim() || q.length > 240) ||
            file ||
            query ||
            offset
          )
            throw Error('Supply two to four independent source questions.');
          const cached = new Map();
          const lists = navigation.questions.map((q) => {
            const key = q.trim();
            if (!cached.has(key))
              cached.set(key, rankNavigation(snapshot, policy, key, null, 0, allowed, omit).hits);
            return cached.get(key);
          });
          value = { questionCount: lists.length, hits: combineContext(lists) };
        } else value = rankNavigation(snapshot, policy, query, file, offset, allowed, omit);
      }
      parentPort.postMessage({ navigation: id, value });
    } catch (e) {
      parentPort.postMessage({ navigation: id, error: e.message });
    }
    return;
  }
  try {
    for (const id of pins.keys()) if (!allowed.has(id)) pins.delete(id);
    for (const [id, choice] of choices) pins.set(id, choice);
    const {
      task,
      interpretation,
      previousRequest,
      outcome,
      scope: requestedScope,
      budget,
      selection,
      basis,
      notes,
      appearance,
      reference,
      excluded,
    } = args;
    // Editing replacement text can share the warm catalog. A new named control
    // needs a fresh inventory even if the person just came back from the preview.
    const wordingTarget = !args.raw && !selection ? copyWording(task).current : null;
    const checkNewWording = wordingTarget && wordingTarget !== lastWording;
    lastWording = wordingTarget;
    const snapshot = catalog.refresh({
      drafting: args.drafting && !checkNewWording,
      extra: basis.seeds.map((s) => s.file),
    });
    const project = { ...workerData, snapshot, capture };
    if (
      !args.raw &&
      (args.drafting || !selection) &&
      !snapshot.partial &&
      !refactors?.transient &&
      !globalSearch?.unreadable &&
      !collection?.search.unreadable &&
      args.previousPacket &&
      last?.packet.id === args.previousPacket &&
      last.generation === snapshot.generation &&
      last.trailVersion === trails.version
    ) {
      parentPort.postMessage({ id, packet: last.packet, policy: last.policy });
      return;
    }
    refreshSearch(snapshot);
    let search = globalSearch,
      atlas = globalAtlas;
    if (!refactors || refactors.transient || indexedGeneration !== snapshot.generation)
      refactors = new RefactorIndex(capture, snapshot);
    indexedGeneration = snapshot.generation;
    const continuity = new SourceContinuity(capture, snapshot, refactors, pins);
    trails.begin(snapshot, continuity, pins);
    if (args.raw) {
      continuity.apply(basis, notes, selection, trails);
      const packet = assembleSelection(project, selection, budget, basis, notes, requestedScope);
      trails.stage(packet, { foreground: true, offers: false });
      const policy = {
        largeProject: !snapshot.partial && search.documents.length >= 48,
        privacyRevision: snapshot.privacyRevision,
        blocked: new Set(trails.suppressed),
        only:
          requestedScope === 'direct' || basis.continuity?.unresolved
            ? new Set(packet.ledger.map((r) => r.file))
            : null,
        kind: 'general',
        query: '',
      };
      parentPort.postMessage({
        id,
        packet,
        policy,
        ...(workerData.measureIndex &&
          search && {
            indexMetrics: { ...search.io, files: search.documents.length, symbols: search.symbolCount },
          }),
      });
      return;
    }
    const kind = interpretation.intent;
    const visual = interpretation.visual ? appearance : null;
    const localVisual = interpretation.visual && !interpretation.runtime;
    const scope = requestedScope ?? (interpretation.selectedOnly || localVisual ? 'direct' : 'related');
    const constrained =
      selection?.kind === 'file' ||
      (selection?.kind === 'group' && selection.items.every((i) => i.selection.kind === 'file')) ||
      requestedScope === 'direct' ||
      (interpretation.selectedOnly && (!visual || /\b(?:this|selected) (?:file|line)\b/i.test(task)));
    const recorded = basis.recording || basis.members?.some((m) => m.recording);
    function applyVisualScope(part, leaf) {
      if (localVisual && leaf?.spanId && part.recording?.background) {
        part.seeds = part.seeds.filter((s) => !s.linkedTrace);
        delete part.recording.background;
      }
      if (!localVisual || leaf?.spanId || !['workflow', 'interaction', 'control'].includes(leaf?.kind))
        return;
      const hadOther = part.seeds.some((s) => s.layer !== 'ui');
      part.seeds = part.seeds.filter((s) => s.layer === 'ui' || s.focused);
      part.recording = null;
      if (leaf.kind === 'interaction')
        part.facts = part.facts.filter((f) => f.startsWith('Trace ') || f.startsWith('ui ·'));
      if (leaf.kind === 'control') part.facts = part.facts.filter((f) => !f.startsWith('Bound '));
      if (hadOther && !notes.includes('This visual request uses the selected interface evidence.'))
        notes.push('This visual request uses the selected interface evidence.');
    }
    let members;
    if (basis.members) {
      for (const m of basis.members) {
        applyVisualScope(m, m.selection);
        if (!interpretation.visual) m.appearance = null;
      }
      Object.assign(basis, groupedBasis(basis.members));
      members = basis.members.map(
        ({ label, title, selection, location, appearance, recording, evidence, facts, batch }) => ({
          label,
          ...(batch && { batch }),
          title,
          selection,
          location:
            location ?? (selection.kind === 'control' ? { ...selection.source, column: 1 } : undefined),
          ...(selection.kind === 'control' && { bindings: facts }),
          appearance,
          recording,
          evidence,
          path: recording ? facts.filter((f) => !f.startsWith('Trace ')) : undefined,
        }),
      );
    }
    applyVisualScope(basis, selection);
    continuity.apply(basis, notes, selection, trails);
    if (snapshot.partial)
      notes.push('Only part of the working folder could be checked. Search results may be incomplete.');
    const originalFiles = new Set(basis.seeds.map((s) => s.file));
    const styles = !constrained
      ? styleSources(
          project.snapshot,
          members ? members.flatMap((m) => m.appearance?.rules ?? []) : visual?.rules,
        )
      : [];
    if (members) {
      const byRule = new Map(styles.map((s) => [s.file + '\0' + s.selector, s]));
      for (const member of members)
        member.styles = (member.appearance?.rules ?? [])
          .map((r) => byRule.get(r.file + '\0' + r.selector))
          .filter(Boolean)
          .map(({ file, first, last, selector }) => ({ file, first, last, selector }));
    }
    const blocked = new Set(excluded.filter((f) => !originalFiles.has(f)));
    const chosen = basis.seeds.filter((s) => s.choiceId);
    const rejected = new Set(chosen.flatMap((s) => pins.get(s.choiceId)?.alternatives ?? []));
    for (const file of trails.suppressed) rejected.add(file);
    for (const file of originalFiles) rejected.delete(file);
    const scoped =
      !!selection &&
      (constrained ||
        !!recorded ||
        !!basis.continuity?.unresolved ||
        trails.narrow ||
        chosen.some((s) => !pins.has(s.choiceId)));
    let activeQuery = evidenceQuery(scoped ? task : task + '\n' + outcome);
    const initialAnchors = new Set([...originalFiles, ...styles.map((s) => s.file)]);
    const local =
      !selection &&
      !previousRequest &&
      !args.raw &&
      !interpretation.readOnly &&
      !scoped &&
      applicationView(blocked);
    const localQuery = local && collectionQuery(activeQuery);
    let localHits;
    if (localQuery && targetsCollection(local, localQuery)) {
      const hits = local.search.find(localQuery, kind, blocked, initialAnchors, false, rejected);
      if (hits.length && !local.search.wordingChoice && !local.search.unreadable) {
        ({ search, atlas } = local);
        activeQuery = localQuery;
        localHits = hits;
      }
    }
    const factQuery = interpretation.readOnly ? factualSearchText(activeQuery) : activeQuery;
    const anchorFiles = initialAnchors;
    const find = (query, explicitOnly) =>
      search.find(query, kind, new Set(), anchorFiles, explicitOnly, rejected, false, blocked);
    let found;
    const previousTarget = previousRequest && !scoped ? copyWording(activeQuery) : null;
    if (previousTarget && !previousTarget.current && !previousTarget.focused) {
      // A new file reference takes precedence over the previous turn. A short
      // adjustment without a new target may still need the original reference.
      found = find(activeQuery, true);
      if (!found.length)
        found = find(
          search.notes.length ? activeQuery : activeQuery + '\n' + evidenceQuery(previousRequest.task),
          false,
        );
    } else found = localHits ?? find(activeQuery, scoped);
    // Prior task wording alone has no authority to select files. A follow-up to a
    // saved request may use its confirmed edit receipts when the working bytes still match.
    const receipts = (args.priorSites ?? []).filter(
      (s) => s.attribution === 'confirmed' && !blocked.has(s.file),
    );
    // A saved request is context, not an instruction to override a new subject.
    const refersBack =
      /\b(?:this|that|these|those|previous|last|earlier|your|the)\s+(?:changes?|edits?|adjustments?|updates?|patch|result|request)\b|\b(?:retest|verify|check|test|adjust|explain)\s+(?:it|that|them|those)\b|^\s*(?:what|which actions?) should I (?:check|test|retest|verify)(?: next)?\s*[?.!]*\s*$/i.test(
        task,
      );
    const previousEdits = !!(
      receipts.length &&
      previousTarget &&
      !previousTarget.focused &&
      !previousTarget.current &&
      refersBack &&
      !found.some((s) => s.reason === 'Named in request') &&
      !search.notes.length &&
      !/[\x60"“][^\x60"”]+[\x60"”]|\b[a-z]\w*[A-Z]\w*\b/.test(task)
    );
    if (previousEdits) {
      const matched = receipts.filter(
        (s) => s.after && snapshot.files.get(s.file)?.hash === s.after.hash,
      );
      found = matched.map((s) => ({
        file: s.file,
        anchor: s.after.first,
        ...(s.after.columns?.length && { column: s.after.columns[0][0] }),
        reason: 'Verified edit from the selected request',
      }));
      if (receipts.length > matched.length)
        notes.push(
          'Some saved edits have no matching source in the working folder. Their former code was withheld.',
        );
    }
    const wholeFiles = new Set(
      (selection?.kind === 'group' ? selection.items.map((i) => i.selection) : [selection])
        .filter((item) => item?.kind === 'file')
        .map((item) => item.file),
    );
    const connected =
      recorded ||
      basis.continuity?.unresolved ||
      trails.narrow ||
      chosen.some((s) => !pins.has(s.choiceId))
        ? []
        : connectedSources(snapshot, basis.seeds, {
            task,
            scope: requestedScope,
            wholeFiles,
            blocked: new Set([...rejected, ...blocked]),
          });
    const narrow =
      scope === 'direct' ||
      interpretation.selectedOnly ||
      recorded ||
      basis.continuity?.unresolved ||
      trails.narrow ||
      chosen.length > 0;
    const named =
      !narrow && !selection && interpretation.readOnly && !search.wordingChoice && !previousEdits
        ? symbolEvidence(search, factQuery, new Set([...blocked, ...rejected]))
        : [];
    if (!narrow && search.documents.length >= 48 && !previousEdits && !search.wordingChoice) {
      const skip = new Set([...blocked, ...rejected, ...connected.map((s) => s.file)]);
      const hint = (h) => ({
        ...h,
        moduleHint: true,
        first: Math.max(1, h.anchor - 1),
        last: h.anchor + 2,
        follow: false,
        depth: 2,
      });
      const existing = new Set([...skip, ...anchorFiles, ...found.map((h) => h.file)]);
      const hasSeparateConcerns = /\s(?:and|while|as well as)\s/i.test(activeQuery);
      if (
        !found.some((h) => h.reason === 'Named in request') &&
        (!selection || wholeFiles.size) &&
        (wholeFiles.size ||
          !found.length ||
          found.some((h) => !firstPartySource(h.file)) ||
          hasSeparateConcerns)
      ) {
        const supplied = search.implementationHints(activeQuery, kind, existing, anchorFiles);
        let added = 0;
        for (const h of supplied)
          if (!existing.has(h.file) && added < 3) {
            connected.push(hint(h));
            existing.add(h.file);
            added++;
          }
      }
      const related = atlas.expand(
        found,
        basis.seeds,
        activeQuery,
        new Set([...skip, ...connected.map((h) => h.file)]),
      );
      connected.push(...related.map(hint));
      if (!found.some((h) => h.reason === 'Named in request')) {
        const seen = new Set([
          ...skip,
          ...anchorFiles,
          ...found.map((h) => h.file),
          ...connected.map((h) => h.file),
        ]);
        connected.push(...atlas.concepts(activeQuery, seen).slice(0, 2).map(hint));
      }
      if (wholeFiles.size && !found.length && search.documents.length >= 48) {
        const relatedFiles = new Set([...skip, ...related.map((x) => x.file)]);
        const candidates = search.find(
          activeQuery,
          kind,
          relatedFiles,
          anchorFiles,
          false,
          relatedFiles,
        );
        connected.push(...candidates.slice(0, 2).map(hint));
      }
    }
    const connectedFiles = new Set(connected.map((s) => s.file));
    if (named.length) connected.unshift(...symbolSeeds(named));
    const suggested = found.filter(
      (s) =>
        !connectedFiles.has(s.file) &&
        (!localVisual ||
          !/^(?:api|server|db|migrations?)\/|\.(?:sql|prisma)$/i.test(s.file) ||
          s.reason === 'Named in request'),
    );
    notes.push(...search.notes);
    const candidates = [...styles, ...connected, ...suggested].map(
      ({ file, anchor, column, reason }) => ({
        file,
        line: anchor,
        ...(column && { column }),
        reason,
      }),
    );
    const extra = [
      ...styles,
      ...connected,
      ...suggested.map((s, i) => ({
        ...s,
        depth:
          s.reason === 'Verified edit from the selected request' ||
          s.reason === 'Named in request' ||
          (!selection && i === 0)
            ? 0
            : 2,
        follow: !selection && i === 0 && kind !== 'visual',
      })),
    ].filter((s) => !blocked.has(s.file));
    if (localHits && !found.some((h) => h.reason === 'Named in request') && !search.wordingChoice) {
      const owner = guideOwner(local, activeQuery, new Set([...blocked, ...rejected]));
      if (owner) extra.unshift(owner);
    }
    const reportEvidence =
      !selection &&
      !narrow &&
      !previousEdits &&
      !search.wordingChoice &&
      kind !== 'visual' &&
      !interpretation.readOnly
        ? reportValueEvidence(search, atlas, task, new Set([...blocked, ...rejected]))
        : null;
    const facets =
      !selection &&
      !narrow &&
      interpretation.readOnly &&
      !named.length &&
      !previousEdits &&
      !search.wordingChoice &&
      !found.some((h) => h.reason === 'Named in request')
        ? factualPassages(search, atlas, factQuery, new Set([...blocked, ...rejected]))
        : [];
    const sites =
      !selection &&
      !narrow &&
      !previousEdits &&
      !interpretation.readOnly &&
      !search.wordingChoice &&
      kind !== 'visual' &&
      !found.some((h) => h.reason === 'Named in request')
        ? crossFileChanges(search, atlas, activeQuery, found, new Set([...blocked, ...rejected]))
        : [];
    const packet = assembleSelection(
      project,
      selection ?? { kind: 'project' },
      budget,
      {
        ...basis,
        taskText: task,
        readOnly: interpretation.readOnly,
        namedOwners: named,
        changeSites: sites,
        purpose: kind,
        seeds: [
          ...basis.seeds,
          ...extra,
          ...facets,
          ...(reportEvidence?.seeds ?? []),
          ...changeSeeds(sites),
        ],
      },
      notes,
      scope,
      blocked,
    );
    if (
      reportEvidence?.pair &&
      reportEvidence.pair.every((a) =>
        packet.inlineRanges.some((r) => r.file === a.file && a.line >= r.first && a.line <= r.last),
      )
    )
      packet.notes.push(reportEvidence.guidance);
    if (visual?.limited)
      packet.notes.push(
        'The preview reached its stylesheet inspection limit. Computed values are measured at selection.',
      );
    const actualFiles = new Set(packet.ledger.map((r) => r.file));
    if (args.performance)
      for (const f of args.performance.findings) {
        if (
          f.source &&
          !packet.ledger.some(
            (r) =>
              r.file === f.source.file &&
              r.hash === capture.files.get(r.file)?.hash &&
              r.first <= f.source.line &&
              r.last >= f.source.line,
          )
        )
          delete f.source;
      }
    // A verified recording can explain an older revision even after its file
    // changes. Only positions checked against the current bytes are labeled current.
    if (recorded && selection && !args.drafting) {
      const anchors = new Map();
      for (const seed of basis.capturedSeeds ?? []) {
        if (!seed.trace || !seed.spanId || blocked.has(seed.file)) continue;
        const hash = capture.files.get(seed.file)?.hash;
        if (!hash) continue;
        const current = snapshot.files.get(seed.file)?.hash === hash && actualFiles.has(seed.file);
        const key = JSON.stringify([seed.file, seed.anchor, seed.column]);
        if (!anchors.has(key))
          anchors.set(key, {
            file: seed.file,
            line: seed.anchor,
            column: seed.column,
            hash,
            side: current ? 'current' : 'before',
          });
      }
      if (anchors.size)
        packet.recordedAnchors = {
          points: [...anchors.values()].slice(0, 12),
          omitted: Math.max(0, anchors.size - 12),
        };
    }
    packet.brief = {
      ...(args.performance && { performance: args.performance }),
      ...interpretation,
      ...(members && { members }),
      previousRequest,
      ...(previousEdits && { previousEdits: true }),
      ...(!selection &&
        !excluded.length &&
        search.wordingChoice && { wordingChoice: search.wordingChoice }),
      title: approaches[kind].title,
      check:
        interpretation.readOnly && kind !== 'explain'
          ? 'Use the available evidence to answer the question. Explain what is known and what remains uncertain. Leave project files unchanged.'
          : approaches[kind].check,
      outcome,
      appearance: visual,
      reference,
      candidates: candidates.map((c) => ({
        ...c,
        included: actualFiles.has(c.file),
        excluded: blocked.has(c.file),
        required: originalFiles.has(c.file),
      })),
      coverage:
        !selection || (!constrained && !recorded)
          ? localHits
            ? {
                ...search.coverage(),
                paths: globalSearch.documents.length,
                searchedPaths: search.documents.length,
                scope: 'documented-application',
              }
            : search.coverage()
          : null,
      recording: basis.recording ?? null,
    };
    if (!packet.ledger.length && !packet.fileAssets?.length)
      packet.notes.push(
        'No verified source ranges were found for this request. Identify the relevant implementation before editing.',
      );
    if (packet.brief.wordingChoice)
      for (const option of packet.brief.wordingChoice.options) {
        if (option.captureHash !== capture.files.get(option.file)?.hash) {
          option.workingHash = option.captureHash;
          delete option.captureHash;
        }
      }
    const policy = {
      largeProject: !snapshot.partial && globalSearch.documents.length >= 48,
      ...(localHits && {
        application: true,
        applicationFiles: local.paths
          .filter((f) => (!narrow || actualFiles.has(f)) && !blocked.has(f) && !rejected.has(f))
          .slice(0, 18),
      }),
      privacyRevision: snapshot.privacyRevision,
      blocked: new Set([...blocked, ...rejected]),
      only: narrow ? actualFiles : null,
      query: activeQuery,
      kind,
    };
    trails.stage(packet, { foreground: !args.drafting });
    last = { generation: snapshot.generation, trailVersion: trails.version, packet, policy };
    parentPort.postMessage({
      id,
      packet,
      policy,
      ...(workerData.measureIndex &&
        search && {
          indexMetrics: { ...search.io, files: search.documents.length, symbols: search.symbolCount },
        }),
    });
  } catch (e) {
    parentPort.postMessage({ id, error: e.message });
  }
});
