"""Two I/O waits on the same worker, run concurrently or in sequence."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
from pathlib import Path
import time

from background import export, operation


def lookup(trace_id, parent, name, delay):
    child = operation(trace_id, name, 1, parent)
    time.sleep(delay)
    child.end_time_unix_nano = time.time_ns()
    return child


def quote(traceparent, sequential):
    _, trace, parent, _ = traceparent.split("-")
    trace_id = bytes.fromhex(trace)
    coordinator = operation(trace_id, "Coordinate quote", 1, bytes.fromhex(parent))
    coordinator.attributes.add(key="code.file.path").value.string_value = "quote.py"
    coordinator.attributes.add(key="code.line.number").value.int_value = quote.__code__.co_firstlineno
    coordinator.attributes.add(key="tracecode.source.sha256").value.string_value = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    reads = [("Read rates", 0.16), ("Read stock", 0.13)]
    with ThreadPoolExecutor(max_workers=2) as workers:
        if sequential:
            observed = [workers.submit(lookup, trace_id, coordinator.span_id, name, delay).result()
                        for name, delay in reads]
        else:
            pending = [workers.submit(lookup, trace_id, coordinator.span_id, name, delay)
                       for name, delay in reads]
            observed = [future.result() for future in pending]
    coordinator.end_time_unix_nano = time.time_ns()
    export("quote-service", [coordinator, *observed])
    return {"observed": len(observed), "line": quote.__code__.co_firstlineno}
