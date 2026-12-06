import { copyWording, maskWording, requestAccess } from './request-language.js';
export const approaches = {
  general: {
    title: 'Project change',
    evidence: 'Start with the code named in your request.',
    question: 'What should be different when this works?',
    check:
      'Check the requested behavior against the original, and report the files and checks that matter.',
  },
  visual: {
    title: 'Look and layout',
    evidence: 'Connect the visible element to its markup and styling.',
    question: 'What should this look like, and at which window size?',
    check:
      'Compare the same element and viewport before and after. Check the requested appearance and keyboard focus at the relevant window size.',
  },
  backend: {
    title: 'Logic and data',
    evidence: 'Follow the handler, data operations and their callers.',
    question: 'What input should produce which result?',
    check:
      'Exercise the relevant input and output, including an applicable error or boundary case. Check affected callers and stored data when relevant.',
  },
  diagnose: {
    title: 'Investigate a problem',
    evidence: 'Trace a reproduction to the first relevant failure or delay.',
    question: 'What did you expect, and what happened instead?',
    check:
      'Establish a reproduction or baseline first. Check the same operation after the change and identify any remaining uncertainty.',
  },
  explain: {
    title: 'Explain the code',
    evidence: 'Follow the selected code and explain its role in plain language.',
    question: 'Which part would you like explained?',
    check:
      'Answer with a short plain-language walkthrough and exact source references. Keep an explanation-only request read-only.',
  },
};
const patterns = {
  visual: [
    [
      /\b(layout|appearance|typography|font|colou?r|contrast|spacing|padding|margin|responsive|alignment|visual|styling|css|redesign|readability|legib\w*)\b/gi,
      3,
    ],
    [/\b(narrow|mobile|desktop|screen|looks?|button|text|icon|design|sizing|align|readable)\b/gi, 1],
    [
      /hard to read|easier to read|can(?:not|.t) read|too (?:small|big|tight|wide)|\b(?:bigger|smaller|darker|lighter|brighter|bolder|wider|taller|rounder|darken|lighten)\b|cuts? off|overlap|look and feel|more space|wrap(?:s|ping)? onto|jumps? around|off.cent(?:er|re)|clipp(?:ed|ing)/gi,
      4,
    ],
  ],
  backend: [
    [
      /\b(backend|back.end|endpoint|api|sql|database|transaction|middleware|schema|storage|cache|concurren\w*|server|persist\w*|query|queries|validation)\b/gi,
      3,
    ],
    [/\b(save|saving|stored|orders?|logic|response|request|retry|insert|handler|return)\b/gi, 1],
    [
      /\b(charged twice|duplicate(?:d)?|duplicates|two (?:rows|orders|charges|entries)|lost (?:my |the )?(?:changes|order)|after (?:a )?(?:reload|refresh)|stock levels?|inventory|foreign keys?)\b/gi,
      4,
    ],
  ],
  diagnose: [
    [
      /\b(slow\w*|faster|performance|bottleneck|broken|fail(?:s|ed|ing|ures?)?|timeout|latency|crash\w*|bug|wrong|error|debug|diagnos\w*|regression|freeze\w*|hangs?|intermittent)\b/gi,
      3,
    ],
    [
      /doesn.t work|does not work|nothing happens|takes too long|stops responding|gets stuck|spins? forever|timed? out|times out|doesn.t (?:save|open|load)|never (?:finishes|loads|arrives)|charged twice|sometimes .{0,24}(?:disappear|missing)/gi,
      5,
    ],
  ],
  explain: [
    [/\b(explain|understand|walkthrough)\b/gi, 4],
    [/how does|how do|what does|walk me through|what happens when/gi, 5],
  ],
};

