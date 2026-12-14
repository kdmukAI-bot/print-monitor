// The 3D print monitor's card: the print's state, its latest picture, and a link to the
// monitor's live page.
//
// The monitor draws its pictures (the composite and the expected view) only while its
// status is asked for with watch=1. The card asks that way only while all of these hold:
// a print is running, the card is on screen in a visible tab, it shows a drawn view, and
// someone has used the page (mouse, keys, touch, or scrolling) in the last idle_minutes.
// Otherwise it asks with watch=0, less often, and while a print runs it shows the
// camera's stills, which the monitor's checks take anyway. A hidden tab, or a card
// scrolled out of sight, asks nothing at all.
"use strict";
window.PrintCard = window.PrintCard || (function () {
  const BASE = "/modules/print-monitor";
  const STATES = { running: "Printing", pause: "Paused", finish: "Finished", failed: "Failed", idle: "Idle" };
  const NAMES = { composite: "Composite", camera: "Camera", synthetic: "Expected" };
  // ms between requests for the status: drawing for someone, paused, no one at the
  // screen, between prints, and while the monitor doesn't answer
  const EVERY = { live: 2000, paused: 5000, away: 15000, idle: 30000, lost: 10000 };
  const GRACE = 2000;  // ms a drawn view must be out of date before the spinner shows
  const cards = new Set();
  let lastUse = Date.now();

  function used() {
    const gap = Date.now() - lastUse;
    lastUse = Date.now();
    for (const card of cards) card.used(gap);
  }
  for (const type of ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll"]) {
    document.addEventListener(type, used, { passive: true, capture: true });
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) lastUse = Date.now();  // coming back to the tab counts as use
    for (const card of cards) card.poll();
  });

  function clock(t) {
    return new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function span(minutes) {
    const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
    return h ? `${h} h ${m} min` : `${m} min`;
  }

  function ago(seconds) {
    if (seconds < 90) return `${Math.max(0, Math.round(seconds))} s ago`;
    if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
    if (seconds < 172800) return `${Math.round(seconds / 3600)} h ago`;
    return `${Math.round(seconds / 86400)} days ago`;
  }

  // Sets an element's words, and hides it without any.
  function show(el, words) {
    if (el.textContent !== words) el.textContent = words;
    el.hidden = !words;
  }

  function start(root) {
    root.dataset.started = "1";
    const view = root.dataset.view || "composite";
    const idle = Number(root.dataset.idleMinutes || 10) * 60000;
    const $ = s => root.querySelector(s);
    const task = $(".pd-print-task"), state = $(".pd-print-state"), time = $(".pd-print-time"),
      problems = $(".pd-print-problems"), empty = $(".pd-print-empty"), spin = $(".pd-print-spin"),
      tag = $(".pd-print-tag");
    let img = $(".pd-print-frame img");
    let status = JSON.parse($(".pd-print-initial").textContent);
    let offset = status.reachable ? status.now * 1000 - Date.now() : 0;  // the monitor's clock less ours
    let timer = null, busy = false, again = false, onScreen = false, lateSince = null;
    let shown = null;  // the picture shown: { kind, n, time, layer }
    let loading = null;  // "kind:n" of the picture being loaded

    function attended() {
      return Date.now() - lastUse < idle;
    }

    function mode() {
      if (!status.reachable) return "lost";
      const p = status.printer.status;
      if (p !== "running" && p !== "pause") return "idle";
      if (!attended()) return "away";
      return p === "pause" ? "paused" : "live";
    }

    async function poll() {
      clearTimeout(timer);
      timer = null;
      if (!root.isConnected) return stop();
      if (document.hidden || !onScreen) return;  // starts again when the card shows
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      const watch = mode() === "live" && view !== "camera";
      try {
        const r = await fetch(`${BASE}/status?watch=${watch ? 1 : 0}`, { cache: "no-store" });
        if (!r.ok) throw new Error(`status ${r.status}`);
        status = await r.json();
      } catch (e) {
        status = { reachable: false, dashboard: false };
      }
      busy = false;
      if (status.reachable) offset = status.now * 1000 - Date.now();
      render();
      if (again) {
        again = false;
        return poll();
      }
      timer = setTimeout(poll, EVERY[mode()]);
    }

    function render() {
      const s = status;
      if (!s.reachable) {
        show(task, "");
        show(state, "");
        show(time, "");
        const b = document.createElement("span");
        b.className = "pd-print-bad";
        b.textContent = s.dashboard === false ? "The dashboard isn't answering"
          : "The print monitor isn't answering";
        problems.replaceChildren(b);
        problems.hidden = false;
        spin.hidden = true;
        show(empty, shown ? "" : "No picture");
        return tick();
      }
      const p = s.printer;
      const active = ["running", "pause", "finish", "failed"].includes(p.status);
      show(task, active && s.task ? s.task : "");
      let words = p.status === null ? "Printer off or not reachable" : (STATES[p.status] || p.status);
      if (p.status === "running" && p.stage !== "printing") words = "Getting ready";
      const parts = [words];
      if (active && p.layer !== null && p.layers) parts.push(`Layer ${p.layer} of ${p.layers}`);
      if (active && p.percent !== null && p.percent !== undefined) parts.push(`${p.percent}%`);
      show(state, parts.join(" · "));
      show(time, p.status === "running" && p.remaining
        ? `About ${span(p.remaining)} left, done around ${clock(s.now + 60 * p.remaining)}` : "");
      wrong(s, active);
      picture();
    }

    // What has gone wrong in this print, if anything, as on the live page: failed parts,
    // parts left out, something out of place, and printer errors. Nothing while all goes
    // as planned.
    function wrong(s, active) {
      const p = s.printer, items = [];  // [red, words]
      if (active) {
        for (const x of s.parts) {
          if (x.state === "failed") items.push([true, `${x.name} failed${p.skipped.includes(x.name) ? ", skipped" : ""}`]);
        }
        for (const name of p.skipped) {
          if (!s.parts.some(x => x.name === name && x.state === "failed")) items.push([false, `${name} skipped`]);
        }
        if (s.out_of_place) items.push([true, "something out of place"]);
      }
      if (p.error) items.push([true, `printer error ${p.error}`]);
      if (p.health) items.push([true, `printer reports ${p.health}`]);
      problems.replaceChildren(...items.flatMap(([red, words], i) => {
        const b = document.createElement("span");
        if (red) b.className = "pd-print-bad";
        b.textContent = i ? words : words[0].toUpperCase() + words.slice(1);
        return i ? [" · ", b] : [b];
      }));
      problems.hidden = !items.length;
    }

    function picture() {
      const m = mode(), pics = status.pictures;
      // The configured view while drawing for someone, and between prints its last
      // picture; the camera's stills while paused or with no one at the screen.
      let kind = m === "live" || m === "idle" ? view : "camera";
      // While the printer gets ready, the drawn views are still the last print's.
      if (m === "live" && status.printer.stage !== "printing") kind = "camera";
      const late = kind !== "camera" && m === "live" && pics[kind].late && status.drawing;
      if (!pics[kind].n || status.why) kind = "camera";  // nothing drawn, or can't draw
      // While the drawn view catches up, show the camera's stills in its place, unless
      // the drawn view is already shown: one left from when the card was last watched
      // could be minutes old.
      if (late && (!shown || shown.kind !== kind) && pics.camera.n) kind = "camera";
      const info = pics[kind];
      if (info.n && !(shown && shown.kind === kind && shown.n === info.n)) load(kind, info);
      if (!late) lateSince = null;
      else if (lateSince === null) lateSince = Date.now();
      spin.hidden = !(late && Date.now() - lateSince >= GRACE);
      let words = "";
      if (!shown && !loading) {
        words = m === "idle" ? "No print running" : (status.why || (late ? "" : "No picture yet"));
      }
      show(empty, words);
      tick();
    }

    // Swaps the picture in once it has loaded, so that it never flickers.
    function load(kind, info) {
      const key = `${kind}:${info.n}`;
      if (loading === key) return;
      loading = key;
      const next = new Image();
      next.alt = img.alt;
      next.onload = () => {
        if (loading !== key || !root.isConnected) return;
        loading = null;
        img.replaceWith(next);
        img = next;
        shown = { kind, n: info.n, time: info.time, layer: info.layer };
        empty.hidden = true;
        tick();
      };
      next.onerror = () => {
        if (loading === key) loading = null;
      };
      next.src = `${BASE}/picture?kind=${kind}&n=${info.n}`;
    }

    // The picture's view, its layer, and how old its still is.
    function tick() {
      if (!shown) return show(tag, "");
      const now = (Date.now() + offset) / 1000, bits = [NAMES[shown.kind]];
      if (shown.layer) bits.push(`Layer ${shown.layer}`);
      if (shown.time) bits.push(ago(now - shown.time));
      show(tag, bits.join(" · "));
    }

    const card = {
      poll,
      // Use of the page after a spell without any brings the drawn view back at once.
      used(gap) {
        if (gap >= idle) poll();
      },
    };
    const sight = new IntersectionObserver(entries => {
      onScreen = entries[entries.length - 1].isIntersecting;
      if (onScreen) poll();
    });
    const ticking = setInterval(() => (root.isConnected ? tick() : stop()), 1000);

    // The card was replaced or removed: let it go.
    function stop() {
      clearTimeout(timer);
      clearInterval(ticking);
      sight.disconnect();
      cards.delete(card);
    }

    cards.add(card);
    sight.observe(root);
    render();
  }

  return { start };
})();
