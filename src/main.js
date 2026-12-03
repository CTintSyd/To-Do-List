/* Chris's To Do — offline-first web app.
   Data lives in Firestore under users/<uid>/{groups,lists,tasks}; Firestore's persistent
   cache keeps a full copy on the device so everything works without signal, and queued
   writes upload when the connection returns. */
import { initializeApp } from "firebase/app";
import { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, onAuthStateChanged,
         signInWithEmailAndPassword, signOut, sendPasswordResetEmail } from "firebase/auth";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc,
         setDoc, deleteDoc, onSnapshot, writeBatch } from "firebase/firestore";

const $ = s => document.querySelector(s);
const CFG = window.FIREBASE_CONFIG || {};
const configured = !!(CFG.apiKey && CFG.projectId);

/* ---------- state ---------- */
let pasteOpen = null;
let groupsData = [], lists = [], tasks = [], view = { kind: "open" }, collapsed = {}, expanded = {}, editing = false;
let store = null, fs = null, auth = null, base = null, unsubs = [];
let loaded = { groups: false, lists: false, tasks: false }, pending = { groups: false, lists: false, tasks: false };
let digestToken = null, lastDigest = "", digestTimer = null, userEmail = "";
try { collapsed = JSON.parse(localStorage.getItem("todo.collapsed") || "{}") } catch (e) {}
try { const v = JSON.parse(localStorage.getItem("todo.view") || "null"); if (v) view = v } catch (e) {}
let hideDone = false; try { hideDone = localStorage.getItem("todo.hideDone") === "1" } catch (e) {}
const remember = () => { try { localStorage.setItem("todo.hideDone", hideDone ? "1" : "0"); localStorage.setItem("todo.view", JSON.stringify(view)); localStorage.setItem("todo.collapsed", JSON.stringify(collapsed)) } catch (e) {} };

/* ---------- helpers ---------- */
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10) };
const fmtDate = s => { if (!s) return ""; const d = new Date(s + "T00:00"); return d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: d.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined }) };
/* exact gap to (or since) a due date: "5 days", "1 week, 3 days", "2 months, 1 week, 2 days" — months are calendar months */
function relDue(s) {
  const due = new Date(s + "T00:00"), now = new Date(); now.setHours(0, 0, 0, 0);
  const sign = Math.sign(due - now); if (!sign) return "";
  const from = sign > 0 ? now : due, to = sign > 0 ? due : now;
  let months = 0;
  while (true) { const next = new Date(from.getFullYear(), from.getMonth() + months + 1, from.getDate()); if (next.getDate() !== from.getDate()) next.setDate(0); if (next <= to) months++; else break }
  const anchor = new Date(from.getFullYear(), from.getMonth() + months, from.getDate()); if (months && anchor.getDate() !== from.getDate()) anchor.setDate(0);
  const rest = Math.round((to - anchor) / 864e5), weeks = Math.floor(rest / 7), days = rest % 7;
  const part = (v, u) => v ? `${v} ${u}${v === 1 ? "" : "s"}` : "";
  const txt = [part(months, "month"), part(weeks, "week"), part(days, "day")].filter(Boolean).join(", ");
  return sign < 0 ? txt + " ago" : txt;
}
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const randomHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, "0")).join("");
function strip(o) { const c = {}; for (const k in o) if (k !== "id" && o[k] !== undefined) c[k] = o[k]; return c }
function upsert(arr, o) { const i = arr.findIndex(x => x.id === o.id); if (i >= 0) arr[i] = o; else arr.push(o) }

/* ---------- data layer ----------
   Firestore applies a write to the on-device cache immediately and resolves the promise only
   once the server confirms, which never happens offline. So writes are fire-and-forget:
   the UI updates straight away and errors surface as a toast. */
function w(p) { p.catch(e => { console.error(e); toast(e && e.code === "permission-denied" ? "Not allowed to save. Try signing out and in again." : "Couldn't save that change.") }); return Promise.resolve() }
const ref = (col, id) => doc(fs, base, col, id);
function putList(l) { upsert(lists, l); return w(setDoc(ref("lists", l.id), strip(l))) }
function putTask(t) { upsert(tasks, t); return w(setDoc(ref("tasks", t.id), strip(t))) }
function putGroup(g) { upsert(groupsData, g); return w(setDoc(ref("groups", g.id), strip(g))) }
function delTask(id) { tasks = tasks.filter(t => t.id !== id); return w(deleteDoc(ref("tasks", id))) }
function delList(id) { lists = lists.filter(l => l.id !== id); return w(deleteDoc(ref("lists", id))) }
function delGroup(id) { groupsData = groupsData.filter(g => g.id !== id); return w(deleteDoc(ref("groups", id))) }
async function safe(p) { try { await p } catch (e) { toast("Couldn't save that change.") } }

/* ---------- render ---------- */
const inDue = t => !t.done && !!(t.due || t.nudge);
function openCount(listId) { return tasks.filter(t => t.listId === listId && !t.done).length }
function sortedLists(group) { return lists.filter(l => l.group === group).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name)) }
/* categories: real docs, plus a fallback for any list pointing at a category that doesn't exist */
function groups() {
  const g = [...groupsData].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
  lists.forEach(l => { if (!g.some(x => x.id === l.group)) g.push({ id: l.group, name: l.group || "Uncategorised", emoji: "•", order: 999, ghost: true }) });
  return g;
}
function groupName(id) { const g = groups().find(x => x.id === id); return g ? g.name : "" }
function currentList() { return view.kind === "list" ? lists.find(l => l.id === view.id) : null }

