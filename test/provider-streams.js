import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { zstdDecompressSync, gunzipSync } from 'node:zlib';
export function emitClaude(res, tool, params, calls, text = 'TraceCode local fixture complete.') {
  const block = tool
    ? { type: 'tool_use', id: 'toolu_' + calls, name: tool, input: {} }
    : { type: 'text', text: '' };
  const events = [
    [
      'message_start',
      {
        message: {
          id: 'msg_fixture_' + calls,
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'claude-sonnet-4-5',
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
    ],
    ['content_block_start', { index: 0, content_block: block }],
    [
      'content_block_delta',
      {
        index: 0,
        delta: tool
          ? { type: 'input_json_delta', partial_json: JSON.stringify(params) }
          : { type: 'text_delta', text },
      },
    ],
    ['content_block_stop', { index: 0 }],
    [
      'message_delta',
      {
        delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 8 },
      },
    ],
    ['message_stop', {}],
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [type, data] of events)
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  res.end();
}
export function emitCodex(res, descriptor, revision, text = 'TraceCode local fixture complete.') {
  const rid = 'resp_' + randomBytes(6).toString('hex'),
    base = {
      id: rid,
      object: 'response',
      model: 'gpt-5.5',
      created_at: 1,
      status: 'in_progress',
      output: [],
    };
  const item = descriptor
    ? {
        id: 'fc_fixture',
        type: 'function_call',
        name: descriptor.name,
        ...(descriptor.namespace ? { namespace: descriptor.namespace } : {}),
        arguments: JSON.stringify(
          descriptor.name === 'read_mcp_resource'
            ? { server: 'tracecode_selection', uri: 'tracecode://selection/' + revision }
            : (descriptor.params ?? { revision }),
        ),
        call_id: descriptor.callId ?? 'call_selection',
        status: 'completed',
      }
    : {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      };
  if (descriptor?.code) {
    item.type = 'custom_tool_call';
    item.input = descriptor.code;
    delete item.arguments;
  }
  if (descriptor?.search) {
    item.type = 'tool_search_call';
    item.execution = 'client';
    item.arguments = descriptor.params;
    item.call_id = 'discover_review';
    delete item.name;
  }
  if (descriptor?.edit) {
    const patch =
      '*** Begin Patch\n*** Update File: pricing.ts\n@@\n-export const shippingFee = 7;\n+export const shippingFee = 8;\n*** End Patch';
    item.id = 'fc_edit';
    item.call_id = 'call_edit';
    if (descriptor.type === 'custom') {
      item.type = 'custom_tool_call';
      item.input = patch;
      delete item.arguments;
    } else if (descriptor.name === 'exec_command')
      item.arguments = JSON.stringify({
        cmd:
          process.platform === 'win32'
            ? "Set-Content -LiteralPath pricing.ts -Value 'export const shippingFee = 8;' -Encoding utf8"
            : "printf '%s\\n' 'export const shippingFee = 8;' > pricing.ts",
      });
    else item.arguments = JSON.stringify({ input: patch });
  }
  const events = [
    ['response.created', { response: base }],
    ['response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } }],
    ['response.output_item.done', { output_index: 0, item }],
    [
      'response.completed',
      {
        response: {
          ...base,
          status: 'completed',
          output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ],
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [type, data] of events) res.write('data: ' + JSON.stringify({ type, ...data }) + '\n\n');
  res.end();
}
export async function startQuestionEndpoint() {
  const seen = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bytes = Buffer.concat(chunks),
        decoded =
          req.headers['content-encoding'] === 'zstd'
            ? zstdDecompressSync(bytes)
            : req.headers['content-encoding'] === 'gzip'
              ? gunzipSync(bytes)
              : bytes;
      const body = decoded.length ? JSON.parse(decoded) : {};
      if (req.url.includes('/count_tokens')) {
        res.setHeader('content-type', 'application/json');
        res.end('{"input_tokens":12}');
        return;
      }
      const kind = req.url.includes('/responses')
        ? 'codex'
        : req.url.includes('/messages')
          ? 'claude'
          : null;
      if (!kind) {
        res.writeHead(404);
        res.end();
        return;
      }
      const input = JSON.stringify(body.messages ?? body.input ?? []);
      const attachedFiles =
        input.includes('Which recorded actions use the files I attached for the harbour project?') &&
        /Recorded file use [^\\\n]*Reserve a berth[^\\\n]*booking\.js:/i.test(input) &&
        input.includes('Files selected by the user') &&
        input.includes('app/pricing/booking.js') &&
        input.includes('berthCost = 27') &&
        input.includes('media/berth.png') &&
        input.includes('sampled video frames attached') &&
        (input.match(/iVBORw0KGgo[A-Za-z0-9+/=]{32}/g) ?? []).length >= 2;
      const collection =
        input.includes('Selected items · 9') &&
        ['1 · selected items 1, 2, 3', '2 · selected items 4, 5', '3 · selected items 6, 7'].every(
          (s) => input.includes('Preview group ' + s),
        ) &&
        input.includes('dispatch/index.html') &&
        input.includes('Confirm pickup') &&
        input.includes('Workflow steps in recorded order');
      const mixed =
        input.includes('Selected items · 6') &&
        input.includes('Preview group 1 · selected items 3, 4, 5') &&
        (input.match(/Workflow steps in recorded order/g) ?? []).length === 2 &&
        [
          'Open quote',
          'Save quote',
          'Open invoice',
          'Save invoice',
          'Discount',
          'Tax',
          'Total',
          'Send quote',
        ].every((label) => input.includes(label));
      const multi =
        input.includes('Selected items · 2') &&
        input.includes('Reserve parcel · index.html:') &&
        input.includes('Refund parcel · index.html:');
      let bookingCitation;
      if (input.includes('Explain how the two booking controls work.')) {
        const parts = [];
        function collect(value) {
          if (typeof value === 'string') parts.push(value);
          else if (value && typeof value === 'object')
            for (const item of Object.values(value)) collect(item);
        }
        collect(body.messages ?? body.input);
        const actual = parts.join('\n');
        const match = /^1:(\d+)\.\.\d+ \| ([^\r\n]*cancelHold[^\r\n]*)$/m.exec(actual);
        if (match && actual.includes('reserveRoom') && !actual.includes('BOOKING_UNRELATED_GAP'))
          bookingCitation = 'wide.html:1:' + (Number(match[1]) + match[2].indexOf('cancelHold'));
      }
      const currentControl =
        input.includes('What does the selected control say now?') &&
        input.includes('current index.html:4') &&
        input.includes('Hold this room</button>');
      const chosenBooking =
        input.includes('What does my chosen booking control say?') &&
        input.includes('current staff.html:5') &&
        input.includes('Hold for operations</button>') &&
        input.includes('Contact support') &&
        !input.includes('Guest reservation</button>');
      if (process.env.TRACECODE_REFACTOR_JOURNEY && input.includes('chosen booking control'))
        console.log(
          'Fixture handoff',
          JSON.stringify({
            kind,
            location: input.includes('current staff.html:5'),
            caption: input.includes('Hold for operations</button>'),
            support: input.includes('Contact support'),
            other: input.includes('Guest reservation</button>'),
          }),
        );
      const sequence =
        input.includes('Which profile action is selected after these moves?') &&
        input.includes('current operations/profile.html:5') &&
        input.includes('Keep duty profile</button>') &&
        !input.includes('Export old accounts</button>') &&
        !input.includes('Guest details</h1>');
      if (
        process.env.TRACECODE_SEQUENCE_JOURNEY &&
        input.includes('Which profile action is selected after these moves?')
      )
        console.log('Sequence handoff', JSON.stringify({ kind, sequence }));
      seen.push({
        attachedFiles,
        sequence,
        chosenBooking,
        currentControl,
        bookingCitation,
        multi,
        mixed,
        collection,
        kind,
        adviceOnly:
          input.includes('available read-only project tools') &&
          (input.includes('Could you tell me what happens if I press Advance orbit?') ||
            input.includes('Is there a way to change how far the orbit moves?')),
        followUp:
          input.includes('Earlier answer (excerpt)') ||
          input.includes('Earlier conversation with this assistant'),
        image: input.includes('image/png') || input.includes('data:image/'),
        source: input.includes('advanceOrbit'),
      });
      const answer = collection
        ? 'Received three preview groups, the workflow and the separate pickup control.'
        : mixed
          ? 'Received both workflows, the three grouped controls and the separate Send quote control.'
          : attachedFiles
            ? 'The attached source and harbour image arrived.'
            : sequence
              ? 'The selected action reads Keep duty profile. See operations/profile.html:5.'
              : chosenBooking
                ? 'The chosen control reads Hold for operations. See staff.html:5.'
                : currentControl
                  ? 'The current control reads Hold this room. See index.html:4.'
                  : bookingCitation
                    ? 'The controls reserve and release a booking. The release handler is at ' +
                      bookingCitation +
                      '. Both locations are on wide.html:1.'
                    : multi
                      ? 'The two selected controls are Reserve parcel and Refund parcel. Both are defined in `index.html:4`.'
                      : 'The selected control calls `advanceOrbit` in `game.js:22`. It advances the angle, draws the orbit, and updates the displayed bearing.\n\nTo check the behavior, click **Advance orbit** and compare the bearing before and after.';
      if (input.includes('pause this fixture')) await new Promise((r) => setTimeout(r, 1500));
      if (res.destroyed) return;
      if (kind === 'codex') emitCodex(res, null, '', answer);
      else emitClaude(res, null, {}, seen.length, answer);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    seen,
    close: () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
  };
}
