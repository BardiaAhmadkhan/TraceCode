// Preserve UTF-16 offsets so quoted UI copy can be removed from one interpretation
// without modifying the person's message or treating contractions as quotations.
const closing = new Map([
  ['"', '"'],
  ['“', '”'],
  ["'", "'"],
  ['‘', '’'],
  ['\x60', '\x60'],
]);
const word = /[\p{L}\p{N}_]/u;
export function quotations(text) {
  const spans = [];
  let start = -1,
    endQuote;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n' || c === '\r') {
      start = -1;
      continue;
    }
    if (c === '\\' && start >= 0) {
      i++;
      continue;
    }
    if (start >= 0) {
      if (c !== endQuote || ((c === "'" || c === '’') && word.test(text[i + 1] ?? ''))) continue;
      if (i > start + 1) spans.push({ start, end: i + 1, value: text.slice(start + 1, i) });
      start = -1;
    } else if (closing.has(c) && !(c === "'" && word.test(text[i - 1] ?? ''))) {
      start = i;
      endQuote = closing.get(c);
    }
  }
  return spans;
}
export function maskWording(text, spans = quotations(text)) {
  let at = 0,
    result = '';
  for (const { start, end } of spans) {
    result += text.slice(at, start) + '\uFFFC' + ' '.repeat(end - start - 1);
    at = end;
  }
  return result + text.slice(at);
}

const copyName =
  '(?:button|label|heading|title|link|tooltip|placeholder|caption|message|wording|text|menu item|tab|option)';
const followsName = new RegExp(
  '\\b' + copyName + '(?:\\s+(?:says?|reads?|called|labelled|labeled|named|marked))?\\s*$',
  'i',
);
const precedesName = new RegExp('^\\s*' + copyName + '\\b', 'i');
const introducesNew = new RegExp(
  '\\b' +
    copyName +
    '(?:\\s+[\\w-]+){0,3}?\\s+(?:to(?:\\s+(?:say|read|show|display))?|say|read|display|show)\\s*$',
  'i',
);
const changeCopy = /\b(?:rename|replace|relabel|reword|rewrite|change|update|switch|set|make|edit)\b/i;
const forward = new RegExp(
  '^\\s*(?:' + copyName + '\\s+)?(?:to(?:\\s+(?:say|read|show))?|with|as|into)\\s*$',
  'i',
);
const clauseStart = (text, end) =>
  text
    .slice(Math.max(0, end - 180), end)
    .split(/[;.!?\n]/)
    .at(-1);
const technical =
  /\b(?:function|method|class|variable|identifier|symbol|module|import|routine|directory|filename|file|type|table|column|schema)\b/i;
const unquotedCopy =
  /\b(?:(?:rename|relabel|reword|change)\s+(?:the\s+)?(?<named>[^,.;!?\n\uFFFC]{1,96}?)\s+(?:button|heading|label|caption|tab|link|option)\s+to|(?:change|update|set)\s+(?:the\s+)?(?:button|heading|label|caption|tab|link|option|text)(?:\s+(?:text|wording|label))?\s+from\s+(?<from>[^,.;!?\n\uFFFC]{1,96}?)\s+to)\s+(?:say\s+|read\s+)?(?<to>[^,.;!?\n]{1,160}?)(?=\s+(?:(?:and|then|also)\s+(?:(?:also|then|please)\s+)*(?:update|make|fix|change|replace|add|edit|move|explain)\b|(?:on|in|under)\s+(?:the\s+)?[^,.;!?\n]{1,48}\s+(?:screen|page|tab)\b)|[.,;!?\n]|$)/dgi;