function renderRail() {
  const allOpen = tasks.filter(t => !t.done).length;
  const dueSoon = tasks.filter(inDue).length;
  const G = groups();
  document.body.classList.toggle("editing", editing);
  let h = `<div class="rail-top">${editing ? `<span class="rail-title">Edit lists</span><button class="ghost on" data-edit="off">Done</button>` : `<button class="ghost" data-edit="on">Edit lists</button>`}</div>`;
  if (!editing) {
    h += `<button class="view-btn" data-view="open" aria-current="${view.kind === "open"}"><span class="ico">☰</span><span class="name" style="flex:1">All open</span><span class="count">${allOpen || ""}</span><span class="go" aria-hidden="true">›</span></button>
    <button class="view-btn" data-view="due" aria-current="${view.kind === "due"}"><span class="ico">⏰</span><span class="name" style="flex:1">Reminders &amp; Due Tasks</span><span class="count">${dueSoon || ""}</span><span class="go" aria-hidden="true">›</span></button>`;
  } else {
    h += `<p class="hint">Change icons and names, move lists with the arrows or the category menu. Changes save as you go.</p>`;
  }
  G.forEach((g, gi) => {
    const c = !editing && !!collapsed[g.id], L = sortedLists(g.id);
    if (!editing) {
      h += `<div class="group" data-collapsed="${c}"><button class="group-head" data-group="${esc(g.id)}" aria-expanded="${!c}"><span>${esc(g.emoji || "•")}</span>${esc(g.name)}<span class="chev">▾</span></button><div class="group-lists">`;
      for (const l of L) {
        const n = openCount(l.id);
        h += `<button class="list-btn" data-list="${esc(l.id)}" aria-current="${view.kind === "list" && view.id === l.id}"><span class="ico">${esc(l.emoji || "•")}</span><span class="name">${esc(l.name)}</span><span class="count">${n || ""}</span><span class="go" aria-hidden="true">›</span></button>`
      }
      h += `<form class="add-list" data-group="${esc(g.id)}"><input id="newlist-${esc(g.id)}" placeholder="+ New list" aria-label="New list in ${esc(g.name)}" maxlength="60" enterkeyhint="done"></form></div></div>`;
    } else {
      h += `<div class="group edit-group" data-gid="${esc(g.id)}">
        <div class="edit-row cat">
          <input class="emo" id="gemo-${esc(g.id)}" data-gedit="emoji" value="${esc(g.emoji || "")}" maxlength="8" aria-label="Category icon">
          <input class="nm" id="gname-${esc(g.id)}" data-gedit="name" value="${esc(g.name)}" maxlength="40" aria-label="Category name">
          <span class="arrows"><button class="icon-btn" data-gmove="-1" ${gi === 0 ? "disabled" : ""} aria-label="Move category up">▲</button><button class="icon-btn" data-gmove="1" ${gi === G.length - 1 ? "disabled" : ""} aria-label="Move category down">▼</button></span>
          <button class="icon-btn danger" data-gdel aria-label="Delete category">✕</button>
        </div>`;
      L.forEach(l => {
        h += `<div class="edit-row lst" data-lid="${esc(l.id)}">
          <input class="emo" id="lemo-${esc(l.id)}" data-ledit="emoji" value="${esc(l.emoji || "")}" maxlength="8" aria-label="List icon">
          <input class="nm" id="lname-${esc(l.id)}" data-ledit="name" value="${esc(l.name)}" maxlength="60" aria-label="List name">
          <span class="arrows"><button class="icon-btn" data-lmove="-1" aria-label="Move list up">▲</button><button class="icon-btn" data-lmove="1" aria-label="Move list down">▼</button></span>
          <select id="lgrp-${esc(l.id)}" data-ledit="group" aria-label="Move to category">${G.map(x => `<option value="${esc(x.id)}"${x.id === l.group ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select>
        </div>`
      });
      if (!L.length) h += `<div class="hint" style="padding-left:12px">No lists. Use ▼ on a list above to move one here, or delete this category.</div>`;
      h += `</div>`;
    }
  });
  if (editing) h += `<form class="add-cat" id="addcat"><input id="newcat-emo" class="emo" placeholder="📁" maxlength="8" aria-label="New category icon"><input id="newcat" placeholder="New category name" maxlength="40" aria-label="New category name"><button class="primary small" type="submit">Add</button></form>`;
  $("#rail").innerHTML = h;
}

/* at-a-glance context under a task: what's left to do, then the start of the notes */
function preview(t) {
  const left = (t.subtasks || []).filter(s => !s.done), notes = (t.notes || "").trim().replace(/\s*\n+\s*/g, " · ");
  if (!left.length && !notes) return "";
  let h = `<div class="peek">`;
  if (left.length && !t.done) {
    const shown = left.slice(0, 3).map(s => `<span class="todo-item">${esc(s.title)}</span>`).join("");
    h += `<div class="peek-subs"><span class="peek-label">To do:</span>${shown}${left.length > 3 ? `<span class="more">+${left.length - 3} more</span>` : ""}</div>`;
  }
  if (notes) h += `<div class="peek-notes">📝 ${esc(notes)}</div>`;
  return h + `</div>`;
}
const CHECK = `<svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 6.5l2.5 2.5L10 3.5" fill="none" stroke="var(--panel)" stroke-width="2" stroke-linecap="round"/></svg>`;
function taskRow(t, showList) {
  const l = lists.find(x => x.id === t.listId);
  const overdue = !t.done && t.due && t.due < today();
  const isToday = !t.done && t.due === today();
  const subs = t.subtasks || [], sd = subs.filter(s => s.done).length, open = !!expanded[t.id];
  const dueLabel = overdue ? "Overdue " + fmtDate(t.due) : isToday ? "Today" : t.due ? "Due " + fmtDate(t.due) : "";
  const rel = t.due && !isToday ? relDue(t.due) : "";
  return `<li class="task${t.done ? " done" : ""}" data-id="${esc(t.id)}">
    <button class="check" data-act="toggle" aria-label="${t.done ? "Mark not done" : "Mark done"}">${CHECK}</button>
    <div class="t-main">
      <input class="t-title" id="title-${esc(t.id)}" value="${esc(t.title)}" aria-label="Task" data-act="rename" enterkeyhint="done">
      <div class="meta">
        ${showList && l ? `<span>${esc(l.emoji || "")} ${esc(l.name)}</span>` : ""}
        ${dueLabel ? `<span class="${overdue ? "overdue" : ""}"><span class="due">${dueLabel}</span>${rel ? ` (${rel})` : ""}</span>` : ""}
        ${subs.length ? `<span class="chip"><span class="progress"><i style="width:${Math.round(sd / subs.length * 100)}%"></i></span>${sd}/${subs.length}</span>` : ""}
        ${t.nudge && !t.done ? `<span class="chip">🔔 Remind me</span>` : ""}
      </div>
      ${!open ? preview(t) : ""}
    </div>
    <div class="row-actions"><button class="expand" data-act="expand" aria-expanded="${open}" aria-label="Show details">${open ? "Close" : "Details"}</button></div>
    ${open ? `<div class="details">
      <div><h4>Reminder</h4><div class="due-row">
        <label class="nudge"><input type="checkbox" id="nudge-${esc(t.id)}" data-act="nudge" ${t.nudge ? "checked" : ""}> Remind me but no due date</label>
      </div></div>
      <div><h4>Due date</h4><div class="due-row"><input type="date" id="due-${esc(t.id)}" data-act="due" value="${esc(t.due || "")}" aria-label="Due date">${t.due ? `<button class="icon-btn" data-act="clear-due">Clear</button>` : ""}</div></div>
      <div><h4>Sub-tasks${subs.length ? ` · ${sd} of ${subs.length} done` : ""}</h4>
        <ul class="subs">${subs.map(s => `<li class="sub${s.done ? " done" : ""}" data-sub="${esc(s.id)}">
          <button class="check" data-act="sub-toggle" aria-label="${s.done ? "Mark not done" : "Mark done"}">${CHECK}</button>
          <input class="s-title" id="sub-${esc(s.id)}" data-act="sub-rename" value="${esc(s.title)}" aria-label="Sub-task" enterkeyhint="done">
          <button class="icon-btn danger" data-act="sub-delete" aria-label="Delete sub-task">✕</button></li>`).join("")}</ul>
        <form class="add-sub" data-act="sub-add"><input id="newsub-${esc(t.id)}" placeholder="+ Add a sub-task" aria-label="New sub-task" maxlength="200" autocomplete="off" enterkeyhint="enter"></form>
      </div>
      <div><h4>Notes</h4><textarea class="notes" id="notes-${esc(t.id)}" data-act="notes" placeholder="Add notes, links, booking refs…" aria-label="Notes">${esc(t.notes || "")}</textarea></div>
      <div><button class="icon-btn danger" data-act="delete">Delete task</button></div>
    </div>` : ""}
  </li>`;
}

function renderSheet() {
  const l = currentList();
  const ready = loaded.lists && loaded.groups && loaded.tasks;
  if (view.kind === "list" && !l) { if (lists.length) { view = { kind: "open" } } else if (!ready) { $("#sheet").innerHTML = `<div class="empty"><strong>Loading…</strong></div>`; return } else { view = { kind: "open" } } }
  let title, crumb, items, showList;
  if (view.kind === "open" || view.kind === "home") { title = "All open"; crumb = "Every list"; items = tasks.filter(t => !t.done); showList = true }
  else if (view.kind === "due") { title = "Reminders & Due Tasks"; crumb = "Due dates and reminders"; items = tasks.filter(inDue); showList = true }
  else { title = `${l.emoji || ""} ${l.name}`; crumb = groupName(l.group); items = tasks.filter(t => t.listId === l.id); showList = false }
  const sortFn = (a, b) => (a.due || "9999").localeCompare(b.due || "9999") || (a.created || 0) - (b.created || 0);
  const open = items.filter(t => !t.done).sort(sortFn), done = items.filter(t => t.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  const listOpts = groups().map(g => `<optgroup label="${esc(g.name)}">${sortedLists(g.id).map(x => `<option value="${esc(x.id)}">${esc(x.emoji || "")} ${esc(x.name)}</option>`).join("")}</optgroup>`).join("");
  let h = `<button class="back" data-back aria-label="Back to all lists">‹ Lists</button><div class="crumb">${esc(crumb)}</div><div class="sheet-head"><h2>${esc(title)}</h2>
    ${l ? `<div class="list-tools">${/shopping|grocer/i.test(l.name) ? `<button class="ghost" data-act="paste-groceries" title="Add items sent from the Calendar shopping list">📋 Paste groceries</button>` : ""}<button class="ghost" data-act="rename-list">Rename</button><button class="ghost" data-act="delete-list">Delete list</button></div>` : ""}</div>`;
  if (lists.length) h += `
    <form class="add" id="addform">
      <input type="text" id="newtask" placeholder="Add a task" aria-label="New task" maxlength="200" autocomplete="off" enterkeyhint="done">
      ${l ? "" : `<select id="newtask-list" aria-label="List">${listOpts}</select>`}
      <input type="date" id="newtask-due" aria-label="Due date">
      <button class="primary" type="submit">Add</button>
    </form>
    ${l && pasteOpen === l.id ? `<form class="paste" id="pasteform"><label for="pastebox">Paste the list copied from the Calendar (one item per line)</label><textarea id="pastebox" rows="6" placeholder="750g chicken&#10;600ml coconut milk&#10;…"></textarea><div class="paste-row"><button class="primary small" type="submit">Add to Groceries</button><button class="ghost" type="button" data-act="paste-cancel">Cancel</button></div></form>` : ""}`;
  if (!lists.length) {
    h += ready
      ? `<div class="empty welcome"><strong>Welcome to your To Do app</strong>Bring your tasks across from the old page, or start fresh with the default lists.
          <div class="paste-row"><button class="primary small" data-act="import">Import backup file</button><button class="ghost" data-act="seed">Start with default lists</button></div></div>`
      : `<div class="empty"><strong>Loading your lists…</strong></div>`;
  } else if (!items.length) {
    h += `<div class="empty"><strong>Nothing here yet</strong>${view.kind === "due" ? "Tasks with a due date or “Remind me but no due date” ticked show up here." : "Type a task above and press Add."}</div>`;
  } else if (view.kind === "due") {
    const td = today(), sec = [
      ["Overdue", open.filter(t => t.due && t.due < td)],
      ["Today", open.filter(t => t.due === td)],
      ["Upcoming", open.filter(t => t.due && t.due > td)],
      ["Reminders · no due date", open.filter(t => !t.due)]];
    for (const [name, arr] of sec) if (arr.length) h += `<div class="section-label">${name} · ${arr.length}</div><ul class="tasks">${arr.map(t => taskRow(t, true)).join("")}</ul>`;
  } else {
    h += `<ul class="tasks">${open.map(t => taskRow(t, showList)).join("")}</ul>`;
    if (done.length) h += `<div class="section-label done-label">Completed · ${done.length}<button type="button" class="ghost" data-act="toggle-done" aria-expanded="${!hideDone}">${hideDone ? "Show" : "Hide"}</button></div>${hideDone ? "" : `<ul class="tasks">${done.map(t => taskRow(t, showList)).join("")}</ul>`}`;
  }
  $("#sheet").innerHTML = h;
  const sel = $("#newtask-list"); if (sel && view.lastList && lists.some(x => x.id === view.lastList)) sel.value = view.lastList;
}

function render() {
  if (!store) return;
  const a = document.activeElement, aid = a && a.id, pos = a && a.selectionStart;
  const typing = a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && a.type === "text")) ? a.value : null;
  document.body.classList.toggle("home", view.kind === "home" && lists.length > 0);
  renderRail(); renderSheet();
  if (aid) { const e = document.getElementById(aid); if (e) { if (typing != null) e.value = typing; e.focus({ preventScroll: true }); try { if (pos != null) e.setSelectionRange(pos, pos) } catch (_) {} } }
}

/* ---------- sync status ---------- */
function setStatus() {
  const el = $("#sync"); if (!el) return;
  const off = !navigator.onLine, pend = pending.tasks || pending.lists || pending.groups;
  el.textContent = off ? (pend ? "Offline · saved on this device" : "Offline") : pend ? "Syncing…" : "Synced";
  el.dataset.state = off ? "off" : pend ? "pending" : "ok";
}
addEventListener("online", setStatus); addEventListener("offline", setStatus);

/* ---------- toast with undo ---------- */
let toastTimer;
function toast(msg, undo) {
  const t = $("#toast"); t.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button id="undo">Undo</button>' : ""}`; t.hidden = false;
  if (undo) $("#undo").onclick = () => { t.hidden = true; undo() };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 5000);
}

/* ---------- events ---------- */
/* write a new order for a set of items, only touching the ones that changed */
async function reorder(items, put) {
  const changed = []; items.forEach((x, i) => { if (x.order !== i) { x.order = i; changed.push(x) } });
  render(); for (const x of changed) await safe(put({ ...x }));
}
function moveList(l, toGroup, index) {
  const fromGroup = l.group;
  const src = sortedLists(fromGroup).filter(x => x.id !== l.id);
  const dst = toGroup === fromGroup ? src : sortedLists(toGroup);
  l.group = toGroup; dst.splice(Math.max(0, Math.min(index, dst.length)), 0, l);
  (async () => {
    if (toGroup !== fromGroup) { await reorder(src, putList); collapsed[toGroup] = false; }
    const before = l.order; await reorder(dst, putList);
    if (toGroup !== fromGroup && l.order === before) await safe(putList({ ...l }));
  })();
}
const isPhone = () => matchMedia("(max-width:720px)").matches;
document.addEventListener("click", e => {
  if (e.target.closest("[data-back]")) { view = { kind: "home", lastList: view.lastList }; remember(); render(); window.scrollTo(0, 0); return }
  if (e.target.closest("[data-settings]")) { openSettings(); return }
  const ed = e.target.closest("[data-edit]"); if (!ed) return;
  editing = ed.dataset.edit === "on"; render();
  if (editing && isPhone()) $("#rail").scrollIntoView({ block: "start" });
});
$("#rail").addEventListener("click", e => {
  if (editing) {
    const G = groups();
    const gm = e.target.closest("[data-gmove]");
    if (gm) {
      const gid = gm.closest("[data-gid]").dataset.gid, i = G.findIndex(g => g.id === gid), j = i + Number(gm.dataset.gmove);
      if (j < 0 || j >= G.length) return; [G[i], G[j]] = [G[j], G[i]];
      reorder(G.filter(g => !g.ghost), putGroup); return
    }
    const gd = e.target.closest("[data-gdel]");
    if (gd) {
      const gid = gd.closest("[data-gid]").dataset.gid, g = G.find(x => x.id === gid), n = sortedLists(gid).length;
      if (n) { toast(`Move or delete the ${n} list${n > 1 ? "s" : ""} in “${g.name}” first.`); return }
      if (g.ghost) return;
      if (gd.dataset.armed !== "1") { gd.dataset.armed = "1"; gd.textContent = "Delete?"; setTimeout(() => { if (gd.isConnected) { gd.dataset.armed = ""; gd.textContent = "✕" } }, 4000); return }
      const snap = { ...g }; delGroup(gid); render();
      toast(`Deleted “${snap.name}”`, () => { putGroup(snap); render() }); return
    }
    const lm = e.target.closest("[data-lmove]");
    if (lm) {
      const l = lists.find(x => x.id === lm.closest("[data-lid]").dataset.lid); if (!l) return;
      const d = Number(lm.dataset.lmove), L = sortedLists(l.group), i = L.findIndex(x => x.id === l.id), gi = G.findIndex(g => g.id === l.group);
      if (i + d >= 0 && i + d < L.length) { moveList(l, l.group, i + d) }
      else if (d < 0 && gi > 0) { moveList(l, G[gi - 1].id, 9999) }
      else if (d > 0 && gi < G.length - 1) { moveList(l, G[gi + 1].id, 0) }
      const again = document.querySelector(`[data-lid="${CSS.escape(l.id)}"] [data-lmove="${d}"]`); if (again) again.focus();
      return
    }
    return;
  }
  const v = e.target.closest("[data-view]"), lb = e.target.closest("[data-list]"), gh = e.target.closest(".group-head");
  if (v) { view = { kind: v.dataset.view, lastList: view.lastList } }
  else if (lb) { view = { kind: "list", id: lb.dataset.list, lastList: view.lastList } }
  else if (gh) { const g = gh.dataset.group; collapsed[g] = !collapsed[g]; remember(); render(); return }
  else return;
  remember(); render(); if (isPhone()) window.scrollTo(0, 0);
});
$("#rail").addEventListener("change", e => {
  const el = e.target;
  if (el.dataset.gedit) {
    const g = groupsData.find(x => x.id === el.closest("[data-gid]").dataset.gid); if (!g) return;
    const v = el.value.trim(); if (el.dataset.gedit === "name" && !v) { el.value = g.name; return }
    if (v !== (g[el.dataset.gedit] || "")) { g[el.dataset.gedit] = v; render(); putGroup({ ...g }) }
  }
  if (el.dataset.ledit) {
    const l = lists.find(x => x.id === el.closest("[data-lid]").dataset.lid); if (!l) return;
    if (el.dataset.ledit === "group") { if (el.value !== l.group) moveList(l, el.value, 9999); return }
    const v = el.value.trim(); if (el.dataset.ledit === "name" && !v) { el.value = l.name; return }
    if (v !== (l[el.dataset.ledit] || "")) { l[el.dataset.ledit] = v; render(); putList({ ...l }) }
  }
});
$("#rail").addEventListener("keydown", e => { if (e.key === "Enter" && (e.target.dataset.gedit || e.target.dataset.ledit) && e.target.tagName === "INPUT") { e.preventDefault(); e.target.blur() } });
$("#rail").addEventListener("submit", e => {
  e.preventDefault();
  if (e.target.id === "addcat") {
    const n = $("#newcat").value.trim(); if (!n) return;
    const g = { id: uid(), name: n, emoji: $("#newcat-emo").value.trim() || "📁", order: groupsData.length ? Math.max(...groupsData.map(x => x.order || 0)) + 1 : 0 };
    $("#newcat").value = ""; $("#newcat-emo").value = ""; putGroup(g); render(); $("#newcat").focus(); return
  }
  const f = e.target.closest(".add-list"); const inp = f.querySelector("input"); const name = inp.value.trim(); if (!name) return;
  const g = f.dataset.group; const order = Math.max(0, ...sortedLists(g).map(x => x.order || 0)) + 1;
  const l = { id: uid(), name, group: g, emoji: "•", order }; inp.value = "";
  view = { kind: "list", id: l.id }; remember(); putList(l); render();
});

/* ---------- groceries handed over from the Calendar shopping list ---------- */
function parseGroceries(txt) {
  return String(txt || "").split(/\r?\n/).map(s => s.replace(/^\s*(?:[-*•]|\[\s?\]|☐|\d+[.)])\s*/, "").trim())
    .filter(s => s && !/^🛒/.test(s) && !/^(groceries|shopping list)\b.*:?$/i.test(s) && s.length <= 200);
}
function addGroceries(l, txt) {
  const items = parseGroceries(txt); if (!items.length) { toast("Nothing to add. Paste the list copied from the Calendar."); return }
  let t = tasks.find(x => x.listId === l.id && !x.done && /^\s*(🛒\s*)?groceries\b/i.test(x.title));
  const isNew = !t; if (isNew) t = { id: uid(), title: "Groceries", listId: l.id, done: false, due: "", created: Date.now(), subtasks: [] };
  const subs = (t.subtasks || []).map(s => ({ ...s })), have = new Set(subs.filter(s => !s.done).map(s => s.title.toLowerCase()));
  let added = 0; for (const it of items) { if (have.has(it.toLowerCase())) continue; subs.push({ id: uid(), title: it, done: false }); have.add(it.toLowerCase()); added++ }
  const n = { ...t, subtasks: subs }; expanded[n.id] = true; pasteOpen = null; putTask(n); render();
  const skipped = items.length - added;
  toast(`${added} item${added === 1 ? "" : "s"} added to ${isNew ? "a new " : ""}“${n.title}”${skipped ? ` · ${skipped} already on it` : ""}`);
}
$("#sheet").addEventListener("submit", e => {
  e.preventDefault();
  if (e.target.id === "pasteform") { const l = currentList(); if (l) addGroceries(l, $("#pastebox").value); return }
  if (e.target.dataset.act === "sub-add") {
    const row = e.target.closest("li.task"), t = tasks.find(x => x.id === row.dataset.id), inp = e.target.querySelector("input"), v = inp.value.trim();
    if (!t || !v) return; inp.value = "";
    putTask({ ...t, subtasks: [...(t.subtasks || []), { id: uid(), title: v, done: false }] }); render();
    const again = document.getElementById("newsub-" + t.id); if (again) again.focus(); return;
  }
  const title = $("#newtask").value.trim(); if (!title) return;
  const l = currentList(); const listId = l ? l.id : ($("#newtask-list") || {}).value; if (!listId) return;
  const t = { id: uid(), title, listId, done: false, due: $("#newtask-due").value || "", created: Date.now() };
  if (!l) { view.lastList = listId; remember() }
  $("#newtask").value = ""; $("#newtask-due").value = "";
  putTask(t); render(); $("#newtask").focus();
});
$("#sheet").addEventListener("click", e => {
  const b = e.target.closest("[data-act]"); if (!b) return; const act = b.dataset.act;
  if (act === "import") { $("#importfile").click(); return }
  if (act === "seed") { seedDefaults(); return }
  if (act === "toggle-done") { hideDone = !hideDone; remember(); render(); return }
  if (act === "rename-list") {
    const h = $(".sheet-head h2"); const l = currentList(); h.innerHTML = `<input id="listname" value="${esc(l.name)}" style="font:inherit;border:0;border-bottom:2px solid var(--accent);background:none;width:100%;max-width:340px">`; const i = $("#listname"); i.focus(); i.select();
    const done = () => { const n = i.value.trim(); if (n && n !== l.name) { putList({ ...l, name: n }) } render() };
    i.addEventListener("keydown", k => { if (k.key === "Enter") i.blur(); if (k.key === "Escape") { i.value = l.name; i.blur() } }); i.addEventListener("blur", done, { once: true }); return
  }
  if (act === "paste-groceries") {
    const l = currentList(); if (!l) return;
    const open = () => { pasteOpen = l.id; render(); const bx = $("#pastebox"); if (bx) bx.focus() };
    if (navigator.clipboard && navigator.clipboard.readText) { navigator.clipboard.readText().then(txt => { if (parseGroceries(txt).length) addGroceries(l, txt); else open() }).catch(open) } else open();
    return
  }
  if (act === "paste-cancel") { pasteOpen = null; render(); return }
  if (act === "delete-list") {
    const l = currentList(); const ts = tasks.filter(t => t.listId === l.id);
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = ts.length ? `Delete list and ${ts.length} task${ts.length > 1 ? "s" : ""}?` : "Confirm delete"; b.style.color = "var(--warn)"; setTimeout(() => { if (b.isConnected) { b.dataset.armed = ""; b.textContent = "Delete list"; b.style.color = "" } }, 4000); return }
    view = { kind: isPhone() ? "home" : "open" }; remember(); const snapL = { ...l }, snapT = ts.map(t => ({ ...t }));
    for (const t of ts) delTask(t.id); delList(l.id); render();
    toast(`Deleted “${snapL.name}”`, () => { putList(snapL); for (const t of snapT) putTask(t); render() });
    return
  }
  const row = b.closest("li.task"); if (!row) return; const t = tasks.find(x => x.id === row.dataset.id); if (!t) return;
  if (act === "toggle") { putTask({ ...t, done: !t.done, doneAt: !t.done ? Date.now() : null }); render() }
  if (act === "expand") { expanded[t.id] = !expanded[t.id]; render(); if (expanded[t.id] && !isPhone()) { const s = document.getElementById("newsub-" + t.id); if (s && !(t.subtasks || []).length) s.focus() } }
  if (act === "clear-due") { putTask({ ...t, due: "" }); render() }
  const sr = b.closest("li.sub");
  if (sr && (act === "sub-toggle" || act === "sub-delete")) {
    const subs = (t.subtasks || []).map(s => ({ ...s }));
    putTask({ ...t, subtasks: act === "sub-delete" ? subs.filter(s => s.id !== sr.dataset.sub) : subs.map(s => s.id === sr.dataset.sub ? { ...s, done: !s.done } : s) }); render();
  }
  if (act === "delete") { const snap = { ...t }; delTask(t.id); render(); toast("Task deleted", () => { putTask(snap); render() }) }
});
$("#sheet").addEventListener("change", e => {
  const el = e.target, row = el.closest("li.task"); if (!row) return; const t = tasks.find(x => x.id === row.dataset.id); if (!t) return;
  if (el.dataset.act === "rename") { const v = el.value.trim(); if (!v) { el.value = t.title; return } if (v !== t.title) putTask({ ...t, title: v }) }
  if (el.dataset.act === "due") { putTask({ ...t, due: el.value || "" }); render() }
  if (el.dataset.act === "nudge") { putTask({ ...t, nudge: el.checked }); render() }
  if (el.dataset.act === "notes") { if ((t.notes || "") !== el.value) { putTask({ ...t, notes: el.value }); renderRail() } }
  if (el.dataset.act === "sub-rename") {
    const sid = el.closest("li.sub").dataset.sub, v = el.value.trim(), subs = (t.subtasks || []).map(s => ({ ...s }));
    const s = subs.find(x => x.id === sid); if (!s) return; if (!v) { el.value = s.title; return } if (v !== s.title) { s.title = v; putTask({ ...t, subtasks: subs }) }
  }
});
$("#sheet").addEventListener("keydown", e => { const a = e.target.dataset && e.target.dataset.act; if ((a === "rename" || a === "sub-rename") && e.key === "Enter") e.target.blur() });
let notesTimer;
$("#sheet").addEventListener("input", e => {
  const el = e.target; if (el.dataset.act !== "notes") return;
  clearTimeout(notesTimer); notesTimer = setTimeout(() => { const row = el.closest("li.task"); const t = row && tasks.find(x => x.id === row.dataset.id); if (t && (t.notes || "") !== el.value) putTask({ ...t, notes: el.value }) }, 1200);
});

/* ---------- import / export / defaults ---------- */
async function commitAll(items) { // [{col,id,data}] in batches of 400
  for (let i = 0; i < items.length; i += 400) {
    const b = writeBatch(fs); for (const it of items.slice(i, i + 400)) b.set(ref(it.col, it.id), strip(it.data));
    w(b.commit());
  }
}
function importBackup(data) {
  if (!data || !Array.isArray(data.lists) || !Array.isArray(data.tasks)) { toast("That file isn't a To Do backup."); return }
  if (lists.length && !confirm(`Import ${data.tasks.length} tasks and ${data.lists.length} lists? Items with the same ID will be replaced.`)) return;
  const items = [];
  for (const g of data.groups || []) if (g && g.id) { items.push({ col: "groups", id: String(g.id), data: g }); upsert(groupsData, g) }
  for (const l of data.lists) if (l && l.id) { items.push({ col: "lists", id: String(l.id), data: l }); upsert(lists, l) }
  for (const t of data.tasks) if (t && t.id) { items.push({ col: "tasks", id: String(t.id), data: t }); upsert(tasks, t) }
  commitAll(items); closeSettings(); view = { kind: isPhone() ? "home" : "open" }; remember(); render();
  toast(`Imported ${data.groups ? data.groups.length + " categories, " : ""}${data.lists.length} lists and ${data.tasks.length} tasks`);
}
$("#importfile").addEventListener("change", async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  try { importBackup(JSON.parse(await f.text())) } catch (err) { toast("Couldn't read that file. Choose the todo-backup.json file.") }
});
function exportBackup() {
  const data = { version: 1, exportedAt: new Date().toISOString(), groups: groupsData, lists, tasks };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }));
  a.download = `todo-backup-${today()}.json`; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function seedDefaults() {
  const G = [{ id: "Personal", name: "Personal", emoji: "🧑", order: 0 }, { id: "Travel", name: "Travel", emoji: "✈️", order: 1 }, { id: "Admin", name: "Admin", emoji: "📒", order: 2 }];
  const S = { Personal: [["Self", "🧍"], ["Shopping", "🛒"], ["Work", "💻"], ["Wishlist", "✨"], ["Fitness", "🏋️"], ["Social", "👥"]], Travel: [["Snow Trip", "❄️"]], Admin: [["Reminders", "💡"], ["Finance", "💰"], ["Chores", "🧹"]] };
  const items = G.map(g => ({ col: "groups", id: g.id, data: g })); G.forEach(g => upsert(groupsData, g));
  for (const g in S) S[g].forEach(([n, e], i) => { const l = { id: uid(), name: n, emoji: e, group: g, order: i }; upsert(lists, l); items.push({ col: "lists", id: l.id, data: l }) });
  commitAll(items); render();
}

