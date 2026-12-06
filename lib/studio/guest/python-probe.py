"""Request-scoped telemetry for the isolated Python web process."""
import contextvars
import functools
import hashlib
import http.client
import json
import os
import queue
import re
import secrets
import sys
import threading
import time

_current = contextvars.ContextVar("tracecode_request", default=None)
_outbox = queue.Queue(maxsize=64)
_hashes = {}
_parent = re.compile(r"00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})\Z")


def attr(key, value):
    field = "intValue" if isinstance(value, int) else "stringValue"
    return {"key": key, "value": {field: str(value)}}


def span(ctx, name, parent, kind, layer, start, extra=None):
    return {"traceId": ctx["trace"], "spanId": secrets.token_hex(8),
            "parentSpanId": parent, "name": name, "kind": kind,
            "startTimeUnixNano": str(start), "endTimeUnixNano": str(time.time_ns()),
            "attributes": [attr("tracecode.layer", layer)] + (extra or [])}


def deliver():
    instance = secrets.token_hex(16)
    while True:
        spans,receipt = _outbox.get()
        ok=False
        conn = http.client.HTTPConnection("127.0.0.1", 4318, timeout=2)
        try:
            body = json.dumps({"resourceSpans": [{"resource": {"attributes": [
                attr("service.name", os.environ.get("TRACECODE_STUDIO_SERVICE") or "project.python"), attr("service.instance.id", instance)]}, "scopeSpans": [{"spans": spans}]}]})
            conn.request("POST", "/.tracecode/flet-trace" if receipt else "/v1/traces", body, {"Content-Type": "application/json"})
            response=conn.getresponse();response.read();ok=response.status==200
        except (OSError, http.client.HTTPException):
            pass
        finally:
            conn.close()
            if receipt: receipt(ok)


def submit(spans,receipt=None):
    try: _outbox.put_nowait((spans,receipt))
    except queue.Full:
        if receipt: receipt(False)


def location(frame):
    return code_location(frame.f_code.co_filename)


def code_location(filename):
    if not filename.startswith("/work/") or filename.startswith("/work/.tracecode/") or '/.venv/' in filename:
        return None
    if filename not in _hashes:
        if len(_hashes) >= 4096:
            return None
        try:
            with open(filename, "rb") as src:
                data = src.read(2 * 1024 * 1024 + 1)
            _hashes[filename] = hashlib.sha256(data).hexdigest() if len(data) <= 2 * 1024 * 1024 else None
        except OSError:
            _hashes[filename] = None
    return (filename[6:], _hashes[filename]) if _hashes[filename] else None


def observe(frame, event, fn):
    # CPython can call profile hooks while clearing module globals at shutdown.
    active_context = _current
    if active_context is None:
        return
    ctx = active_context.get()
    if ctx is None or event not in ("call", "c_call") or len(ctx["spans"]) >= 128:
        return
    if event == "c_call":
        receiver = getattr(fn, "__self__", None)
        if type(receiver).__module__ != "sqlite3" or fn.__name__ not in (
            "execute", "executemany", "executescript", "commit", "rollback"):
            return
        name, layer, line = "SQLite " + fn.__name__, "database", frame.f_lineno
    else:
        name, layer, line = "Entered " + frame.f_code.co_name, "server", frame.f_code.co_firstlineno
    loc = location(frame)
    if not loc:
        return
    # Coroutine resumptions, loop iterations and repeated queries at the same source
    # location share one recorded entry per request. No query parameters or locals are read.
    key = (name, loc[0], line)
    if key in ctx["seen"]:
        return
    ctx["seen"].add(key)
    extra = [attr("code.file.path", loc[0]), attr("code.line.number", line),
             attr("code.function.name", frame.f_code.co_name), attr("tracecode.source.sha256", loc[1])]
    if layer == "database":
        extra.append(attr("db.system.name", "sqlite"))
    ctx["spans"].append(span(ctx, name, ctx["root"], 1, layer, time.time_ns(), extra))


def begin(header, method):
    parsed = _parent.fullmatch(header or "")
    if not parsed or int(parsed[1], 16) == 0 or int(parsed[2], 16) == 0 or not int(parsed[3], 16) & 1:
        return None
    ctx = {"trace": parsed[1], "parent": parsed[2], "root": secrets.token_hex(8),
           "method": method, "start": time.time_ns(), "spans": [], "seen": set(), "status": 500}
    return ctx


