#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""webview_cdp.py — candidate actions for a WebView-rendered page, via CDP.

Why this exists (the gap it closes)
-----------------------------------
`page_capture.get_clickable_elements` accepts a node only when the
accessibility tree marks it `clickable="true"`. That is the right rule for
native UI and it is useless for a WebView: a hybrid framework (uni-app/DCloud,
Cordova, any Vue/React web UI) compiles `@click` into a JS listener on a plain
`<div>`, and the WebView surfaces that div as `android.view.View` with
`clickable="false"`. Measured on one app's embedded mini-program: 258 nodes in
the dump, `clickable="true"` on **zero** of them — and the deeper case is worse,
where the WebView exports no subtree at all and the whole page is one node whose
text is the route (5 nodes total).

Either way the crawler sees no candidates, the page becomes a leaf on its first
visit, and every screen behind it is unreachable. It is not a depth limit or a
budget: there is nothing to tap.

Chrome DevTools Protocol is the WebView's own answer. `WebView` publishes a
unix domain socket (`@webview_devtools_remote_<pid>`) whenever
`setWebContentsDebuggingEnabled(true)` is set — which is the default for a
`debuggable` build, i.e. the build a crawl runs against. Through it the real DOM
is readable, so candidates come from the page itself rather than from a guess
about where its controls might be.

The degradation is the point
----------------------------
When there is no devtools socket (a release WebView with debugging off), this
returns NO candidates and the REASON. It never falls back to tapping a grid of
coordinates or the bounds of text nodes: a blind tap inside a runtime that owns
its own navigation produces a screen nobody asked for, which then gets recorded
under the label of whatever the crawler thought it tapped. That failure mode —
a capture that looks resolved and is not — is the one this whole change set
exists to remove, so it must not be reintroduced here.

No new dependencies: the CDP transport is a minimal WebSocket client over
`socket` (handshake + text frames, which is all CDP needs), and target discovery
is plain HTTP through `urllib`.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import socket
import struct
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

_WEBVIEW_CLASS = "android.webkit.WebView"
# Share of the screen a WebView must cover for the page to count as
# WebView-RENDERED rather than merely containing a web view (an inline banner, a
# consent snippet, an embedded map). Below it, the native tree is the truth and
# CDP must not be consulted at all.
_DOMINANCE = 0.55
# A DOM element smaller than this in CSS px is chrome/decoration, not a target.
_MIN_CSS_SIZE = 8
_MAX_CANDIDATES = 200
_CDP_TIMEOUT = 8.0

# One expression, evaluated in the page. Returns JSON (a string) rather than an
# object graph so the protocol never has to serialise DOM nodes by reference.
_COLLECT_JS = r"""
(function(){
  var out=[], seen={}, all=document.querySelectorAll('*');
  for (var i=0;i<all.length;i++){
    var e=all[i], r=e.getBoundingClientRect();
    if(r.width<%(min)d||r.height<%(min)d) continue;
    if(r.bottom<=0||r.right<=0||r.top>=window.innerHeight||r.left>=window.innerWidth) continue;
    var st=window.getComputedStyle(e);
    if(st.visibility==='hidden'||st.display==='none'||st.pointerEvents==='none') continue;
    var tag=e.tagName.toLowerCase(), role=e.getAttribute('role')||'';
    var interactive = tag==='a'||tag==='button'||tag==='input'||tag==='select'
        ||tag==='textarea'||role==='button'||role==='link'||role==='tab'
        ||role==='menuitem'||st.cursor==='pointer'||e.hasAttribute('onclick');
    var text=(e.textContent||'').trim();
    // A compiled framework binding leaves no handler attribute and no pointer
    // cursor, so an interactive test alone finds nothing on those pages. A LEAF
    // carrying its own text is the remaining signal, and it is the one the
    // framework actually renders a tappable row as.
    var leafText = text.length>0 && e.children.length===0;
    if(!interactive && !leafText) continue;
    var key=[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)].join(',');
    if(seen[key]) continue; seen[key]=1;
    out.push({t:text.slice(0,60), g:tag, i:interactive?1:0,
              x:r.left, y:r.top, w:r.width, h:r.height});
    if(out.length>=%(max)d) break;
  }
  return JSON.stringify({dpr:window.devicePixelRatio||1, u:location.href,
                         ti:document.title, els:out});
})()
""" % {"min": _MIN_CSS_SIZE, "max": _MAX_CANDIDATES}


