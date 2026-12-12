# pd-print-monitor

3D print monitor plugin for [personal-dashboard](https://github.com/kdmukAI-bot/personal-dashboard):
a card with the print's state, its latest picture, and a link to the live page of
[3d-print-monitor](https://github.com/kdmukAI-bot/3d-print-monitor).

## What the card shows

- The job's name, the printer's state, layer, and percent done, and the time left.
- A red line only when something has gone wrong: a failed part, something out of place,
  or a printer error. A part skipped from the printer's screen is listed there too, in
  plain text.
- The latest picture. While someone is at the screen during a print, the monitor's
  composite (or the view set in `view`); otherwise the camera's stills. Between prints,
  the last print's final picture. A tag in its corner names the view and says how old
  its still is.
- The title and the picture link to the monitor's live page.

## Drawn only while someone watches

The monitor draws its composite and expected view only while its status is asked for,
and while it draws, it keeps about 1.3 cores of a Ryzen 5 5600X busy. So the card asks
for the drawing only while all of these hold:

- a print is running (not paused),
- the dashboard's tab is visible and the card is on screen,
- the card shows a drawn view (`view` isn't `"camera"`),
- and someone has used the dashboard (mouse, keys, touch, or scrolling) in the last
  `idle_minutes`.

Otherwise it asks for the status with `watch=0`, which doesn't start the drawing, every
15 to 30 seconds, and during a print shows the camera's stills, which the monitor's
checks take anyway. A hidden tab, or a card scrolled out of sight, asks for nothing. Any
use of the page brings the drawn view back at once. The monitor stops drawing about 5
seconds after the last request that asked for it.

## How it reaches the monitor

The dashboard is served over HTTPS and the monitor's page over plain HTTP, so a browser
can't fetch from the monitor directly. The dashboard does it instead, from `monitor_url`,
through two routes:

| Route | What it does |
|---|---|
| `/modules/print-monitor/status?watch=1` | The monitor's status. `watch=1` asks for the drawing; anything else passes `watch=0`. |
| `/modules/print-monitor/picture?kind=composite&n=12` | The monitor's latest picture of a kind (`composite`, `camera`, or `synthetic`), scaled to `image_width`. `n` is the picture's number from the status: browsers asking for the same one share a single fetch. |

Both are sent with `Cache-Control: private, no-store`, so neither a browser nor a proxy
keeps them. The card's links go to `link`, the address your browser reaches the live
page by.

The `watch=0` status needs a 3d-print-monitor that knows it. An older one counts every
status request as watching, so the card's slow requests would start the drawing for a few
seconds each.

## Install

```sh
# from inside the dashboard venv
pip install -e ~/dev/tools/personal-dashboard-modules/print-monitor
cp config.toml.example config.toml   # set link to the live page's address
systemctl --user restart personal-dashboard
```

## Config

See [`config.toml.example`](config.toml.example): the monitor's address, the link, the
view, the minutes before the card counts no one as watching, and the pictures' size.

## Files

| File | What it is |
|---|---|
| `pd_print_monitor/library.py` | The plugin: the status and picture routes, and the scaling. |
| `templates/print-monitor/widget.html` | The card's markup, with the status it starts with. |
| `static/card.js` | The card: when it asks for what, and what it shows. |
| `static/style.css` | The card's layout. |