def finish(ctx):
    root = span(ctx, ctx["method"] + " request", ctx["parent"], 2, "server", ctx["start"],
                [attr("http.response.status_code", ctx["status"])])
    root["spanId"] = ctx["root"]
    root["status"] = {"code": 2 if ctx["status"] >= 400 else 0}
    submit([root]+ctx['spans'])


def install_wsgi(cls, member):
    original = getattr(cls, member)

    @functools.wraps(original)
    def handle(app, environ, start_response):
        ctx = begin(environ.get("HTTP_TRACEPARENT"), environ.get("REQUEST_METHOD", "HTTP"))
        if ctx is None:
            return original(app, environ, start_response)

        def start(status, *args, **kwargs):
            ctx["status"] = int(status.split(" ", 1)[0])
            return start_response(status, *args, **kwargs)

        token = _current.set(ctx)
        try:
            response = original(app, environ, start)
        except BaseException:
            finish(ctx)
            raise
        finally:
            _current.reset(token)

        class Response:
            closed = False

            def __iter__(self):
                try:
                    iterator = iter(response)
                    while True:
                        token = _current.set(ctx)
                        try:
                            chunk = next(iterator)
                        except StopIteration:
                            break
                        finally:
                            _current.reset(token)
                        yield chunk
                finally:
                    self.close()

            def close(self):
                if not self.closed:
                    self.closed = True
                    try:
                        if hasattr(response, "close"):
                            response.close()
                    finally:
                        finish(ctx)

        return Response()
    setattr(cls, member, handle)


def install_asgi(cls):
    original = cls.__call__

    @functools.wraps(original)
    async def handle(app, scope, receive, send):
        if scope["type"] != "http":
            return await original(app, scope, receive, send)
        if scope.get("method") == "GET" and scope.get("path") == "/.tracecode/fastapi-routes":
            from fastapi.routing import APIRoute
            routes = []
            for route in app.routes:
                if not isinstance(route, APIRoute):
                    continue
                # Inspect the registered callable. No model examples or parameter values are read.
                code = getattr(route.endpoint, "__code__", None)
                pos = code_location(code.co_filename) if code else None
                item = {"path":route.path[:512], "name":str(route.name)[:160], "methods":sorted(route.methods or ())}
                if pos:
                    item["source"] = {"file":pos[0], "hash":pos[1], "line":code.co_firstlineno}
                routes.append(item)
                if len(routes)>400:
                    break
            content = json.dumps({"adapter":"tracecode-fastapi/1","routes":routes[:400],"limited":len(routes)>400}).encode()
            await send({"type":"http.response.start","status":200,"headers":[(b"content-type",b"application/json")]})
            await send({"type":"http.response.body","body":content})
            return
        header = dict(scope.get("headers", ())).get(b"traceparent", b"").decode("ascii", "ignore")
        ctx = begin(header, scope.get("method", "HTTP"))
        if ctx is None:
            return await original(app, scope, receive, send)
        token = _current.set(ctx)

        async def respond(message):
            if message["type"] == "http.response.start":
                ctx["status"] = message["status"]
            await send(message)

        try:
            return await original(app, scope, receive, respond)
        finally:
            _current.reset(token)
            finish(ctx)
    cls.__call__ = handle


def install():
    framework = os.environ.get("TRACECODE_PYTHON_FRAMEWORK")
    if framework == 'Flet':
        from tracecode_flet import install as install_flet
        if not install_flet(sys.modules[__name__]): return
    elif framework == "Flask":
        from flask import Flask
        install_wsgi(Flask, "wsgi_app")
    elif framework == "FastAPI":
        from fastapi import FastAPI
        install_asgi(FastAPI)
    elif framework == "Django":
        from django.core.handlers.wsgi import WSGIHandler
        install_wsgi(WSGIHandler, "__call__")
    else:
        return
    if sys.getprofile() is None:
        sys.setprofile(observe)
    if getattr(threading, "getprofile", lambda: None)() is None:
        threading.setprofile(observe)
    threading.Thread(target=deliver, name="TraceCode telemetry", daemon=True).start()


try:
    install()
except Exception as error:
    sys.stderr.write("TraceCode Python request tracing is unavailable: " + type(error).__name__ + "\n")