# --------------------------------------------------------------------------- #
# is this page actually WebView-rendered?
# --------------------------------------------------------------------------- #
def _bounds(node):
    m = re.match(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]",
                 node.get("bounds") or "")
    if not m:
        return None
    x1, y1, x2, y2 = (int(g) for g in m.groups())
    return x1, y1, x2, y2


def webview_frame(xml_content: str):
    """(x1, y1, x2, y2) of the dominant WebView, or None.

    None means "treat this as a native page": either there is no web view, or
    it is small enough that the native tree is still the truth.
    """
    if not xml_content or _WEBVIEW_CLASS not in xml_content:
        return None
    try:
        root = ET.fromstring(xml_content)
    except ET.ParseError:
        return None
    screen, best = 0, None
    for node in root.iter("node"):
        b = _bounds(node)
        if not b:
            continue
        area = max(0, b[2] - b[0]) * max(0, b[3] - b[1])
        screen = max(screen, area)
        if node.get("class") == _WEBVIEW_CLASS and (
                best is None or area > (best[2] - best[0]) * (best[3] - best[1])):
            best = b
    if best is None or not screen:
        return None
    area = max(0, best[2] - best[0]) * max(0, best[3] - best[1])
    return best if area / screen >= _DOMINANCE else None


# --------------------------------------------------------------------------- #
# minimal WebSocket client (text frames only — all CDP needs)
# --------------------------------------------------------------------------- #
class _WS:
    def __init__(self, host, port, path, timeout=_CDP_TIMEOUT):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET {path} HTTP/1.1\r\n"
               f"Host: {host}:{port}\r\n"
               f"Upgrade: websocket\r\n"
               f"Connection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\n"
               f"Sec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(req.encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise OSError("devtools closed during handshake")
            head += chunk
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise OSError(f"devtools refused upgrade: "
                          f"{head.split(chr(13).encode(), 1)[0][:80]!r}")
        expect = base64.b64encode(hashlib.sha1(
            (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        if expect.lower() not in head.lower():
            raise OSError("devtools handshake accept mismatch")
        self._buf = head.split(b"\r\n\r\n", 1)[1]

    def send_text(self, text):
        payload = text.encode("utf-8")
        mask = os.urandom(4)
        n = len(payload)
        if n < 126:
            header = struct.pack("!BB", 0x81, 0x80 | n)
        elif n < (1 << 16):
            header = struct.pack("!BBH", 0x81, 0x80 | 126, n)
        else:
            header = struct.pack("!BBQ", 0x81, 0x80 | 127, n)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(header + mask + masked)

    def _read(self, n):
        while len(self._buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise OSError("devtools closed")
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def recv_text(self):
        """Next text frame's payload; control frames are skipped, close raises."""
        while True:
            b0, b1 = self._read(2)
            opcode, length = b0 & 0x0F, b1 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read(8))[0]
            # A server frame is never masked (RFC 6455); if one is, the mask key
            # precedes the payload and ignoring it would corrupt the read.
            mask = self._read(4) if (b1 & 0x80) else None
            data = self._read(length)
            if mask:
                data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
            if opcode == 0x8:
                raise OSError("devtools sent close")
            if opcode in (0x9, 0xA):     # ping/pong
                continue
            return data.decode("utf-8", "replace")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


# --------------------------------------------------------------------------- #
# discovery + evaluate
# --------------------------------------------------------------------------- #
_SOCK_RE = re.compile(r"@?(webview_devtools_remote(?:_(\d+))?)\b")


def _package_pids(adb, package):
    out = adb.shell("ps", "-A", timeout=15) or ""
    if package not in out:
        out = (adb.shell("ps", timeout=15) or "") + out
    pids = set()
    for line in out.splitlines():
        if package not in line:
            continue
        parts = line.split()
        for tok in parts[1:3]:
            if tok.isdigit():
                pids.add(tok)
                break
    return pids


def _sockets(adb, package):
    """Devtools socket names belonging to `package`, most specific first.

    The socket name carries the PID of the process that owns the WebView, and a
    hybrid runtime commonly runs in its OWN process, so matching the pid is what
    picks the right renderer out of several.
    """
    raw = adb.shell("cat", "/proc/net/unix", timeout=15) or ""
    names = []
    for m in _SOCK_RE.finditer(raw):
        if m.group(1) not in names:
            names.append(m.group(1))
    if not names:
        return []
    pids = _package_pids(adb, package)
    mine = [n for n in names if (_SOCK_RE.match(n).group(2) or "") in pids]
    # A socket with no pid suffix (older WebView) cannot be attributed, so it is
    # tried last rather than assumed to be ours.
    return mine + [n for n in names if n not in mine]


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def _http_json(port, path):
    url = f"http://127.0.0.1:{port}{path}"
    with urllib.request.urlopen(url, timeout=_CDP_TIMEOUT) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def _evaluate(ws_url, expression):
    m = re.match(r"ws://([^:/]+):(\d+)(/.*)$", ws_url)
    if not m:
        raise OSError(f"unexpected devtools ws url: {ws_url}")
    ws = _WS(m.group(1), int(m.group(2)), m.group(3))
    try:
        ws.send_text(json.dumps({
            "id": 1, "method": "Runtime.evaluate",
            "params": {"expression": expression, "returnByValue": True,
                       "awaitPromise": False},
        }))
        for _ in range(20):     # skip unsolicited events until our reply
            msg = json.loads(ws.recv_text())
            if msg.get("id") == 1:
                res = (msg.get("result") or {}).get("result") or {}
                if msg.get("error"):
                    raise OSError(str(msg["error"])[:120])
                return res.get("value")
        raise OSError("no reply to Runtime.evaluate")
    finally:
        ws.close()


# --------------------------------------------------------------------------- #
# public entry point
# --------------------------------------------------------------------------- #
def candidates(adb, package, xml_content):
    """(elements, reason) for a WebView-rendered page.

    `elements` are shaped like `page_capture.get_clickable_elements` output —
    center/bounds/text/class/resource-id — so every consumer downstream is
    unchanged. Empty list plus a `reason` means "this page could not be opened
    up", and the caller must record that rather than treat the page as a leaf.
    """
    frame = webview_frame(xml_content)
    if frame is None:
        return [], ""
    socks = _sockets(adb, package)
    if not socks:
        return [], "webview_not_debuggable"
    port = _free_port()
    last = "cdp_no_page_target"
    for name in socks:
        forwarded = False
        try:
            adb.raw("forward", f"tcp:{port}", f"localabstract:{name}")
            forwarded = True
            targets = _http_json(port, "/json/list")
            pages = [t for t in targets
                     if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
            if not pages:
                continue
            raw = _evaluate(pages[0]["webSocketDebuggerUrl"], _COLLECT_JS)
            data = json.loads(raw) if isinstance(raw, str) else (raw or {})
            els = _to_elements(data, frame)
            if els:
                print(f"    webview CDP: {len(els)} candidate(s) from "
                      f"{data.get('u', '')[:60]}")
                return els, ""
        except (OSError, urllib.error.URLError, ValueError, KeyError) as exc:
            last = f"cdp_failed: {type(exc).__name__}: {str(exc)[:80]}"
            continue
        finally:
            if forwarded:
                try:
                    adb.raw("forward", "--remove", f"tcp:{port}")
                except Exception:
                    pass
    return [], last


def _to_elements(data, frame):
    """CSS rects -> device-pixel elements inside the WebView's on-screen frame."""
    dpr = float(data.get("dpr") or 1) or 1
    ox, oy, fx2, fy2 = frame
    out = []
    for e in data.get("els") or ():
        try:
            x1 = ox + int(round(float(e["x"]) * dpr))
            y1 = oy + int(round(float(e["y"]) * dpr))
            x2 = x1 + int(round(float(e["w"]) * dpr))
            y2 = y1 + int(round(float(e["h"]) * dpr))
        except (KeyError, TypeError, ValueError):
            continue
        # Clip to the frame: a rect scrolled out of the WebView's viewport maps
        # outside it, and tapping there would hit native chrome instead.
        if x2 <= ox or y2 <= oy or x1 >= fx2 or y1 >= fy2:
            continue
        cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
        if not (ox <= cx < fx2 and oy <= cy < fy2):
            continue
        out.append({
            "class": f"web.{e.get('g') or 'node'}",
            "text": e.get("t") or "",
            "resource-id": "",
            "content-desc": "",
            "bounds": f"[{x1},{y1}][{x2},{y2}]",
            "center": [cx, cy],
            "long-clickable": False,
            "enabled": True,
            "web": True,
            "web_interactive": bool(e.get("i")),
        })
    # Elements the DOM itself calls interactive first; text leaves after, since
    # those are inferred and a wrong one wastes a tap rather than misleading.
    out.sort(key=lambda d: 0 if d["web_interactive"] else 1)
    return out