export function copyWording(text) {
  const spans = quotations(text);
  const speech = maskWording(text, spans);
  const proposed = new Set(),
    current = new Set();
  const added = [],
    plain = [];
  for (const [i, span] of spans.entries()) {
    const before = clauseStart(speech, span.start);
    if (introducesNew.test(before) && changeCopy.test(before)) proposed.add(span);
    if (followsName.test(before) || precedesName.test(speech.slice(span.end))) current.add(span);
    if (!i) continue;
    const previous = spans[i - 1],
      between = speech.slice(previous.end, span.start);
    const lead = clauseStart(speech, previous.start);
    const namedControl = followsName.test(lead) || precedesName.test(between);
    if (!namedControl && (technical.test(lead) || text[previous.start] === '\x60')) continue;
    if (forward.test(between) && changeCopy.test(lead)) {
      current.add(previous);
      proposed.add(span);
    } else if (
      /^\s*(?:instead of|in place of|rather than)\s*$/i.test(between) &&
      /\b(?:use|write|display|show|say|read|put|prefer|want|change|replace|make)\b/i.test(lead)
    ) {
      proposed.add(previous);
      current.add(span);
    }
  }
  for (const hit of speech.matchAll(unquotedCopy)) {
    const old = (hit.groups.named ?? hit.groups.from).trim();
    if (
      !old ||
      /\b(?:from|button|label|heading|colou?r|background|width|size|style|font|padding|position|height|of the)\b/i.test(
        old,
      )
    )
      continue;
    if (hit.groups.named && /^change\b/i.test(hit[0]) && !/\bto (?:say|read)\s/i.test(hit[0])) continue;
    if (
      !/\b(?:text|wording|caption|label)\b/i.test(hit[0]) &&
      /^(?:blue|red|green|black|white|yellow|grey|gray|enabled|disabled|checked|unchecked|visible|hidden)$/i.test(
        old,
      )
    )
      continue;
    const [start, end] = hit.indices.groups.to;
    if (!hit.groups.to.trim()) continue;
    plain.push(old);
    added.push({ start, end });
  }
  const targets = [
    ...new Set([
      ...plain,
      ...[...current]
        .filter((q) => !proposed.has(q))
        .map((q) => q.value.trim())
        .filter(Boolean),
    ]),
  ];
  const hidden = [...spans.filter((s) => proposed.has(s)), ...added]
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((s, i, all) => !i || s.start >= all[i - 1].end);
  return {
    searchText: maskWording(text, hidden),
    focused:
      hidden.length > 0 &&
      !/\b(?:and|then|also)\s+(?:(?:also|please)\s+)*(?:fix|add|change|update|rename|replace|explain|check|modify|remove|create|rewrite|make|move)\b/i.test(
        speech,
      ),
    everywhere:
      /\b(?:everywhere|wherever it appears|(?:both|every|each|all)\s+(?:(?:of )?the\s+)?(?:\uFFFC\s*)?(?:buttons?|labels?|links?|tabs?|headings?|occurrences?|instances?|screens?|pages?))\b/i.test(
        speech,
      ),
    current: targets.length === 1 && targets[0].length <= 160 ? targets[0] : null,
  };
}

