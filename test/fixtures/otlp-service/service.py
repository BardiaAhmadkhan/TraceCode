"""A local checkout service exporting with OpenTelemetry's generated Python schemas."""
import gzip
import hashlib
import os
from pathlib import Path
import sqlite3
import time
from urllib.request import Request, urlopen

from flask import Flask, request
from background import publish, result
from quote import quote
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest, ExportTraceServiceResponse,
)

app = Flask(__name__)


@app.get("/")
def home():
    return """<!doctype html><html lang="en"><title>Order ledger</title>
    <button id="reserve">Reserve</button><button id="dispatch">Dispatch order</button><output>Ready</output>
    <label><input type="checkbox" id="sequential">Run calls sequentially</label>
    <button id="quote" data-tracecode-feature="checkout.quote">Get quote</button><output id="quoted">0 quotes</output>
    <script>document.querySelector('#reserve').addEventListener('click', async () => {
      const response = await fetch('/checkout');
      const result = await response.json();
      document.querySelector('output').textContent = result.receipts.join(',') === '1,1' ? 'Query checked' : 'Unexpected receipt';
    });
    document.querySelector('#dispatch').addEventListener('click', async () => {
      const {token} = await (await fetch('/dispatch', {method:'POST'})).json();
      for (let i=0; i<100; i++) {
        await new Promise(resolve => setTimeout(resolve,100));
        const {state} = await (await fetch('/job/' + token)).json();
        if (state !== 'Pending') { document.querySelector('output').textContent = state; break; }
      }
    });
    let count = 0;
    document.querySelector('#quote').addEventListener('click', async () => {
      const serial = document.querySelector('#sequential').checked ? '1' : '0';
      const result = await (await fetch('/quote?serial=' + serial)).json();
      if (result.observed === 2) {
        const output = document.querySelector('#quoted');
        output.textContent = ++count + ' quotes'; output.dataset.line = result.line;
      }
    });</script></html>"""


@app.get("/quote")
def get_quote():
    return quote(request.headers["traceparent"], request.args.get("serial") == "1")


@app.post("/dispatch")
def dispatch():
    return {"token": publish(request.headers["traceparent"])}, 202


@app.get("/job/<token>")
def job(token):
    return {"state": result(token)}


@app.get("/checkout")
def checkout():
    _, trace_id, parent_id, _ = request.headers["traceparent"].split("-")
    sql = Path("backend/ledger.sql").read_bytes()
    batch = ExportTraceServiceRequest()
    resource = batch.resource_spans.add()
    resource.resource.attributes.add(key="service.name").value.string_value = "python-ledger"
    scope = resource.scope_spans.add()
    span = scope.spans.add(name="Read pending orders", kind=1)
    span.trace_id = bytes.fromhex(trace_id)
    span.span_id = bytes.fromhex("ed" * 8)
    span.parent_span_id = bytes.fromhex(parent_id)
    span.start_time_unix_nano = time.time_ns()
    with sqlite3.connect(":memory:") as db:
        try:
            db.execute(sql.decode("utf-8"))
        except sqlite3.OperationalError as error:
            span.status.code = 2
            span.events.add(name="exception").attributes.add(
                key="exception.type"
            ).value.string_value = type(error).__name__
    span.end_time_unix_nano = time.time_ns()
    for key, value in {
        "db.system.name": "sqlite",
        "code.file.path": "/builder/output/checkout/backend/ledger.sql",
        "tracecode.source.sha256": hashlib.sha256(sql).hexdigest(),
    }.items():
        span.attributes.add(key=key).value.string_value = value
    span.attributes.add(key="code.line.number").value.int_value = 2
    scope.spans.add(name="Record without an identity")
    wire = gzip.compress(batch.SerializeToString())
    receipts = []
    for _ in range(2):
        post = Request(
            os.environ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"], data=wire,
            headers={"Content-Type": "application/x-protobuf", "Content-Encoding": "gzip"},
        )
        with urlopen(post, timeout=12) as response:
            assert response.headers.get_content_type() == "application/x-protobuf"
            receipt = ExportTraceServiceResponse.FromString(response.read())
            receipts.append(receipt.partial_success.rejected_spans)
    return {"receipts": receipts, "protocol": os.environ["OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"]}
