"""A real thread-pool job exporting a separate trace with the producer's creation context."""
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import os
from pathlib import Path
import secrets
import sqlite3
from threading import Lock
import time
from urllib.request import Request, urlopen

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest, ExportTraceServiceResponse,
)

pool = ThreadPoolExecutor(max_workers=1)
jobs = {}
lock = Lock()
instance = secrets.token_hex(16)


def export(service, spans):
    batch = ExportTraceServiceRequest()
    resource = batch.resource_spans.add()
    resource.resource.attributes.add(key="service.name").value.string_value = service
    resource.resource.attributes.add(key="service.instance.id").value.string_value = instance
    resource.scope_spans.add().spans.extend(spans)
    post = Request(os.environ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"],
                   data=gzip.compress(batch.SerializeToString()),
                   headers={"Content-Type": "application/x-protobuf", "Content-Encoding": "gzip"})
    with urlopen(post, timeout=12) as response:
        receipt = ExportTraceServiceResponse.FromString(response.read())
        assert not receipt.partial_success.rejected_spans


def operation(trace_id, name, kind, parent=b""):
    from opentelemetry.proto.trace.v1.trace_pb2 import Span
    return Span(trace_id=trace_id, span_id=secrets.token_bytes(8), parent_span_id=parent,
                name=name, kind=kind, start_time_unix_nano=time.time_ns())


def process(trace_id, producer):
    consumer = operation(trace_id, "Allocate stock", 5)
    consumer.links.add(trace_id=producer.trace_id, span_id=producer.span_id)
    statement = operation(trace_id, "Write allocation", 1, consumer.span_id)
    source = Path("backend/allocation.sql").read_bytes()
    statement.attributes.add(key="code.file.path").value.string_value = "backend/allocation.sql"
    statement.attributes.add(key="code.line.number").value.int_value = 2
    statement.attributes.add(key="tracecode.source.sha256").value.string_value = hashlib.sha256(source).hexdigest()
    statement.attributes.add(key="db.system.name").value.string_value = "sqlite"
    with sqlite3.connect(":memory:") as db:
        try:
            db.execute(source.decode())
        except sqlite3.OperationalError:
            statement.status.code = 2
    statement.end_time_unix_nano = time.time_ns()
    consumer.end_time_unix_nano = time.time_ns()
    export("allocation-worker", [consumer, statement])
    return "Worker finished"


def publish(traceparent):
    _, trace_id, parent, _ = traceparent.split("-")
    producer = operation(bytes.fromhex(trace_id), "Publish reservation", 4, bytes.fromhex(parent))
    producer.end_time_unix_nano = time.time_ns()
    export("order-service", [producer])
    worker_trace = secrets.token_bytes(16)
    with lock:
        jobs[worker_trace.hex()] = pool.submit(process, worker_trace, producer)
    return worker_trace.hex()


def result(token):
    with lock:
        job = jobs.get(token)
        if job is None:
            return "Unknown job"
        if not job.done():
            return "Pending"
        del jobs[token]
    return job.result()
