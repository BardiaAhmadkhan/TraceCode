"""Adapter for the Flet 0.28.3 local WebSocket protocol. No event payload values are recorded."""

import asyncio
import contextvars
import functools
import hashlib
import inspect
import json
import re
import secrets
import sys
import threading
import time
import weakref
from importlib.metadata import version

_ACTIONS = {
    "click": "Click",
    "long_press": "Press",
    "change": "Change",
    "submit": "Submit",
    "select": "Select",
    "tap": "Click",
    "double_tap": "Click",
    "dismiss": "Dismiss",
}
_PREFIX = '{"tracecodeInspector":'
_event = contextvars.ContextVar("tracecode_flet_event", default=None)
_locations = weakref.WeakKeyDictionary()


def install(probe):
    if version("flet") != "0.28.3" or version("flet-web") != "0.28.3":
        return False
    from flet.core.control import Control
    from flet.core.page import Page
    from flet.core.event_handler import EventHandler
    from flet_web.fastapi.flet_app import FletApp

    original_init = Control.__init__
    original_message = FletApp._FletApp__on_message
    original_event = Page.on_event_async
    original_thread = Page.run_thread

    @functools.wraps(original_init)
    def construct(self, *args, **kwargs):
        original_init(self, *args, **kwargs)
        frame = sys._getframe(1)
        for _ in range(48):
            if not frame:
                break
            source = probe.location(frame)
            if source:
                try:
                    _locations[self] = {
                        "file": source[0],
                        "hash": source[1],
                        "line": frame.f_lineno,
                    }
                except TypeError:
                    pass
                break
            frame = frame.f_back

    def binding(handler):
        # Flet wraps converters in EventHandler.get_handler. Read only its known wrapper.
        if (
            inspect.isfunction(handler)
            and handler.__qualname__ == "EventHandler.get_handler.<locals>.fn"
        ):
            for cell in handler.__closure__ or ():
                value = cell.cell_contents
                if isinstance(value, EventHandler):
                    handler = value.handler
                    break
        while isinstance(handler, functools.partial):
            handler = handler.func
        if inspect.ismethod(handler):
            handler = handler.__func__
        code = getattr(handler, "__code__", None)
        if not code:
            return None
        loc = probe.code_location(code.co_filename)
        if loc:
            return {
                "file": loc[0],
                "hash": loc[1],
                "line": code.co_firstlineno,
                "symbol": code.co_name,
            }
        return None

    def outline(control, kind):
        if kind not in (
            "ElevatedButton", "FilledButton", "FilledTonalButton",
            "OutlinedButton", "TextButton", "IconButton",
        ):
            return {}
        style = Control._get_attr(control, "style")
        if isinstance(style, str):
            try:
                style = json.loads(style)
            except ValueError:
                return {}
        shape = style.get("shape") if isinstance(style, dict) else None
        if isinstance(shape, dict) and "type" not in shape:
            shape = shape.get("hovered") or shape.get("default") or shape.get("")
        if isinstance(shape, dict):
            kind = shape.get("type")
            if kind in ("circle", "stadium"):
                return {"radius": 999}
            radius = shape.get("radius", 0)
            if kind == "roundedRectangle" and isinstance(radius, (int, float)) and 0 <= radius <= 8192:
                return {"radius": radius}
            return {}
        # Leave a custom theme's unspecified shape to the measured control bounds.
        page = control.page
        if page and (getattr(page, "theme", None) or getattr(page, "dark_theme", None)):
            return {}
        return {"radius": 999}

    def describe(control, include_static=False):
        try:
            source = _locations.get(control)
        except TypeError:
            return None
        handlers = []
        for name, handler in control.event_handlers.copy().items():
            if handler is not None and name in _ACTIONS:
                pos = binding(handler)
                if pos:
                    handlers.append({"event": name, **pos})
        if not source or (not handlers and not include_static):
            return None
        # Labels come from control metadata. Text-field values and event.data never enter a receipt.
        kind = type(control).__name__[:80]
        names = (
            ("text", "label", "tooltip", "icon")
            if "button" in kind.lower()
            else ("label", "tooltip", "icon")
        )
        for name in names:
            value = Control._get_attr(control, name)
            if (
                isinstance(value, str)
                and value.strip()
                and not value.startswith(("{", "["))
            ):
                label = " ".join(value.split())[:96]
                break
        else:
            label = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", kind)
        return {
            "id": str(control.uid)[:96],
            "label": label,
            "type": kind,
            "source": source,
            "handlers": handlers[:8],
            "binding": hashlib.sha256(
                json.dumps([source, handlers[:8]], sort_keys=True, separators=(",", ":")).encode()
            ).hexdigest(),
            **outline(control, kind),
        }

    def mounted(control, page):
        current = control
        for _ in range(64):
            if current is page:
                return True
            if current is None or Control._get_attr(current, "visible") in (
                False,
                "false",
            ):
                return False
            if (
                type(current).__name__ == "View"
                and page.views
                and current is not page.views[-1]
            ):
                return False
            current = current.parent
        return False

    def reply(connection, **message):
        outgoing = getattr(connection, "_FletApp__send_queue", None)
        if outgoing is not None:
            outgoing.put_nowait(
                json.dumps({"tracecodeInspector": message}, separators=(",", ":"))
            )

    def catalog(connection, request, include_static):
        page = getattr(connection, "_FletApp__page", None)
        rows = []
        if page is not None:
            for control in list(page.index.values()):
                if mounted(control, page):
                    item = describe(control, include_static)
                    if item:
                        rows.append(item)
                    if len(rows) > 512:
                        break
        reply(
            connection,
            kind="controls",
            request=request,
            items=rows[:512],
            limited=len(rows) > 512,
        )

    @functools.wraps(original_message)
    async def message(self, data):
        if data.startswith(_PREFIX) and len(data) <= 1024:
            try:
                value = json.loads(data)["tracecodeInspector"]
                key = value["request"]
                if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{32}", key):
                    return
                if value.get("kind") == "controls":
                    catalog(self, key, value.get("all") is True)
                elif value.get("kind") == "mark" and value.get("event") in _ACTIONS:
                    target = value.get("target")
                    if (
                        isinstance(target, str)
                        and len(target) <= 96
                        and re.fullmatch(r"[0-9]{1,20}", str(value.get("stamp", "")))
                    ):
                        flow = value.get("workflow")
                        if flow is None or re.fullmatch(
                            r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", str(flow)
                        ):
                            self._tracecode_next = value
            except (ValueError, KeyError, TypeError, AttributeError):
                pass
            return
        mark = getattr(self, "_tracecode_next", None)
        self._tracecode_next = None
        token = _event.set((self, mark) if mark else None)
        registering = '"registerWebClient"' in data[:160]
        try:
            result = await original_message(self, data)
            if registering and getattr(self, "_FletApp__page", None) is not None:
                reply(self, kind="ready", protocol=1)
            return result
        finally:
            _event.reset(token)

    def release(ticket, failed=False):
        with ticket["lock"]:
            ticket["failed"] |= failed
            ticket["open"] -= 1
            if ticket["open"]:
                return
        ctx = ticket["ctx"]
        dispatched = probe.span(
            ctx,
            "Dispatch " + ticket["name"],
            ticket["ui"]["spanId"],
            1,
            "server",
            ctx["start"],
        )
        dispatched["spanId"] = ctx["root"]
        if ticket["failed"]:
            dispatched["status"] = {"code": 2}

        def receipt(ok):
            try:
                ticket["loop"].call_soon_threadsafe(
                    functools.partial(
                        reply,
                        ticket["connection"],
                        kind="saved",
                        request=ctx["trace"],
                        ok=ok,
                    )
                )
            except RuntimeError:
                pass

        probe.submit([ticket["ui"], dispatched] + ctx["spans"], receipt)

    @functools.wraps(original_event)
    async def event(self, e):
        incoming = _event.get()
        if not incoming:
            return await original_event(self, e)
        conn, mark = incoming
        if mark["target"] != e.target or mark["event"] != e.name:
            return await original_event(self, e)
        control = self.index.get(e.target)
        item = describe(control) if control else None
        ui_id = secrets.token_hex(8)
        timestamp = time.time_ns()
        ctx = {
            "trace": mark["request"],
            "root": secrets.token_hex(8),
            "start": timestamp,
            "spans": [],
            "seen": set(),
        }
        action = _ACTIONS[e.name]
        label = (
            action
            + " "
            + (
                item["label"]
                if item
                else type(control).__name__
                if control
                else "control"
            )
        )
        attrs = [probe.attr("tracecode.ui.action", label)]
        if item:
            if re.fullmatch(r"[0-9a-f]{32}", str(mark.get("view",""))):
                attrs += [
                    probe.attr("tracecode.flet.view", mark["view"]),
                    probe.attr("tracecode.flet.control", item["id"]),
                    probe.attr("tracecode.flet.binding", item["binding"]),
                ]
            loc = item["source"]
            attrs += [
                probe.attr("code.file.path", loc["file"]),
                probe.attr("code.line.number", loc["line"]),
                probe.attr("tracecode.source.sha256", loc["hash"]),
            ]
        if mark.get("workflow"):
            attrs += [
                probe.attr("tracecode.workflow.id", mark["workflow"]),
                probe.attr("tracecode.workflow.step", label),
            ]
        ui = probe.span(
            ctx,
            action + " " + (item["type"] if item else "control"),
            None,
            1,
            "ui",
            int(mark["stamp"]),
            attrs,
        )
        ui.pop("parentSpanId", None)
        ui["endTimeUnixNano"] = ui["startTimeUnixNano"]
        ui["spanId"] = ui_id
        ticket = {
            "open": 1,
            "lock": threading.Lock(),
            "ctx": ctx,
            "connection": conn,
            "ui": ui,
            "name": e.name,
            "failed": False,
            "loop": asyncio.get_running_loop(),
        }
        ctx["flet_ticket"] = ticket
        token = probe._current.set(ctx)
        failed = False
        try:
            return await original_event(self, e)
        except BaseException:
            failed = True
            raise
        finally:
            probe._current.reset(token)
            release(ticket, failed)

    @functools.wraps(original_thread)
    def run_thread(self, handler, *args, **kwargs):
        ctx = probe._current.get()
        ticket = ctx and ctx.get("flet_ticket")
        if not ticket:
            return original_thread(self, handler, *args, **kwargs)
        with ticket["lock"]:
            ticket["open"] += 1

        @functools.wraps(handler)
        def observed(*a, **k):
            token = probe._current.set(ctx)
            failed = False
            try:
                return handler(*a, **k)
            except BaseException:
                failed = True
                raise
            finally:
                probe._current.reset(token)
                release(ticket, failed)

        try:
            return original_thread(self, observed, *args, **kwargs)
        except BaseException:
            release(ticket, True)
            raise

    Control.__init__ = construct
    Page.on_event_async = event
    Page.run_thread = run_thread
    FletApp._FletApp__on_message = message
    return True
