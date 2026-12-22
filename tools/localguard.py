"""Shared by the local review servers under tools/ (stdlib only): refuse requests that do not
come from the server's own page.

The servers bind 127.0.0.1, but any web page open in the same browser can still send requests
to them (a form or fetch to http://127.0.0.1:PORT/ is a "simple" cross-origin request), and a
page on a domain that resolves to 127.0.0.1 (DNS rebinding) could even read the answers. So
every request must:

  - name the server itself in Host: 127.0.0.1:PORT or localhost:PORT (PORT: the port the server
    really listens on). This stops DNS rebinding, where Host carries the attacker's domain.
  - carry no Origin, or the server's own (http://127.0.0.1:PORT or http://localhost:PORT).
  - not be marked Sec-Fetch-Site: cross-site / same-site, except a plain top-level navigation
    (opening the page from a link), which lets the other site read nothing; every GET of
    these servers only reads.
  - for anything but GET/HEAD: send Content-Type application/json, which a page on another
    origin cannot send without a CORS preflight (and these servers answer no preflight).

Use GuardedHandler instead of BaseHTTPRequestHandler; a refused request gets a 403 and the
handler's do_* method is never called.
"""
from __future__ import annotations

import unicodedata
from http.server import BaseHTTPRequestHandler

READ_METHODS = ("GET", "HEAD")
LINE_BREAKS = {"\u0085", " ", " "}   # line breaks that are not control characters (Cc)


def refusal(handler: BaseHTTPRequestHandler) -> str | None:
    """Why this request is refused, or None if it may go on."""
    port = handler.server.server_address[1]
    hosts = handler.headers.get_all("Host") or []
    if len(hosts) != 1 or hosts[0].strip().lower() not in (f"127.0.0.1:{port}", f"localhost:{port}"):
        return f"Host must be 127.0.0.1:{port} or localhost:{port}; open http://127.0.0.1:{port}/"
    origins = handler.headers.get_all("Origin") or []
    if len(origins) > 1 or (origins and origins[0].strip().lower() not in
                            (f"http://127.0.0.1:{port}", f"http://localhost:{port}")):
        return "requests from other web pages are not accepted"
    site = (handler.headers.get("Sec-Fetch-Site") or "").strip().lower()
    if site and site not in ("same-origin", "none"):
        navigation = (handler.command in READ_METHODS
                      and (handler.headers.get("Sec-Fetch-Mode") or "").lower() == "navigate"
                      and (handler.headers.get("Sec-Fetch-Dest") or "document").lower() == "document")
        if not navigation:
            return "requests from other web pages are not accepted"
    if handler.command not in READ_METHODS:
        ctype = (handler.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            return "Content-Type must be application/json"
        try:
            if int(handler.headers.get("Content-Length", "0")) < 0:
                raise ValueError
        except ValueError:
            return "bad Content-Length"
    return None


class GuardedHandler(BaseHTTPRequestHandler):
    def parse_request(self) -> bool:
        if not super().parse_request():
            return False
        why = refusal(self)
        if why:
            self.close_connection = True   # the body (if any) is not read
            self.send_error(403, why)
            return False
        return True


def has_control(s: str, allow: str = "") -> bool:
    """True if `s` holds a control character (or another line break) not listed in `allow`."""
    return any((unicodedata.category(c) == "Cc" or c in LINE_BREAKS) and c not in allow for c in s)


def single_line(s: str) -> bool:
    """A value that may end up in one line of a file (a chart header, a file name): no control
    characters or line breaks at all, tabs included."""
    return isinstance(s, str) and not has_control(s)


def note_text(s: str) -> bool:
    """Free text that is only stored (a note): line breaks and tabs are fine, other control characters not."""
    return isinstance(s, str) and not has_control(s, "\n\r\t")