/* ---------- morning-summary digest ----------
   A small copy of the open "Reminders & Due Tasks" is kept at digests/<random token>, which the
   5:55am scheduled summary reads. Only someone holding the token can read it, and only this
   account can write it. */
function buildDigest() {
  const ln = id => lists.find(l => l.id === id) || {};
  const items = tasks.filter(inDue).map(t => {
    const l = ln(t.listId);
    return { title: t.title, list: l.name || "", emoji: l.emoji || "", category: groupName(l.group), due: t.due || "", nudge: !!t.nudge,
      todo: (t.subtasks || []).filter(s => !s.done).map(s => s.title), notes: (t.notes || "").trim().slice(0, 300) };
  }).sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || a.title.localeCompare(b.title));
  return JSON.stringify(items);
}
function scheduleDigest() {
  clearTimeout(digestTimer);
  digestTimer = setTimeout(() => {
    if (!digestToken || !(loaded.lists && loaded.tasks && loaded.groups)) return;
    const json = buildDigest(); if (json === lastDigest) return;
    lastDigest = json;
    w(setDoc(doc(fs, "digests", digestToken), { uid: auth.currentUser.uid, updatedAt: new Date().toISOString(), json }));
  }, 2500);
}

/* ---------- settings sheet ---------- */
function openSettings() {
  const d = $("#settings");
  $("#acct").textContent = userEmail || "";
  $("#digest-code").textContent = digestToken || "Creating… (needs internet once)";
  d.hidden = false; document.body.classList.add("modal");
}
function closeSettings() { $("#settings").hidden = true; document.body.classList.remove("modal") }
$("#settings").addEventListener("click", async e => {
  if (e.target === $("#settings") || e.target.closest("[data-close]")) { closeSettings(); return }
  const b = e.target.closest("[data-s]"); if (!b) return;
  if (b.dataset.s === "import") $("#importfile").click();
  if (b.dataset.s === "export") exportBackup();
  if (b.dataset.s === "copy" && digestToken) {
    try { await navigator.clipboard.writeText(digestToken); toast("Summary code copied") }
    catch (err) { const r = document.createRange(); r.selectNodeContents($("#digest-code")); getSelection().removeAllRanges(); getSelection().addRange(r) }
  }
  if (b.dataset.s === "signout") { if (confirm("Sign out of To Do on this device?")) { closeSettings(); await signOut(auth); location.reload() } }
});