// A request for advice can discuss an action without asking TraceCode to take it.
// Coordinate clauses by speaker and grammatical scope before granting edit access.
const leadIn =
  /^(?:(?:hi|hey|hello|okay|ok)[,!]\s*|(?:just|first|quick question[:,]?)\s+|(?:please[,\s]+|(?:can|could|would|will) you\s+(?:please\s+)?|i (?:need|want) you to\s+|i(?:'d| would) like you to\s+))+/i;
const adviceLeads = [
  /^(?:explain|describe|summari[sz]e|walk me through|help me (?:understand|decide|choose|pick|figure out|learn))\b/,
  /^(?:tell|show|teach) me (?:about|whether|if|how|where|why|what|which|when|the steps|the options)\b/,
  /^(?:mind|help with) (?:explaining|describing|suggesting)\b/,
  /^(?:i(?:'d| would) like to know|i (?:want|need) to (?:know|understand)|i(?:'m| am) (?:wondering|curious)|do you (?:know|think))\b/,
  /^(?:how|why|where|what|when|who|which|whose)\b/,
  /^(?:am|is|are|was|were|did|does|do|has|have|had|should|will|would|can|could) (?:i|we|it|this|that|they|there|anyone|the|my|our|you)\b/,
  /^(?:recommend|suggest|investigate|diagnose|troubleshoot)\b/,
  /^(?:see|check|find out|look into|figure out) (?:if|whether|why|how|what)\b/,
  /^(?:give me|outline|draft|write|make|put together) (?:some |a few |a |an |the )?(?:options|suggestions|recommendations|plan|explanation)\b/,
];
const edit =
  /^(?:implement|fix|update|add|change|remove|rename|build|patch|edit|replace|make|move|delete|correct|create|apply|revert|restore|adjust|increase|decrease|switch|hide|reorder|redesign|turn|swap|enable|disable|resize|shorten|lengthen|rewrite|tidy|bring|set|put|write|style|highlight|relabel|reword|align|widen|narrow|give(?=\s+(?:(?:this|that|the|each|every|both|all|my|our)\b|it\b|them\b)))\b/i;
const holds = [
  /(?:^|[;.!?\n]\s*)(?:(?:work|stay|operate|remain)\s+(?:strictly\s+)?(?:in\s+)?read[ -]only(?:\s+mode)?|(?:keep|treat)\s+(?:this session|your access|the working folder|the codebase|the repository|the project(?: files)?)\s+(?:as\s+)?(?:strictly\s+)?read[ -]only)\b/i,
  /\b(?:leave|keep)\s+(?:everything|the (?:entire|whole) (?:project|codebase)|all (?:project )?files)\s+(?:alone|unchanged|as[ -]is|as (?:it is|they are))\b/,
  /(?:^|[,;.!?\n]\s*|\b(?:give me|prepare|provide|want)\s+(?:an? )?)(?:plan|analysis|explanation|diagnosis) only(?=\s*(?:[,.;!?\n]|$))/,
  /(?:^|[,;.!?\n]\s*|\b(?:with|and|but)\s+)no (?:(?:code|file|project) )?(?:edits|changes)(?: (?:yet|for now|please))?(?=\s*(?:[,.;!?\n]|$))/,
  /\b(?:do not|don't|without|hold off on|wait before)\s+(?:(?:mak(?:e|ing)\s+)?(?:any |the )?(?:changes|edits)|(?:edit(?:ing)?|chang(?:e|ing)|modif(?:y|ying)|touch(?:ing)?)\s+(?:anything|any(?: files?| code)?|the files|files|the code|code))(?:\s+(?:yet|please|for now))*(?=\s*(?:[,.;!?\n]|$|(?:until|before) (?:i|we)\b))/,
];
const deferred = /^before (?:we|you|i) (?:change|edit|touch|do) (?:anything|the code),?\s+/i;
const coordinated = /\b(?:and(?:\s+then)?|then|but|also)\s*,?\s*/gi;
const hypothetical =
  /\b(?:if|whether|how to|how (?:can|could|do|would|should) (?:i|we)|how (?:i|we) (?:can|could|should)|what (?:would|might|could) happen|when (?:i|we|someone|a user)|(?:steps?|ways?|plan|options?|where|when|whether|possible) to|(?:i|we) (?:can|could|should|would))\b/i;
// Location phrases and conditionals can introduce an instruction. Drop them only
// when a subsequent clause actually addresses the assistant. Advice and quoted
// UI wording never become independent commands through a comma split.
function instructionHead(sentence) {
  const head = (s) => s.trim().replace(leadIn, '').trim();
  const rest = sentence;
  const fileLead =
    /^(?:in|on|inside|within)\s+(?:the\s+)?(?:[\w./@-]+\.[\w-]+|[^,:;.!?]{1,80}\s+(?:screen|page|panel|dialog|form|file))\s+(.+)$/i.exec(
      rest,
    );
  if (fileLead && edit.test(head(fileLead[1]))) return head(fileLead[1]);
  if (
    /^(?:in|on|within|under|inside|at|for|from|with|without|when|while|after|before|if|using|given|assuming|according to|based on)\b/i.test(
      rest,
    )
  ) {
    // Context can contain a clock time, scheme, qualified symbol or drive path.
    // Consider the next grammatical lead without cutting at an internal colon.
    for (const separator of rest.slice(0, 360).matchAll(/,|(?<!:):(?![\d:\\/])|\s[–—]\s/g)) {
      const candidate = head(rest.slice(separator.index + separator[0].length));
      if (
        edit.test(candidate) ||
        adviceLeads.some((rule) => rule.test(candidate)) ||
        answerDirective(candidate) ||
        stateChange(candidate)
      )
        return candidate;
    }
  }
  return head(sentence);
}
// Only an instruction to repeat an operation inherits its kind. "Do the same
// buttons work here?" has a subject and remains an ordinary question.
const repeatHead =
  /^(?:do (?:the same(?: thing)?|what you (?:just )?did(?: before)?|(?:it|that|this)(?= (?:again|here|there|too|as well|(?:for|on|with|in|to) (?!me\b))))|repeat (?:that|it|this)|(?:the )?same(?: thing)?)(?=$|[\s,])/;
const repeatTarget =
  /^(?:[\s,]*(?:here|there|again|too|as well|please|as before|this time)\b)*(?:\s+(?:for|on|with|in|to)\s+(?!.*\b(?:if|unless|without|instead|until|but|only|then|don't)\b)[^,;!?\n]{1,100})?[\s,]*$/;
function repeatsOperation(lead) {
  const match = repeatHead.exec(lead);
  return (
    (match && repeatTarget.test(lead.slice(match[0].length))) ||
    /^(?:this|that|these|those)(?: ones?)? (?:too|as well)(?:,? please)?$/.test(lead)
  );
}

const activation =
  /\b(?:activat\w*|choos\w*|select\w*|trigger\w*|click\w*|press\w*|operat\w*|open\w*|work)\b/i;
export function keyboardTask(task) {
  return (
    typeof task === 'string' &&
    /\b(?:keyboard|enter key|space ?bar|press(?:ing)? (?:enter|space))\b/i.test(task) &&
    activation.test(task) &&
    !(
      /\b(?:focus (?:outline|ring)|outline (?:color|width))\b/i.test(task) &&
      !/\b(?:activat\w*|select\w*|trigger\w*|press(?:ing)? (?:enter|space))\b/i.test(task)
    )
  );
}

// A clock example carries a display resolution. Use it only as a default for
// human-facing output when neither a named layout nor an explicit unit wins.
export function clockDisplayPrecision(task) {
  const q = factualSearchText(task);
  if (
    !/\b(?:format(?:ted|ter|ting)?|display(?:ed)?|render(?:ed)?|show(?:n)?|present(?:ed)?|print(?:ed)?|convert)\b/i.test(
      q,
    ) ||
    !/\b(?:clock|time|(?:twelve|twenty[- ]four|12|24)[ -]hour|am\s*\/\s*pm)\b/i.test(q)
  )
    return null;
  if (
    /%[A-Za-z%]|\b(?:rfc\s*\d+|iso[- ]?8601|strftime|strptime|isoformat|toISOString|toLocaleTimeString|DateTimeFormatter|timeStyle|time_format|shortTime|longTime)\b|\b(?:hh?|HH?):mm\b|\b(?:seconds?|milliseconds?|microseconds?|nanoseconds?|minutes?)[ -](?:precision|resolution)\b|\b(?:seconds?|milliseconds?|microseconds?|nanoseconds?|fractional|subseconds?)\b|\b(?:locale(?:'s)?|default|standard|short|long)\s+(?:(?:12[ -]hour|time|clock)\s+)*(?:layout|format|representation)\b/i.test(
      q,
    )
  )
    return null;
  if (
    /\b(?:duration|elapsed|stopwatch|lap time|track length|hours?\s+and\s+minutes?|(?:only|just|nearest|whole)\s+(?:the\s+)?(?:hours?|minutes?)|(?:hours?|minutes?)\s+only)\b/i.test(
      q,
    )
  )
    return null;
  if (
    !/\b(?:clock|(?:twelve|twenty[- ]four|12|24)[ -]hour|am\s*\/\s*pm|morning|evening|noon|midnight|time of day|at\s+\d{1,2}:\d{2})\b/i.test(
      q,
    )
  )
    return null;
  const values = [
    ...q.matchAll(/(?<![\w:./])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?![\d:])/g),
  ];
  if (!values.length) return null;
  const levels = new Set(
    values.map((v) =>
      v[0].includes('.')
        ? 'fraction:' + v[0].split('.')[1].length
        : v[0].split(':').length === 3
          ? 'second'
          : 'minute',
    ),
  );
  if (levels.size !== 1) return null;
  const level = [...levels][0],
    precision = level.startsWith('fraction:')
      ? level.slice(9) + ' fractional-second digits'
      : level + ' precision';
  return (
    'The supplied clock example uses ' +
    precision +
    '. Preserve that precision when choosing a display layout. Use a different layout if the request or project specifies one.'
  );
}
// Separate the requested answer from changes to the thing being described. A
// field name, output format, hypothetical edit or desired UI state has its own scope.
function artifactDirective(lead) {
  return /^(?:(?:save|write|export|record|report|output|serialize|store)\b[^;!?]{0,160}\b(?:in|to|into|as|at)\s+[\x60"']?(?:[\w.@-]+[\\/])*[\w@-]+\.[a-z0-9]{1,12}\b|(?:save|write|create|update)\s+(?:(?:the|a|new)\s+)*(?:[\w.@-]+[\\/])*[\w@-]+\.[a-z0-9]{1,12}\b)/i.test(
    lead,
  );
}
function answerDirective(lead) {
  if (artifactDirective(lead)) return false;
  if (/^(?:report|calculate|determine|classify|identify|enumerate|summari[sz]e)\b/.test(lead))
    return !/\b(?:to|into|in)\s+(?:the (?:app|ui|dashboard|database|repository)|[\w./-]+\.(?:json|csv|md|txt))\b/.test(
      lead,
    );
  if (/^(?:finish|reply|respond|answer)\s+(?:with|using|in|as)\s+/.test(lead)) return true;
  return (
    /^(?:give|show|list|provide)\s+(?:(?:me|us)\s+)?(?:its|their|the|all|each|a)\s+(?:(?:current|actual|resulting|public|corresponding|final|first|last|numeric|exact|generated|rendered|heading|output|one|two|three|four|five|all|[0-9]+|source|requested|expected)\s+)*(?:urls?|addresses|destinations?|paths?|names?|values?|results?|reasons?|counts?|types?|keys?|labels?|levels?|strings?|status(?:es)?|methods?|differences?|outputs?|answers?)\b/.test(
      lead,
    ) &&
    !/\b(?:on|inside|in|under|beside|above|below|to)\s+(?:the|this|each|every|our|my)\s+(?:page|screen|app|button|card|ui|form|menu|view|dashboard|label)\b/.test(
      lead,
    ) &&
    !/\b(?:a|the|an)\s+(?:new|different|better|lighter|darker|red|blue|larger|smaller)\b/.test(lead) &&
    !/^give\s+(?:the|this|that|each)\s+[\w-]+(?:\s+(?!(?:of|for|in|at|from|on|to|with|by|as)\b)[\w-]+){0,2}\s+(?:a|an|another|its own)\s+/.test(
      lead,
    )
  );
}
function stateChange(lead) {
  return (
    /^(?:keep|show|display|render)\s+(?!me\b|us\b)[^.!?;]{0,95}\b(?:checked|unchecked|read[ -]only|editable|enabled|disabled|expanded|collapsed|selected|visible|hidden)\b/.test(
      lead,
    ) && !/^(?:show|display)\s+(?:which|whether|if|how)\b/.test(lead)
  );
}
export function requestAccess(task, previousReadOnly) {
  const turn = String(task ?? '').split(/\n\nEarlier (?:question|answer)\b/i, 1)[0];
  const text = maskWording(turn).replace(/[’‘]/g, "'").toLowerCase().trim();
  if (holds.some((rule) => rule.test(text))) return { readOnly: true, requestedEdit: false };
  let asks = false,
    repeat = false,
    restrictRepeat = false,
    requestedEdit = false,
    requestsRun = false;
  for (const raw of text.split(/[;!?\n]+|\.(?=\s|$)/)) {
    const sentence = raw
      .trim()
      .replace(deferred, '')
      .replace(/^(?:actually|also|then)[,\s]+/, '');
    if (/^(?:for (?:example|instance)\b|(?:imagine|suppose)\b|(?:as )?an example\b)/i.test(sentence)) {
      asks = true;
      continue;
    }
    const lead = instructionHead(
      sentence.replace(/^(?:what i (?:want|need) (?:you to do )?is (?:for you )?(?:to )?)/i, ''),
    );
    if (!lead) continue;
    if (
      /^(?:run|execute|launch)\s+(?:(?:the|a|our|these|this|all|actual|project|unit|integration|existing|full|test)\s+)*(?:tests?|suite|program|application|app|command|script|benchmark|checks?)\b/.test(
        lead,
      )
    )
      requestsRun = true;
    if (repeatsOperation(lead)) {
      repeat = true;
      continue;
    }
    const adviceOnly =
      /^(?:i (?:just|only) (?:want|need) to (?:know|understand)\b|(?:just )?(?:explain|tell me|give me (?:a plan|some options))\b[^,;.!?]{0,100}\b(?:for now|first)$)/.test(
        lead,
      );
    if (adviceOnly) requestedEdit = false;
    const restriction =
      /^(?:(?:do not|don't|avoid|hold off on)\s|(?:leave|keep)\b.*\b(?:alone|unchanged|as[ -]is|existing|current|as (?:it is|they are))\b)/.test(
        lead,
      );
    restrictRepeat ||=
      restriction ||
      adviceOnly ||
      /^(?:just|only) (?:explain|review|diagnose|describe)\b/.test(sentence);
    const question =
      restriction ||
      adviceOnly ||
      answerDirective(lead) ||
      adviceLeads.some((rule) => rule.test(lead)) ||
      /^if\b.+,\s*(?:what|how|will|can|could|would|is|does|do|should)\b/i.test(lead);
    if (/^(?:do (?:it|that|this)(?: for me)?|go ahead (?:and|with))\b/.test(lead)) requestedEdit = true;
    else if (question) asks = true;
    else if (
      artifactDirective(lead) ||
      stateChange(lead) ||
      edit.test(lead) ||
      /^(?:show|display)\b/.test(lead)
    )
      requestedEdit = true;
    const embedded = hypothetical.exec(lead)?.index ?? Infinity;
    for (const match of lead.matchAll(coordinated)) {
      const rest = lead.slice(match.index + match[0].length);
      const action = rest.replace(leadIn, '');
      const localPreservation =
        /^(?:keep|leave)\s+(?:the rest|everything else|all other files)\s+(?:unchanged|intact|alone)\b/.test(
          lead,
        );
      const newInstruction = action !== rest || localPreservation || /^(?:but|then)\b/.test(match[0]);
      if (answerDirective(action) && (action !== rest || match.index < embedded)) asks = true;
      if (
        (artifactDirective(action) || stateChange(action) || edit.test(action)) &&
        !answerDirective(action) &&
        (!restriction || newInstruction) &&
        (action !== rest || match.index < embedded)
      )
        requestedEdit = true;
    }
  }
  if (repeat && !requestedEdit && !restrictRepeat)
    return {
      repeat: true,
      readOnly: previousReadOnly !== false,
      requestedEdit: previousReadOnly === false,
    };
  return {
    readOnly: asks && !requestedEdit,
    requestedEdit,
    ...(requestsRun && asks && !requestedEdit && { requestsRun: true }),
  };
}
export function factualSearchText(task) {
  const next = [];
  let format = false;
  for (const part of task.split(/(?<=[.!?])\s+|\n+/)) {
    if (/^\s*(?:finish|reply|respond|answer)\s+(?:with|using|in|as)\b/i.test(part)) {
      format = true;
      continue;
    }
    if (
      format &&
      /^\s*(?:use\s+(?:json|markdown|bullets?|arrays?|ordinary json)|omit\s+(?:commentary|explanation)|do not include (?:prose|commentary))\b/i.test(
        part,
      )
    )
      continue;
    format = false;
    next.push(part);
  }
  return next.join(' ').trim() || task;
}

export function referencesEarlierChange(task) {
  if (
    /\b(?:unrelated|new topic|different project|start over|ignore (?:the )?(?:last|previous) (?:request|change))\b/i.test(
      task,
    )
  )
    return false;
  return /\b(?:the same|that same|the other (?:kind|side|variant)|corresponding|as well|you just (?:fixed|changed|made)|keep (?:the |that |this )?(?:\w+ ){0,4}(?:change|fix|correction|working|behavior)|preserv(?:e|ing) (?:the |that )?(?:\w+ ){0,4}(?:change|fix|correction))\b/i.test(
    task,
  );
}

export function resumesInterruptedChange(task) {
  return /^(?:please\s+)?(?:continue|resume|finish|pick up)(?:\s+(?:where (?:you|we) (?:left off|stopped)|(?:the |that |your )?(?:last |previous |interrupted |unfinished )?(?:request|edit|change|task|work)))?[.!\s]*$/i.test(
    task.trim(),
  );
}

// Ambiguous reporting instructions may describe product behavior after an implementation.
// Classification only permits offering a reviewed patch. It never authorizes a write.
export function canOfferFollowupEdit(task) {
  const turn = String(task ?? '').split(/\n\nEarlier (?:question|answer)\b/i, 1)[0];
  const text = maskWording(turn).toLowerCase().replace(/[’‘]/g, "'").trim();
  if (
    !text ||
    text.includes('?') ||
    holds.some((rule) => rule.test(text)) ||
    /\b(?:read[ -]only|no edits?|without edits?|no (?:code |file )?changes?|do not (?:edit|modify|write|change)|don't (?:edit|modify|write|change)|without (?:editing|changing|modifying)|advice only|no implementation|analysis only|for example|hypothetically|suppose|imagine|in (?:your|the) (?:reply|answer)|tell me|tell us|report (?:back|to me|to us)|explain|describe|should (?:i|we)|new topic|start over)\b/.test(
      text,
    )
  )
    return false;
  const clauses = text.split(/[;!\n]+|\.(?=\s|$)/).map((s) => s.trim().replace(leadIn, ''));
  if (
    clauses.some((c) =>
      /^(?:pause|wait|hold off|stop (?:here|for now)|(?:do not|don't) (?:act|do anything|proceed|propose|offer|suggest|continue))\b/.test(
        c,
      ),
    )
  )
    return false;
  if (
    /\b(?:just|only)\s+(?:report|explain|describe|show|tell|list|analy[sz]e|review)\b|\b(?:keep|leave)\s+(?:(?:all|every|the|my|our|these|existing|project)\s+){0,3}(?:source(?:\s+(?:code|files?))?|code(?:base)?|project|repository|working\s+(?:tree|folder)|files?|implementation|everything|[\w./-]+\.[\w-]+)\s+(?:as[ -]is|unmodified|alone|untouched|unchanged|intact)\b|\b(?:don't|do not|never|without)\s+(?:writing|write|editing|edit|modify|modifying|touch|touching|chang(?:e|ing)|saving)\b/.test(
      text,
    )
  )
    return false;
  if (clauses.some((c) => adviceLeads.some((rule) => rule.test(c)) && !/^when(?:ever)?\b/.test(c)))
    return false;
  const output = clauses.some((c) =>
    /^(?:report|return|export|emit|output|render|display|serialize|publish|list|record)\b/.test(c),
  );
  const persistent =
    /\b(?:keep|preserve|retain|maintain)\b/.test(text) &&
    /\b(?:manifest|feed|export|dashboard|database|interface|response|records?|file|screen|view|window|table|renderer|index)\b/.test(
      text,
    );
  const event = clauses.some((c) =>
    /^(?:when(?:ever)?|after|once)\s+(?:a|an|the|each|any)\s+[^,;.!?]{1,150}\b(?:chooses?|selects?|opens?|clicks?|submits?|saves?|moves?|changes?|publishes?|requests?)\b[^,;.!?]{0,90},\s*(?:export|emit|render|display|serialize|return|update|publish|store)\b/.test(
      c,
    ),
  );
  if (persistent && (output || event)) return true;
  // A stated change in the required behavior and a separate preservation instruction
  // often express a cumulative feature request without an imperative edit verb.
  // This can offer a confirmed proposal. It never grants permission to save.
  const preserve = /^(?:keep|preserve|retain|maintain)\s+\S/;
  return (
    clauses.some((clause) => preserve.test(clause)) &&
    clauses.some(
      (clause) =>
        !preserve.test(clause) &&
        !/^(?:i|we|you|they|he|she|as|for example|if|suppose|maybe|perhaps)\b/.test(clause) &&
        /^[\p{L}\p{N}_][^,?!.]{0,120}\s(?:now|must|shall|needs? to|is required to|are required to)\s+(?!not\b)[\p{L}_]/u.test(
          clause,
        ),
    )
  );
}
