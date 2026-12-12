"""The 3D print monitor's card: the print's state, its latest picture, and a link to the
monitor's live page.

The monitor draws its pictures (the composite and the expected view) only while someone
watches, that is, while a request for its status came in the last few seconds. The card
asks through this plugin's /status route: with watch=1 only while it shows a drawn
picture to someone at the screen, and with watch=0 (the state alone, nothing drawn)
otherwise. The browser never reaches the monitor itself: the dashboard is served over
HTTPS and the monitor's page over plain HTTP, so the status and the pictures pass through
here, the pictures scaled down for a card.
"""
from __future__ import annotations

import asyncio
import io
import logging
from datetime import datetime

import httpx
from fastapi import Request
from fastapi.responses import JSONResponse, Response
from PIL import Image

from personal_dashboard.core.protocol import RouteSpec
from personal_dashboard.core.result import ModuleResult, Status

KINDS = ("composite", "camera", "synthetic")
# Nothing here may be kept by a browser or by Cloudflare: every answer is of the moment.
NO_STORE = {"Cache-Control": "private, no-store"}
STATUS_TIMEOUT, PICTURE_TIMEOUT = 3.0, 5.0  # s


class Quiet(logging.Filter):
    """Drops the log's line for each of the card's routine requests (one every 2 s while
    someone watches), both the dashboard's access line and httpx's line for the request to
    the monitor. Failures still get through."""

    def __init__(self, monitor_url: str) -> None:
        super().__init__()
        self.monitor_url = monitor_url

    def filter(self, record: logging.LogRecord) -> bool:
        if record.name == "uvicorn.access":
            args = record.args if isinstance(record.args, tuple) else ()
            return not (len(args) >= 5 and str(args[2]).startswith("/modules/print-monitor/")
                        and isinstance(args[4], int) and args[4] < 400)
        message = record.getMessage()
        return not (self.monitor_url in message and ' 200 OK"' in message)


def scaled(jpeg: bytes, width: int, quality: int) -> bytes:
    """The picture at most width pixels wide. The JPEG decoder's own reduced sizes
    (draft) do most of the work: a 1920-pixel composite decodes straight to 960."""
    with Image.open(io.BytesIO(jpeg)) as im:
        if im.width <= width:
            return jpeg
        height = round(im.height * width / im.width)
        im.draft("RGB", (width, height))
        small = im.convert("RGB")
    if small.width > width:
        small = small.resize((width, height), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    small.save(out, "JPEG", quality=quality)
    # The camera's own stills are compressed harder than this: one scaled from 1280
    # pixels can come out larger than it was.
    return out.getvalue() if out.tell() < len(jpeg) else jpeg


class PrintMonitor:
    display_name = "3D Print Monitor"

    def __init__(self, config: dict) -> None:
        self._url = str(config.get("monitor_url", "http://127.0.0.1:8765")).rstrip("/")
        self._link = config.get("link") or self._url + "/"
        view = config.get("view", "composite")
        self._view = view if view in KINDS else "composite"
        self._idle_minutes = float(config.get("idle_minutes", 10))
        self._width = int(config.get("image_width", 960))
        self._quality = int(config.get("image_quality", 80))
        self._client: httpx.AsyncClient | None = None
        # kind: (the picture's number on the monitor, the scaled JPEG), shared by every
        # browser showing the card
        self._pictures: dict[str, tuple[int, bytes]] = {}
        quiet = Quiet(self._url)
        for name in ("uvicorn.access", "httpx"):
            logging.getLogger(name).addFilter(quiet)

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient()
        return self._client

    async def startup(self) -> None:
        return None

    async def shutdown(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def status(self, watch: bool) -> dict:
        """The monitor's status, less its list of messages, which the card doesn't show,
        with reachable added; or only reachable=False if the monitor didn't answer."""
        try:
            r = await self._http().get(f"{self._url}/status",
                                       params=None if watch else {"watch": "0"},
                                       timeout=STATUS_TIMEOUT)
            r.raise_for_status()
            status = r.json()
        except (httpx.HTTPError, ValueError):
            return {"reachable": False}
        status.pop("events", None)
        status["reachable"] = True
        return status

    async def picture(self, kind: str, n: int) -> bytes | None:
        """The monitor's latest picture of a kind, scaled for the card, or None if it has
        none. n is the picture's number from the status the card has: the browsers that
        ask for the same one share a single fetch and scaling."""
        kept = self._pictures.get(kind)
        if kept and kept[0] == n:
            return kept[1]
        try:
            r = await self._http().get(f"{self._url}/{kind}.jpg", timeout=PICTURE_TIMEOUT)
        except httpx.HTTPError:
            return None
        if r.status_code != 200:
            return None
        try:
            jpeg = await asyncio.to_thread(scaled, r.content, self._width, self._quality)
        except OSError:  # not a picture Pillow can read
            return None
        self._pictures[kind] = (n, jpeg)
        return jpeg

    async def update(self) -> ModuleResult:
        """Not scheduled, since the card asks for itself; the dashboard's protocol has
        it."""
        s = await self.status(watch=False)
        if not s["reachable"]:
            return ModuleResult(Status.UNKNOWN, "The print monitor isn't answering",
                                occurred_at=datetime.now())
        p = s["printer"]
        words = {"running": "Printing", "pause": "Paused", "finish": "Finished",
                 "failed": "Failed", "idle": "Idle"}
        state = words.get(p["status"], "Printer not reachable")
        return ModuleResult(Status.OK, f"{state}: {s['task']}" if p["status"] else state,
                            click_url=self._link, occurred_at=datetime.now())

    async def get_data(self) -> dict:
        return {
            "status": await self.status(watch=False),
            "link": self._link,
            "view": self._view,
            "idle_minutes": self._idle_minutes,
        }

    @property
    def routes(self) -> list[RouteSpec]:
        plugin = self

        async def status(request: Request) -> Response:
            watch = request.query_params.get("watch") == "1"
            return JSONResponse(await plugin.status(watch), headers=NO_STORE)

        async def picture(request: Request) -> Response:
            kind = request.query_params.get("kind", "")
            try:
                n = int(request.query_params.get("n", "0"))
            except ValueError:
                n = 0
            jpeg = await plugin.picture(kind, n) if kind in KINDS else None
            if jpeg is None:
                return Response(status_code=404, headers=NO_STORE)
            return Response(jpeg, media_type="image/jpeg", headers=NO_STORE)

        return [
            RouteSpec(path="/status", handler=status),
            RouteSpec(path="/picture", handler=picture),
        ]