/* ---------- sign in ---------- */
function showAuth(show) { $("#auth").hidden = !show; $("#main").hidden = show }
$("#authform").addEventListener("submit", async e => {
  e.preventDefault();
  const email = $("#email").value.trim(), pw = $("#password").value, msg = $("#authmsg");
  msg.textContent = "Signing in…";
  try { await signInWithEmailAndPassword(auth, email, pw); msg.textContent = "" }
  catch (err) {
    const c = err && err.code || "";
    msg.textContent = c.includes("network") ? "No internet. Connect once to sign in; after that the app works offline."
      : c.includes("invalid") || c.includes("wrong-password") || c.includes("user-not-found") ? "Email or password is incorrect."
      : c.includes("too-many") ? "Too many attempts. Wait a minute and try again." : "Couldn't sign in (" + c + ").";
  }
});
$("#forgot").addEventListener("click", async () => {
  const email = $("#email").value.trim(), msg = $("#authmsg");
  if (!email) { msg.textContent = "Type your email above first."; return }
  try { await sendPasswordResetEmail(auth, email); msg.textContent = "Password reset email sent." } catch (err) { msg.textContent = "Couldn't send the reset email." }
});

/* ---------- boot ---------- */
function startData(user) {
  unsubs.forEach(u => u()); unsubs = [];
  base = `users/${user.uid}`; store = {}; userEmail = user.email || "";
  const fromDocs = s => s.docs.map(d => ({ id: d.id, ...d.data() }));
  const watch = (col, set) => unsubs.push(onSnapshot(collection(fs, base, col), { includeMetadataChanges: true }, s => {
    pending[col] = s.metadata.hasPendingWrites;
    const first = !loaded[col] && (!s.metadata.fromCache || s.size > 0);
    if (s.docChanges().length || first) { set(fromDocs(s)); if (first) loaded[col] = true; render(); scheduleDigest() }
    if (!loaded[col] && !s.metadata.fromCache) { loaded[col] = true; render() }
    setStatus();
  }, err => { console.error(err); $("#sync").textContent = "Sync error. Reopen the app." }));
  watch("groups", v => groupsData = v); watch("lists", v => lists = v); watch("tasks", v => tasks = v);
  // the digest token lives in users/<uid>/meta/settings; only create one once the server has confirmed there isn't one
  unsubs.push(onSnapshot(doc(fs, base, "meta", "settings"), s => {
    const tok = s.exists() && s.data().digestToken;
    if (tok) { if (tok !== digestToken) { digestToken = tok; lastDigest = ""; scheduleDigest() } }
    else if (!s.metadata.fromCache) { digestToken = randomHex(20); w(setDoc(doc(fs, base, "meta", "settings"), { digestToken }, { merge: true })); scheduleDigest() }
  }, () => {}));
  render(); setStatus();
}

if (isPhone()) view = { kind: "home", lastList: view.lastList };
else if (view.kind === "home") view = { kind: "open", lastList: view.lastList };

if (!configured) {
  $("#boot").innerHTML = `<strong>Almost ready</strong><p>This app hasn't been connected to its database yet.</p>`;
} else {
  const app = initializeApp(CFG);
  auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
  fs = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }), ignoreUndefinedProperties: true });
  onAuthStateChanged(auth, user => {
    $("#boot").hidden = true;
    if (user) { showAuth(false); startData(user) } else { unsubs.forEach(u => u()); unsubs = []; store = null; showAuth(true) }
  });
}

/* ---------- offline: register the service worker ---------- */
if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch(e => console.warn("SW", e));
}