// A negative constraint ("leave the API alone") is different from a symptom ("the API fails").
function excludedMention(text, index, word) {
  const clause = text
    .slice(Math.max(0, index - 110), index)
    .split(/[,.;!?\n]|\b(?:but|instead|then)\b/i)
    .at(-1);
  const tail = text.slice(index + word.length, index + word.length + 26);
  return (
    (/\b(?:(?:do not|don['’]t|never|without|avoid)\s+(?:chang(?:e|ing)|touch(?:ing)?|edit(?:ing)?|modif(?:y|ying)|includ(?:e|ing))|no changes to|ignore|skip|excluding|leave|keep)\b[^,.;!?]{0,55}$/i.test(
      clause,
    ) &&
      (!/\b(?:leave|keep)\b/i.test(clause) || /^\s+(?:alone|unchanged|as is|intact)\b/i.test(tail))) ||
    /\b(?:without|not (?:the|a|an))\s*$/i.test(clause)
  );
}

// Keep constraints in the original prompt. Negative implementation instructions are not search terms.
export function evidenceQuery(task) {
  const masked = maskWording(task);
  const constraints =
    /\b(?:(?:do not|don['’]t|without|avoid)\s+(?:chang(?:e|ing)|touch(?:ing)?|edit(?:ing)?|modif(?:y|ying)|includ(?:e|ing))|no changes to|ignore|skip|excluding)\s+[^,;!?\n]*?(?=\s+\b(?:but|instead|then)\b|[,;!?\n]|\.(?:\s|$)|$)|\b(?:leave|keep)\s+[^,;!?\n]{1,220}?\s+(?:alone|unchanged|intact|as is)\b/gi;
  let at = 0,
    result = '';
  for (const match of masked.matchAll(constraints)) {
    result += task.slice(at, match.index) + ' ';
    at = match.index + match[0].length;
  }
  return result + task.slice(at);
}
export function readOnlyRequest(task, previousReadOnly) {
  return requestAccess(task, previousReadOnly).readOnly;
}

export function interpretTask(task, choice = 'auto', context = {}) {
  if (choice !== 'auto' && !Object.hasOwn(approaches, choice))
    throw Error('Unsupported request focus.');
  const scores = {},
    words = {},
    suppressed = new Set();
  // Quoted replacement copy belongs in the request, but its words do not
  // describe the task. Preserve offsets used to interpret negative constraints.
  const scoringText = copyWording(task).searchText;
  const access = requestAccess(context.request ?? task, context.previousReadOnly);
  for (const [kind, rules] of Object.entries(patterns)) {
    const matched = new Set();
    let score = 0;
    for (const [pattern, weight] of rules)
      for (const hit of scoringText.matchAll(pattern)) {
        const word = hit[0].toLowerCase();
        if (excludedMention(scoringText, hit.index, word)) {
          suppressed.add(kind);
          continue;
        }
        if (!matched.has(word)) {
          matched.add(word);
          score += weight;
        }
      }
    scores[kind] = score;
    words[kind] = [...matched].slice(0, 3);
  }
  const { selection, recording, appearance, reference } = context;
  const leaves = selection?.kind === 'group' ? selection.items.map((i) => i.selection) : [selection];
  const data = leaves.some(
    (s) =>
      s?.kind === 'relation' ||
      /\.(?:sql|prisma)$/i.test(s?.file ?? '') ||
      /(?:^|\/)(?:api|services?|db|server|migrations?)\//i.test(s?.file ?? ''),
  );
  const stylesheet = leaves.some((s) => /\.(?:css|scss|sass|less)$/i.test(s?.file ?? ''));
  const textScores = { ...scores };
  function support(kind, weight) {
    if (!suppressed.has(kind)) scores[kind] += weight;
  }
  if (data) support('backend', 3);
  if (stylesheet) support('visual', 3);
  if (reference) support('visual', 2);
  if (appearance && (reference || textScores.visual || stylesheet)) support('visual', 1);
  if ((recording?.errors || context.workerErrors) && !textScores.visual) support('diagnose', 3);
  if (
    recording?.layers?.some((l) => /^(backend|server|db|database)$/.test(l)) &&
    (!textScores.visual || textScores.backend || textScores.diagnose)
  )
    support('backend', 2);
  const ranked = Object.keys(patterns)
    .filter((k) => k !== 'explain' || !access.requestedEdit)
    .sort((a, b) => scores[b] - scores[a] || textScores[b] - textScores[a]);
  // A requested action and its subject serve different roles. Domain nouns
  // still select evidence, even when an explicit verb determines the task.
  const lead = task
    .trimStart()
    .replace(
      /^(?:(?:please|(?:can|could|would) you|i (?:need|want) you to|i['’]d like you to)\s+)+/i,
      '',
    );
  let directive;
  if (/^(?:diagnose|debug|troubleshoot|investigate why|find (?:out )?why|figure out why)\b/i.test(lead))
    directive = 'diagnose';
  else if (!access.requestedEdit && /^(?:explain|walk me through|help me understand)\b/i.test(lead))
    directive = 'explain';
  const inferred =
    directive ?? (scores[ranked[0]] >= 3 ? ranked[0] : access.readOnly ? 'explain' : 'general');
  const intent = choice === 'auto' ? inferred : choice;
  const secondary =
    choice === 'auto'
      ? ranked.find(
          (k) =>
            k !== intent && scores[k] >= 3 && (textScores[k] >= 3 || scores[k] >= scores[intent] * 0.5),
        )
      : undefined;
  const wants = (k) => (choice === 'auto' ? scores[k] >= 3 || intent === k : choice === k);
  const visual = wants('visual');
  const runtime = wants('backend') || wants('diagnose') || (intent === 'explain' && !visual);
  const selectedOnly =
    !!selection &&
    /\b(?:only|just)\s+(?:(?:change|edit|explain|use|show|rename|update|in)\s+)?(?:this|the selected|that)\s+(?:line|file|label|word|text|literal|copy)\b|\b(?:in|within)\s+this\s+file\s+only\b/i.test(
      task,
    );
  return {
    intent,
    secondary,
    choice,
    readOnly: access.readOnly,
    clues: words[intent] ?? [],
    visual,
    runtime,
    selectedOnly,
  };
}
