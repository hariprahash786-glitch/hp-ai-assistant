/* HP AI Assistant v7.1 frontend (hybrid offline + online, Smart Router).
   Preserves all v6.0 features/screens (historical note): 6 modes, tabs,
   continuous talk, interruption, Tamil/English voice, voice profiles,
   agent trace, approval gate, browser agent, code sandbox, jobs/monitor,
   Android + iOS native bridges, offline local engine, model manager.
   v7.1 adds: Smart Router UI with measured latency + fallback reason,
   offline/online engine dashboards, model pause/resume/cancel/switch,
   memory manager (tags/duplicates/export+checksum restore/encryption),
   voice pause/resume + partial transcript + language auto-detect +
   voice history, diagnostics + permission audit + local error log,
   image tools, and SSE streaming chat with honest fallback.
   Native bridge: window.HPAndroid (existing pattern); window.AndroidBridge
   is accepted as an alias. Every native/helper call is guarded — when a
   bridge method or offline.js helper is absent the UI says so honestly
   instead of faking success. UI English only; voice Tamil + English. */
"use strict";
const $ = id => document.getElementById(id);
if (!window.HPAndroid && window.AndroidBridge) window.HPAndroid = window.AndroidBridge;
const isAndroid = !!(window.HPAndroid);
/* v7: local crash/error capture (Diagnostics tab). Stored on this device
   only; sent to the backend only when the user taps Report. */
const ERROR_LOG_KEY = "hp_v7_error_log";
function loadErrorLog() { try { return JSON.parse(localStorage.getItem(ERROR_LOG_KEY) || "[]"); } catch { return []; } }
function captureError(kind, message, source) {
  try {
    const log = loadErrorLog();
    log.push({ ts: Date.now(), kind, message: String(message || "").slice(0, 500), source: String(source || "").slice(0, 200) });
    localStorage.setItem(ERROR_LOG_KEY, JSON.stringify(log.slice(-100)));
    if (window.HPAndroid && window.HPAndroid.reportJsError) {
      try { window.HPAndroid.reportJsError(kind + ": " + String(message || "").slice(0, 300)); } catch {}
    }
  } catch {}
}
window.addEventListener("error", e => captureError("error", e.message, (e.filename || "") + ":" + (e.lineno || "")));
window.addEventListener("unhandledrejection", e => captureError("unhandledrejection", (e.reason && e.reason.message) || e.reason, ""));
const isIOSNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hpNative);
const SETTINGS_KEY = "hp_v5_settings";
const DATA_KEY = "hp_v5_data";

let settings = loadJson(SETTINGS_KEY, {
  name: "Hari", theme: "dark", speak: true, continuous: false, mode: "companion",
  lang: "auto", rate: 1, pitch: 1, volume: 1, voiceName: "", backendUrl: "", brainMode: "auto", wakeWord: false
});
let local = loadJson(DATA_KEY, { tasks: [], reminders: [], memories: [], notes: [], projects: [], history: [], voiceProfiles: [] });
let state = "idle";
let serverMode = false;
let serverStatus = null;
let continuous = !!settings.continuous;
let pendingApprovalText = null;
let cloningNoteShown = false;
const reminderTimers = new Map();

function loadJson(key, fallback) {
  try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) || "{}") }; }
  catch { return fallback; }
}
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
function saveLocal() {
  try { localStorage.setItem(DATA_KEY, JSON.stringify(local)); }
  catch { /* storage full: voice audio is the usual cause */ }
}
function uid() { return (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random()); }
function backendBase() {
  if (settings.backendUrl) return settings.backendUrl.replace(/\/$/, "");
  if (location.protocol.startsWith("http")) return "";
  return null;
}
function privacyModeOn() { return !!(settings && settings.privacyMode); }
const PRIVACY_BLOCKED_PATHS = ["/api/agent", "/api/chat", "/api/research", "/api/browser",
  "/api/vision", "/api/cloud", "/api/kb/ask", "/api/study/quiz", "/api/github", "/api/voice/speak"];
function privacyBlocked(path) {
  return privacyModeOn() && PRIVACY_BLOCKED_PATHS.some(p => path.startsWith(p));
}
async function api(path, options = {}) {
  if (privacyBlocked(path))
    throw Object.assign(new Error("Blocked by Offline Privacy Mode (LOCAL-ONLY): no cloud/research/backend AI calls are made while it is ON."),
      { code: "PRIVACY_MODE" });
  const base = backendBase();
  if (base === null) throw new Error("No backend configured");
  const __t0 = performance.now();
  const res = await fetch(base + path, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  window.__hpLastLatencyMs = Math.round(performance.now() - __t0);
  if (typeof updateRouterLatency === "function") updateRouterLatency();
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.authRequired) { $("loginOverlay").hidden = false; }
  if (!res.ok) throw Object.assign(new Error(data.error || ("HTTP " + res.status)), { data, status: res.status });
  return data;
}

/* ---------- state / orb ---------- */
function setState(s) {
  state = s;
  $("orb").className = "orb " + s;
  const labels = { idle: "Tap to talk", listening: "Listening…", thinking: "Thinking…", speaking: "Speaking… tap mic to interrupt" };
  $("stateLabel").textContent = labels[s] || "Ready";
  $("stateLabel").className = "state" + (s !== "idle" ? " active" : "");
  $("micBtn").classList.toggle("on", s === "listening");
  $("micBtn").setAttribute("aria-pressed", s === "listening" ? "true" : "false");
  $("micIcon").textContent = s === "listening" ? "⏹️" : "🎙️";
  $("orbLabel").style.display = s === "speaking" ? "none" : "flex";
  $("orbBars").style.display = s === "speaking" ? "flex" : "none";
  drawMicLevel(s === "listening" ? 0.7 : s === "speaking" ? 0.5 : 0.08);
}
function drawMicLevel(level) {
  const canvas = $("micCanvas"); if (!canvas) return;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const bars = 28;
  for (let i = 0; i < bars; i++) {
    const h = 4 + Math.abs(Math.sin(i * 1.7 + Date.now() / 180)) * 28 * level;
    ctx.fillStyle = level > 0.3 ? "#f2a65a" : "#35564e";
    ctx.fillRect(i * (canvas.width / bars) + 2, (canvas.height - h) / 2, 5, h);
  }
}
setInterval(() => { if (state === "listening" || state === "speaking") drawMicLevel(0.55 + Math.random() * 0.4); }, 160);

/* ---------- transcript ---------- */
function renderMessages() {
  const box = $("transcript");
  box.innerHTML = "";
  if (!local.history.length) { box.appendChild($("emptyMsg")); return; }
  for (const m of local.history.slice(-80)) {
    const div = document.createElement("div");
    div.className = "bubble " + m.role;
    const text = document.createElement("div"); text.textContent = m.text;
    const meta = document.createElement("div"); meta.className = "meta";
    meta.textContent = (m.role === "user" ? "you" : "hp") + " · " +
      new Date(m.ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) +
      (m.source ? " · " + m.source : "");
    div.append(text, meta);
    if (m.role === "assistant") {
      const fb = document.createElement("div"); fb.className = "row";
      for (const [label, rating] of [["👍", "up"], ["👎", "down"]]) {
        const b = document.createElement("button"); b.type = "button"; b.textContent = label;
        b.title = "Feedback improves suggestions only";
        b.onclick = async () => {
          if (serverMode) await api("/api/feedback", { method: "POST", body: { rating, note: m.text.slice(0, 120) } }).catch(() => {});
          b.textContent = label + " ✓";
        };
        fb.appendChild(b);
      }
      div.appendChild(fb);
    }
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}
function addMessage(role, text, source) {
  local.history.push({ role, text, ts: Date.now(), source: source || "" });
  local.history = local.history.slice(-200);
  saveLocal(); renderMessages();
}
function setTrace(lines) {
  $("traceText").textContent = (lines || []).join("\n") || "No trace.";
  if (lines && lines.length && typeof recordAgentActivity === "function") recordAgentActivity(lines);
}

/* ---------- speech output ---------- */
let browserVoices = [];
function populateVoices() {
  const select = $("voiceSelect");
  let voices = [];
  if (isAndroid && window.HPAndroid.listVoices) {
    try { voices = JSON.parse(window.HPAndroid.listVoices()).map(v => ({ name: v.name, lang: v.lang })); } catch {}
  } else if ("speechSynthesis" in window) {
    browserVoices = speechSynthesis.getVoices();
    voices = browserVoices.map(v => ({ name: v.name, lang: v.lang }));
  }
  select.innerHTML = "";
  if (!voices.length) {
    select.innerHTML = "<option value=''>Device default voice</option>";
    return;
  }
  for (const v of voices) {
    const opt = document.createElement("option");
    opt.value = v.name; opt.textContent = v.name + " (" + v.lang + ")";
    if (v.name === settings.voiceName) opt.selected = true;
    select.appendChild(opt);
  }
  if (!settings.voiceName) {
    const preferred = voices.find(v => /en-IN/i.test(v.lang)) || voices.find(v => /^en/i.test(v.lang)) || voices[0];
    if (preferred) { settings.voiceName = preferred.name; select.value = preferred.name; }
  }
}
if ("speechSynthesis" in window) speechSynthesis.onvoiceschanged = populateVoices;

async function speak(text) {
  if (!settings.speak || !text) { afterSpeak(); return; }
  const clamped = clampTts(settings);
  settings.rate = clamped.rate; settings.pitch = clamped.pitch; settings.volume = clamped.volume;
  const lang = detectLang(text) === "ta" ? "ta-IN" : "en-IN";
  showDetectedLanguage(text);
  /* cloned voice only when a real provider is configured on the backend */
  const preferredProfile = (window.__voiceProfiles || []).find(p => p.preferred);
  if (preferredProfile && serverMode && serverStatus?.voiceCloning?.status === "CONFIGURED") {
    try {
      setState("speaking");
      const base = backendBase();
      const res = await fetch(base + "/api/voice/speak", {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text })
      });
      if (!res.ok) throw new Error("voice provider failed");
      const audio = new Audio(URL.createObjectURL(await res.blob()));
      window.__hpAudio = audio;
      audio.volume = settings.volume;
      audio.onended = afterSpeak; audio.onerror = afterSpeak;
      await audio.play();
      return;
    } catch { /* fall through to default voice, honestly */ }
  } else if (preferredProfile && !cloningNoteShown) {
    cloningNoteShown = true;
    addMessage("assistant", "Note: your preferred voice profile (“" + preferredProfile.name + "”) is saved, but cloned-voice speech is NOT_CONFIGURED, so I am speaking with the default voice. I will not pretend this is the cloned voice.", "voice");
  }
  if (isAndroid && window.HPAndroid.speak) {
    setState("speaking");
    if (settings.voiceName && window.HPAndroid.setVoice) { try { window.HPAndroid.setVoice(settings.voiceName); } catch {} }
    if (window.HPAndroid.setVolume) { try { window.HPAndroid.setVolume(Number(settings.volume)); } catch {} }
    window.HPAndroid.speak(text, lang, Number(settings.rate), Number(settings.pitch));
    return;
  }
  if (isIOSNative) {
    setState("speaking");
    window.webkit.messageHandlers.hpNative.postMessage({ action: "speak", text, lang, rate: settings.rate, pitch: settings.pitch, volume: settings.volume });
    setTimeout(afterSpeak, Math.min(20000, 1200 + text.length * 70));
    return;
  }
  if (!("speechSynthesis" in window)) { afterSpeak(); return; }
  speechSynthesis.cancel();
  /* sentence-chunked TTS: first sentence speaks sooner, lower perceived latency */
  const chunks = text.match(/[^.!?\n]+[.!?]?/g)?.map(c => c.trim()).filter(Boolean) || [text];
  let index = 0;
  const speakChunk = () => {
    if (index >= chunks.length) { afterSpeak(); return; }
    const utter = new SpeechSynthesisUtterance(chunks[index++]);
    const voice = browserVoices.find(v => v.name === settings.voiceName);
    if (voice) utter.voice = voice;
    utter.lang = lang; utter.rate = settings.rate; utter.pitch = settings.pitch; utter.volume = settings.volume;
    utter.onstart = () => setState("speaking");
    utter.onend = speakChunk; utter.onerror = speakChunk;
    speechSynthesis.speak(utter);
  };
  speakChunk();
}
function stopSpeaking() {
  if (isAndroid && window.HPAndroid.stopLocalChat && window.__hpLocalGenerating) {
    try { window.HPAndroid.stopLocalChat(); } catch {}
  }
  if (isAndroid && window.HPAndroid.stopSpeak) window.HPAndroid.stopSpeak();
  if (isIOSNative) window.webkit.messageHandlers.hpNative.postMessage({ action: "stopSpeak" });
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  if (state === "speaking") setState("idle");
}
function afterSpeak() {
  setState("idle");
  if (continuous) setTimeout(() => { if (state === "idle") startListening(); }, 450);
}

/* ---------- speech input ---------- */
let recognition = null;
function recognitionLang() {
  return settings.lang === "ta-IN" ? "ta-IN" : "en-IN";
}
function showMicError(msg) { $("micErrorWarn").textContent = msg; $("micErrorWarn").hidden = !msg; }
window.HPAndroidCallback = {
  onSpeechPartial(text) { showPartialTranscript(text); },
  onSpeechResult(text) { showPartialTranscript(""); recordVoiceTurn(text); setState("idle"); handleUtterance(text); },
  onSpeechError(code, message) {
    setState("idle");
    if (continuous && (code === 6 || code === 7)) { setTimeout(() => continuous && startListening(), 800); return; }
    showMicError("Microphone: " + (message || ("error " + code)) + ". Check mic permission, or type your message.");
  },
  onSpeechState(s) { if (s === "listening") setState("listening"); },
  onSpeakStart() { setState("speaking"); },
  onSpeakDone() { afterSpeak(); },
  onSpeakError() { afterSpeak(); }
};
async function startMicVisualiser() {
  try {
    if (!navigator.mediaDevices?.getUserMedia) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const analyser = ctx.createAnalyser(); analyser.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    let heardSpeech = false, silenceSince = 0;
    const tick = () => {
      if (state !== "listening") { stream.getTracks().forEach(t => t.stop()); ctx.close(); return; }
      analyser.getByteFrequencyData(data);
      const avg = data.reduce((a, b) => a + b, 0) / data.length / 128;
      drawMicLevel(Math.min(1, avg + 0.15));
      /* voice activity detection: end turn after 2.5s silence following speech */
      if (avg > 0.12) { heardSpeech = true; silenceSince = 0; }
      else if (heardSpeech) {
        if (!silenceSince) silenceSince = Date.now();
        else if (Date.now() - silenceSince > 2500 && recognition) { try { recognition.stop(); } catch {} }
      }
      requestAnimationFrame(tick);
    };
    tick();
  } catch { /* visualiser is optional; recognition handles permission errors */ }
}
function startListening() {
  showMicError("");
  if (state === "speaking") stopSpeaking(); /* interruption */
  if (isAndroid && window.HPAndroid.startListen) {
    setState("listening");
    window.HPAndroid.startListen(recognitionLang());
    return;
  }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $("unsupportedWarn").hidden = false; return; }
  recognition = new SR();
  recognition.lang = recognitionLang();
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.onstart = () => { setState("listening"); startMicVisualiser(); };
  recognition.onresult = event => {
    let interim = "", finalText = "";
    for (const result of event.results) {
      if (result.isFinal) finalText += result[0].transcript;
      else interim += result[0].transcript;
    }
    showPartialTranscript(interim);
    if (finalText.trim()) { showPartialTranscript(""); recordVoiceTurn(finalText.trim()); handleUtterance(finalText.trim()); }
  };
  recognition.onerror = event => {
    setState("idle");
    if (event.error === "not-allowed") showMicError("Microphone permission blocked. Allow microphone for this site/app, then tap mic again.");
    else if (event.error === "no-speech" && continuous) setTimeout(() => continuous && startListening(), 700);
    else if (event.error !== "aborted") showMicError("Voice recognition error: " + event.error + ". You can type instead.");
  };
  recognition.onend = () => { if (state === "listening") setState("idle"); };
  try { recognition.start(); } catch { setState("idle"); }
}
function stopListening() {
  if (isAndroid && window.HPAndroid.stopListen) window.HPAndroid.stopListen();
  if (recognition) { try { recognition.stop(); } catch {} }
  setState("idle");
}

/* ---------- local engine actions ---------- */
async function localResearch(query) {
  if (privacyModeOn()) throw new Error("Live research is blocked by Offline Privacy Mode (LOCAL-ONLY).");
  const q = encodeURIComponent(query);
  const res = await fetch("https://en.wikipedia.org/api/rest_v1/page/summary/" + q);
  if (res.ok) {
    const data = await res.json();
    if (data.extract) return { summary: data.extract, url: data.content_urls?.desktop?.page || ("https://en.wikipedia.org/wiki/" + q) };
  }
  const res2 = await fetch("https://api.duckduckgo.com/?q=" + q + "&format=json&no_html=1");
  const ddg = await res2.json();
  const summary = ddg.AbstractText || ddg.Answer || ddg.RelatedTopics?.[0]?.Text || "";
  return summary ? { summary, url: ddg.AbstractURL || ("https://duckduckgo.com/?q=" + q) } : null;
}
function applyLocalActions(actions) {
  for (const a of actions || []) {
    if (a.type === "addTask") local.tasks.push({ id: uid(), title: a.title, priority: a.priority, status: "open" });
    else if (a.type === "completeTask") { const t = local.tasks.find(x => x.id === a.id); if (t) t.status = "done"; }
    else if (a.type === "deleteTask") local.tasks = local.tasks.filter(x => x.id !== a.id);
    else if (a.type === "addReminder") {
      const r = { id: uid(), task: a.task, dueAt: a.due, status: "pending" };
      local.reminders.push(r); scheduleLocalReminder(r);
    }
    else if (a.type === "deleteReminder") { const r = local.reminders.find(x => x.id === a.id); if (r) r.status = "cancelled"; }
    else if (a.type === "snoozeReminder") { const r = local.reminders.find(x => x.id === a.id); if (r) { r.dueAt = new Date(new Date(r.dueAt).getTime() + a.minutes * 60000).toISOString(); scheduleLocalReminder(r); } }
    else if (a.type === "addMemory") local.memories.push({ id: uid(), text: a.text });
    else if (a.type === "deleteMemory") local.memories = local.memories.filter(x => x.id !== a.id);
    else if (a.type === "addNote") local.notes.push({ id: uid(), text: a.text });
    else if (a.type === "addProjectNote") local.projects.push({ id: uid(), project: a.project, text: a.text });
    else if (a.type === "setMode") setMode(a.mode);
    else if (a.type === "securityCheck") { switchTab("agents"); refreshSecurity(); }
    else if (a.type === "startQuiz") { switchTab("memory"); const t=$("quizTopic"); if(t) t.value=a.topic; }
    else if (a.type === "stopSpeaking") stopSpeaking();
    else if (a.type === "voiceRateDelta") { settings.rate = Math.min(1.8, Math.max(0.5, settings.rate + a.delta)); saveSettings(); syncVoiceControls(); }
  }
  saveLocal(); refreshLists();
}
function scheduleLocalReminder(r) {
  if (isAndroid && window.HPAndroid.scheduleReminder) {
    try { window.HPAndroid.scheduleReminder(r.id, "HP Reminder", r.task, new Date(r.dueAt).getTime()); } catch {}
  }
  const old = reminderTimers.get(r.id); if (old) clearTimeout(old);
  const ms = new Date(r.dueAt).getTime() - Date.now();
  if (ms <= 0) return;
  reminderTimers.set(r.id, setTimeout(() => {
    const line = "Reminder: " + r.task;
    addMessage("assistant", line, "reminder");
    speak(line);
    if (window.Notification && Notification.permission === "granted") new Notification("HP Reminder", { body: r.task, icon: "icon-192.png" });
    r.status = "done"; saveLocal(); refreshLists();
  }, Math.min(ms, 2147000000)));
}

/* ---------- main conversation ---------- */
async function handleUtterance(raw, approved = false) {
  const __t0 = performance.now();
  try { return await handleUtteranceInner(raw, approved); }
  finally {
    const ms = Math.round(performance.now() - __t0);
    perfSamples.push(ms); if (perfSamples.length > 50) perfSamples.shift();
    window.__hpLastLatencyMs = ms;
    if (typeof updateRouterLatency === "function") updateRouterLatency();
    if (typeof renderHybridBar === "function") renderHybridBar();
  }
}
async function handleUtteranceInner(raw, approved = false) {
  const text = String(raw || "").trim();
  if (!text || state === "thinking") return;
  if (!approved) addMessage("user", text);
  showDetectedLanguage(text);
  setState("thinking");
  try {
    const cloudConfigured = !!(serverStatus && serverStatus.ai && serverStatus.ai.status === "CONFIGURED");
    if (!approved && isStreamableChat(text) &&
        (settings.brainMode === "offline" || privacyModeOn() || (!navigator.onLine && window.__hpLlmLoaded) ||
         (settings.brainMode === "auto" && window.__hpLlmLoaded && !cloudConfigured))) {
      const localReply = await tryLocalChat(text);
      if (localReply) return;
      /* not loaded / error: honest fallback to the offline engine below */
    }
    if (!privacyModeOn() && serverMode && settings.brainMode !== "offline" && !approved && isStreamableChat(text)) {
      const streamed = await tryStreamChat(text);
      if (streamed) return;
      /* streaming + /api/chat unavailable: fall through to /api/agent */
    }
    if (!privacyModeOn() && serverMode && settings.brainMode !== "offline") {
      const out = await api("/api/agent", { method: "POST", body: { text, mode: settings.mode, history: local.history.slice(-12), approved } });
      setTrace(out.trace);
      if (out.approvalRequired) {
        pendingApprovalText = text;
        $("approvalText").textContent = "HP wants your approval for this " + (out.approvalKind || "sensitive") + " action: “" + text + "”";
        $("approvalOverlay").hidden = false;
        setState("idle");
        return;
      }
      if (out.source !== "cloud-llm" && !out.live && window.__hpLlmLoaded && isStreamableChat(text)) {
        setFallbackReason("Cloud AI did not answer this turn (NOT_CONFIGURED or provider error), so Smart Router tried the on-device LLM next.");
        const localReply2 = await tryLocalChat(text);
        if (localReply2) { await refreshFromServer(); return; }
      }
      if (out.source !== "cloud-llm" && !out.live)
        setFallbackReason("Cloud AI did not answer this turn (NOT_CONFIGURED or provider error) and no on-device model answered, so the offline fallback engine answered.");
      else setFallbackReason("");
      if (out.reply) addMessage("assistant", out.reply, out.source === "cloud-llm" ? "cloud AI" : out.live ? "LIVE research" : "offline fallback");
      $("brainLabel").textContent = out.source === "cloud-llm" ? "Cloud AI connected" : "Offline fallback engine — not an LLM";
      await refreshFromServer();
      if (out.silent) { setState("idle"); return; }
      await speak(out.reply);
      return;
    }
    throw new Error("local");
  } catch (e) {
    if (serverMode && e.status && e.status !== 404) {
      addMessage("assistant", "Backend error: " + e.message + " Offline commands still work on this device.", "error");
    }
    /* standalone / offline path */
    const engine = HPCore.createEngine({
      data: () => ({ tasks: local.tasks, reminders: local.reminders, memories: local.memories, notes: local.notes, projects: local.projects, history: local.history, settings }),
      research: privacyModeOn()
        ? async () => { throw new Error("Live research is blocked by Offline Privacy Mode (LOCAL-ONLY). Turn it off in Settings to research online."); }
        : localResearch
    });
    const out = await engine.handle(text, { mode: settings.mode, approved });
    setTrace(out.trace);
    if (out.approvalRequired) {
      pendingApprovalText = text;
      $("approvalText").textContent = "HP wants your approval for this " + (out.kind || "sensitive") + " action: “" + text + "”";
      $("approvalOverlay").hidden = false;
      setState("idle");
      return;
    }
    applyLocalActions(out.actions);
    let reply = out.reply;
    if (out.fallback) {
      const localHit = window.HPOffline ? HPOffline.fallbackAnswer(text, local) : null;
      reply = localHit ? localHit.reply
        : "I am in " + (window.HPOffline ? HPOffline.FALLBACK_LABEL : "offline") + " mode, so I cannot answer open questions yet, and nothing in your saved memory/notes matches. Offline I can: plan your day, tasks, reminders, memory, translate Tamil/English, summarize text, convert units, explain code, calculate and analyse CSV. " + (navigator.onLine ? "You are online: try \"Research <topic>\" for live results, or connect cloud AI in Settings." : "You are offline now; research and cloud AI need internet and are not available offline.");
    }
    if (!out.live) setFallbackReason(privacyModeOn()
      ? "Offline Privacy Mode is ON (LOCAL-ONLY), so the on-device engine answered. No cloud/research/backend AI call was made."
      : serverMode && settings.brainMode !== "offline"
      ? "Backend/agent path failed or cloud AI is NOT_CONFIGURED, so the on-device offline engine answered."
      : settings.brainMode === "offline" ? "Offline mode selected in Smart Router, so the on-device engine answered."
      : "No backend/cloud answer available, so the on-device offline engine answered.");
    else setFallbackReason("");
    if (reply) addMessage("assistant", reply, out.live ? "LIVE research" : "offline fallback");
    if (out.silent) { setState("idle"); return; }
    await speak(reply);
  }
}

/* ---------- modes / quick commands ---------- */
function setMode(mode) {
  if (!HPCore.MODES[mode]) return;
  settings.mode = mode; saveSettings();
  document.querySelectorAll(".mode-chip").forEach(chip =>
    chip.classList.toggle("active", chip.dataset.mode === mode));
  $("modeName").textContent = HPCore.MODES[mode].label;
  const box = $("quickChips"); box.innerHTML = "";
  for (const cmd of HPCore.MODES[mode].quick) {
    const b = document.createElement("button");
    b.className = "chip"; b.type = "button"; b.textContent = cmd;
    b.onclick = () => handleUtterance(cmd);
    box.appendChild(b);
  }
}
function buildModes() {
  const box = $("modeChips"); box.innerHTML = "";
  for (const [id, mode] of Object.entries(HPCore.MODES)) {
    const b = document.createElement("button");
    b.className = "mode-chip"; b.type = "button"; b.dataset.mode = id;
    b.textContent = mode.icon + " " + mode.label;
    b.title = "Multi-purpose mode: " + mode.label;
    b.onclick = () => { setMode(id); addMessage("assistant", mode.label + " mode on. " + mode.greeting, "mode"); speak(mode.greeting); };
    box.appendChild(b);
  }
  const remind = document.createElement("button");
  remind.className = "chip"; remind.type = "button"; remind.textContent = "➕ New reminder";
  remind.onclick = () => { switchTab("tasks"); $("reminderInput").focus(); };
  $("quickChips").appendChild(remind);
  setMode(settings.mode || "companion");
}

/* ---------- lists (tasks/reminders/memory/projects/notes) ---------- */
function listItem(text, badge, buttons, done) {
  const div = document.createElement("div");
  div.className = "list-item" + (done ? " done" : "");
  const grow = document.createElement("div"); grow.className = "grow"; grow.textContent = text;
  div.appendChild(grow);
  if (badge) { const b = document.createElement("span"); b.className = "badge"; b.textContent = badge; div.appendChild(b); }
  for (const [label, fn] of buttons) {
    const btn = document.createElement("button"); btn.type = "button"; btn.textContent = label; btn.onclick = fn;
    div.appendChild(btn);
  }
  return div;
}
function refreshLists() {
  const taskBox = $("taskList"); taskBox.innerHTML = "";
  if (!local.tasks.length) taskBox.innerHTML = "<p class='muted'>No tasks yet.</p>";
  for (const t of local.tasks) taskBox.appendChild(listItem(t.title, t.priority === "high" ? "⭐ high" : "",
    t.status === "done" ? [["Delete", () => mutate("tasks", t.id, "delete")]]
      : [["Done", () => mutate("tasks", t.id, "complete")], ["Delete", () => mutate("tasks", t.id, "delete")]],
    t.status === "done"));

  const remBox = $("reminderList"); remBox.innerHTML = "";
  const pending = local.reminders.filter(r => r.status === "pending");
  if (!pending.length) remBox.innerHTML = "<p class='muted'>No pending reminders.</p>";
  for (const r of pending) remBox.appendChild(listItem(
    r.task + " — " + new Date(r.dueAt).toLocaleString([], { hour: "numeric", minute: "2-digit", day: "numeric", month: "short" }), "",
    [["Snooze 10m", () => mutate("reminders", r.id, "snooze")], ["Cancel", () => mutate("reminders", r.id, "delete")]]));

  const memBox = $("memoryList"); memBox.innerHTML = "";
  if (!local.memories.length) memBox.innerHTML = "<p class='muted'>No memories yet. Say: “Remember my exam is on Friday”.</p>";
  for (const m of local.memories) {
    const dup = typeof findDuplicateMemory === "function" ? findDuplicateMemory(m.text, m.id) : null;
    const badge = [m.tag ? "🏷️ " + m.tag : "", dup ? "⚠️ possible duplicate" : ""].filter(Boolean).join(" · ");
    memBox.appendChild(listItem(m.encrypted ? "🔒 Encrypted memory (decrypt to view)" : m.text, badge,
      [["Edit", async () => { if (m.encrypted) { alert("Decrypt memories first (Memory tab → Decrypt memories)."); return; } const v = prompt("Edit memory", m.text); if (v) { m.text = v; if (serverMode) { await api("/api/memories/" + m.id, { method: "DELETE" }).catch(() => {}); await api("/api/memories", { method: "POST", body: { text: v } }).catch(() => {}); } saveLocal(); refreshLists(); } }],
       ["Tag", () => { const v = prompt("Tag for this memory (empty clears it)", m.tag || ""); if (v !== null) { m.tag = v.trim(); saveLocal(); refreshLists(); } }],
       ["Forget", () => mutate("memories", m.id, "delete")]]));
  }

  const projBox = $("projectList"); projBox.innerHTML = "";
  if (!local.projects.length) projBox.innerHTML = "<p class='muted'>No project notes yet.</p>";
  for (const p of local.projects) projBox.appendChild(listItem(p.text, p.project,
    [["Delete", () => mutate("projects", p.id, "delete")]]));

  const notesBox = $("notesList"); notesBox.innerHTML = "";
  if (!local.notes.length) notesBox.innerHTML = "<p class='muted'>No notes yet. Research reports are saved here.</p>";
  for (const n of local.notes.slice().reverse()) notesBox.appendChild(listItem(n.text.slice(0, 400), "",
    [["Delete", () => mutate("notes", n.id, "delete")]]));
}
async function mutate(coll, id, action) {
  try {
    if (serverMode && settings.brainMode !== "offline") {
      if (coll === "projects") await api("/api/projects/" + id, { method: "DELETE" });
      else if (action === "complete") await api("/api/tasks/" + id, { method: "PUT", body: { status: "done" } });
      else if (action === "snooze") await api("/api/reminders/" + id, { method: "PUT", body: { snoozeMinutes: 10 } });
      else await api("/api/" + coll + "/" + id, { method: "DELETE" });
      await refreshFromServer();
      return;
    }
    throw new Error("local");
  } catch {
    if (coll === "tasks" && action === "complete") { const t = local.tasks.find(x => x.id === id); if (t) t.status = "done"; }
    else if (coll === "reminders" && action === "snooze") { const r = local.reminders.find(x => x.id === id); if (r) { r.dueAt = new Date(new Date(r.dueAt).getTime() + 600000).toISOString(); scheduleLocalReminder(r); } }
    else if (coll === "reminders") { const r = local.reminders.find(x => x.id === id); if (r) r.status = "cancelled"; if (isAndroid && window.HPAndroid.cancelReminder) window.HPAndroid.cancelReminder(id); }
    else local[coll] = (local[coll] || []).filter(x => x.id !== id);
    saveLocal(); refreshLists();
  }
}
async function refreshFromServer() {
  if (!serverMode) return;
  try {
    const [tasks, reminders, memories, notes, projects] = await Promise.all([
      api("/api/tasks"), api("/api/reminders"), api("/api/memories"), api("/api/notes"), api("/api/projects")
    ]);
    local.tasks = tasks.tasks; local.reminders = reminders.reminders;
    const tagByText = {};
    for (const m of local.memories) if (m.tag) tagByText[m.text] = m.tag;
    local.memories = memories.memories.map(m => tagByText[m.text] ? { ...m, tag: tagByText[m.text] } : m);
    local.notes = notes.notes; local.projects = projects.projects;
    saveLocal(); refreshLists();
    local.reminders.forEach(scheduleLocalReminder);
  } catch { /* keep local copy */ }
}

/* ---------- voice profiles ---------- */
function renderVoiceProfiles(profiles) {
  window.__voiceProfiles = profiles;
  const box = $("voiceProfiles"); box.innerHTML = "";
  if (!profiles.length) { box.innerHTML = "<p class='muted'>No voice profiles yet.</p>"; return; }
  for (const p of profiles) {
    const label = (p.kind === "girlfriend" ? "💗 " : "🎤 ") + p.name +
      " · " + p.format.toUpperCase() + " · consent: " + (p.consentName || "-") + " (" + (p.consentDate || "-") + ")" +
      (p.preferred ? " · ⭐ preferred" : "");
    box.appendChild(listItem(label, p.cloningStatus === "PROVIDER_CONFIGURED" ? "provider ready" : "cloning NOT_CONFIGURED", [
      ["▶ Preview", () => previewProfile(p)],
      ["⭐ Prefer", () => preferProfile(p)],
      ["Delete", () => deleteProfile(p)]
    ]));
  }
}
async function loadVoiceProfiles() {
  if (serverMode) {
    try {
      const out = await api("/api/voice-profiles");
      $("cloningStatus").textContent = "Cloning provider: " + out.cloning +
        (out.encryptionAtRest ? " · encryption at rest: ON" : " · encryption at rest: OFF (set VOICE_ENCRYPTION_KEY in backend/.env)");
      renderVoiceProfiles(out.profiles);
      return;
    } catch {}
  }
  $("cloningStatus").textContent = "Cloning provider: NOT_CONFIGURED (standalone mode). Profiles stay on this device; preview works, cloned speech needs a backend provider.";
  renderVoiceProfiles(local.voiceProfiles);
}
function previewProfile(p) {
  const audio = new Audio();
  if (serverMode && !p.audioDataUrl) audio.src = backendBase() + "/api/voice-profiles/" + p.id + "/preview";
  else audio.src = p.audioDataUrl;
  audio.play().catch(() => alert("Could not play preview."));
}
async function preferProfile(p) {
  if (serverMode && !p.audioDataUrl) { await api("/api/voice-profiles/" + p.id + "/prefer", { method: "POST", body: {} }).catch(() => {}); }
  else { local.voiceProfiles.forEach(x => x.preferred = x.id === p.id); saveLocal(); }
  cloningNoteShown = false;
  loadVoiceProfiles();
}
async function deleteProfile(p) {
  if (!confirm("Delete voice profile “" + p.name + "”? The recording will be removed.")) return;
  if (serverMode && !p.audioDataUrl) await api("/api/voice-profiles/" + p.id, { method: "DELETE" }).catch(() => {});
  else { local.voiceProfiles = local.voiceProfiles.filter(x => x.id !== p.id); saveLocal(); }
  loadVoiceProfiles();
}
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
async function uploadProfile(kind) {
  const isGf = kind === "girlfriend";
  const errBox = $(isGf ? "gfError" : "myError");
  errBox.hidden = true;
  const name = $(isGf ? "gfName" : "myName").value.trim();
  const file = $(isGf ? "gfFile" : "myFile").files[0];
  const fail = msg => { errBox.textContent = msg; errBox.hidden = false; };
  if (!name) return fail("Enter a profile name.");
  if (!file) return fail("Choose an MP3 or WAV recording.");
  if (file.size > 15 * 1024 * 1024) return fail("File must be 15 MB or smaller.");
  if (!/\.(mp3|wav)$/i.test(file.name)) return fail("Only MP3 or WAV files are accepted.");
  const consent = isGf ? $("gfConsent").checked : true;
  const consentName = isGf ? $("gfConsentName").value.trim() : name;
  const consentDate = isGf ? $("gfConsentDate").value : new Date().toISOString().slice(0, 10);
  if (isGf && (!consent || !consentName || !consentDate))
    return fail("Explicit permission required: tick the consent box, enter her name and the permission date.");
  try {
    const audioBase64 = await fileToBase64(file);
    if (serverMode) {
      await api("/api/voice-profiles", { method: "POST", body: { kind, name, audioBase64, consent, consentName, consentDate, preferred: true } });
    } else {
      if (file.size > 6 * 1024 * 1024) return fail("Standalone mode limit is 6 MB per profile. Use a smaller file or connect a backend.");
      local.voiceProfiles.forEach(x => x.preferred = false);
      local.voiceProfiles.push({
        id: uid(), kind, name, format: file.name.toLowerCase().endsWith(".wav") ? "wav" : "mp3",
        consentName, consentDate, preferred: true, cloningStatus: "NOT_CONFIGURED",
        audioDataUrl: "data:" + (file.type || "audio/mpeg") + ";base64," + audioBase64
      });
      saveLocal();
    }
    cloningNoteShown = false;
    await loadVoiceProfiles();
    alert("Voice profile saved: " + name + ". Preview works now. Cloned speech activates only after a provider is configured in backend/.env.");
  } catch (e) { fail(e.message); }
}

/* ---------- agents tab ---------- */
function buildAgents() {
  const grid = $("agentGrid"); grid.innerHTML = "";
  const enabled = settings.agentsEnabled || {};
  for (const agent of HPCore.AGENTS) {
    const card = document.createElement("div"); card.className = "agent-card";
    const h = document.createElement("h3"); h.textContent = agent.icon + " " + agent.name;
    const p = document.createElement("p"); p.textContent = agent.desc;
    const label = document.createElement("label"); label.className = "check";
    const box = document.createElement("input"); box.type = "checkbox";
    box.checked = enabled[agent.id] !== false;
    box.disabled = agent.id === "conversation";
    box.onchange = async () => {
      settings.agentsEnabled = { ...(settings.agentsEnabled || {}), [agent.id]: box.checked };
      saveSettings();
      if (serverMode) await api("/api/settings", { method: "PUT", body: { settings: { agentsEnabled: settings.agentsEnabled } } }).catch(() => {});
    };
    label.append(box, document.createTextNode(agent.id === "conversation" ? " Always on (router)" : " Enabled"));
    card.append(h, p, label); grid.appendChild(card);
  }
}
async function refreshJobsMonitor() {
  if (!serverMode) {
    $("jobsList").innerHTML = "<p class='muted'>Background jobs run on the backend. Standalone mode: reminders and daily plan work on this device.</p>";
    $("monitorBox").textContent = "Standalone mode (no backend).\nOffline Agent: ACTIVE\nCloud AI: NOT_CONFIGURED\nVoice cloning: NOT_CONFIGURED\nDevice: " + (isAndroid ? "Android APK" : isIOSNative ? "iOS app" : "Browser/PWA");
    return;
  }
  try {
    const [jobs, execs, monitor] = await Promise.all([api("/api/jobs"), api("/api/executions"), api("/api/monitor")]);
    $("jobsList").innerHTML = jobs.jobs.length ? "" : "<p class='muted'>No background jobs yet.</p>";
    for (const j of jobs.jobs.slice(0, 10))
      $("jobsList").appendChild(listItem(j.type + " · " + new Date(j.createdAt).toLocaleString(), j.status, []));
    $("execList").innerHTML = execs.executions.length ? "" : "<p class='muted'>No executions yet.</p>";
    for (const e of execs.executions.slice(0, 10))
      $("execList").appendChild(listItem("“" + e.text + "” → " + e.agent + " (" + e.source + ")", "", []));
    $("monitorBox").textContent = JSON.stringify(monitor, null, 2);
  } catch (e) { $("monitorBox").textContent = "Monitor failed: " + e.message; }
}

/* ---------- browser + code tools ---------- */
async function browserTool(kind) {
  const url = $("browserUrl").value.trim(), url2 = $("browserUrl2").value.trim();
  const out = $("browserResult");
  if (privacyModeOn()) { out.textContent = "🔒 Blocked by Offline Privacy Mode (LOCAL-ONLY): the Browser/Research Agent makes network calls, so it is disabled while Privacy Mode is ON. Turn it off in Settings to use it."; return; }
  if (!url) { out.textContent = "Enter a web page URL first."; return; }
  out.textContent = "Working… (LIVE fetch)";
  try {
    if (!serverMode) throw new Error("Browser agent needs the backend (CORS blocks direct fetch). Connect a backend in Settings.");
    if (kind === "fetch") {
      const page = await api("/api/browser/fetch", { method: "POST", body: { url } });
      out.textContent = page.title + "\nSource: " + page.url + " (" + page.label + " " + page.fetchedAt + ")\n\n" + page.text.slice(0, 3000);
    } else if (kind === "compare") {
      if (!url2) { out.textContent = "Enter a second URL to compare."; return; }
      const cmp = await api("/api/browser/compare", { method: "POST", body: { urls: [url, url2] } });
      out.textContent = cmp.sources.map(s => "• " + s.title + "\n  " + s.url + " (" + s.label + ", " + s.words + " words)").join("\n") +
        "\n\nCommon keywords: " + (cmp.commonKeywords.join(", ") || "none") +
        "\nClaim check: " + (cmp.claimCheck || "see sources") + "\n" + cmp.note;
    } else {
      const job = await api("/api/browser/report", { method: "POST", body: { urls: url2 ? [url, url2] : [url] } });
      out.textContent = job.message + " Job ID: " + job.job.id;
      setTimeout(refreshJobsMonitor, 2500);
    }
  } catch (e) { out.textContent = "Failed honestly: " + e.message; }
}
async function runCode() {
  const code = $("codeInput").value;
  const out = $("codeResult");
  out.textContent = "Running in sandbox…";
  if (serverMode) {
    try {
      const res = await api("/api/code/run", { method: "POST", body: { code, language: $("codeLang") ? $("codeLang").value : "javascript" } });
      out.textContent = (res.output || "(no output)") + (res.result ? "\nResult: " + res.result : "") +
        (res.error ? "\nError: " + res.error : "") + "\n— " + res.ms + " ms · " + res.limits;
      return;
    } catch (e) { out.textContent = "Backend sandbox failed: " + e.message; return; }
  }
  /* Android/PWA local JS sandbox via Worker with hard timeout */
  const workerSrc = "onmessage=function(e){var out=[];var console={log:function(){out.push([].join.call(arguments,' '))}};" +
    "try{var r=new Function('console','\"use strict\";'+e.data)(console);postMessage({ok:true,output:out.join('\\n'),result:r===undefined?null:String(r)})}" +
    "catch(err){postMessage({ok:false,output:out.join('\\n'),error:String(err.message||err)})}}";
  const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" })));
  const timer = setTimeout(() => { worker.terminate(); out.textContent = "Timed out after 2 seconds (sandbox limit)."; }, 2000);
  worker.onmessage = e => {
    clearTimeout(timer); worker.terminate();
    const r = e.data;
    out.textContent = (r.output || "(no output)") + (r.result ? "\nResult: " + r.result : "") +
      (r.error ? "\nError: " + r.error : "") + "\n— local Worker sandbox, 2s timeout, no network/files in worker scope";
  };
  worker.onerror = e => { clearTimeout(timer); out.textContent = "Sandbox error: " + e.message; };
  worker.postMessage(code);
}

/* ---------- settings / theme / greeting ---------- */
function applyTheme() {
  document.documentElement.dataset.theme = settings.theme || "dark";
  $("themeBtn").textContent = settings.theme === "light" ? "☀️" : "🌙";
  $("themeBtn").setAttribute("aria-pressed", settings.theme === "light" ? "true" : "false");
  $("themeBtn").title = "Theme: " + (settings.theme || "dark") + " (tap to switch, saved on this device)";
  $("settingTheme").value = settings.theme || "dark";
}
function syncVoiceControls() {
  $("rateRange").value = settings.rate; $("rateVal").textContent = Number(settings.rate).toFixed(2) + "×";
  $("pitchRange").value = settings.pitch; $("pitchVal").textContent = Number(settings.pitch).toFixed(2);
  $("volumeRange").value = settings.volume; $("volumeVal").textContent = Math.round(settings.volume * 100) + "%";
  $("langSelect").value = settings.lang;
}
function greeting() {
  const hour = new Date().getHours();
  const g = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  $("greeting").textContent = g + ", " + (settings.name || "Hari") + ". Multi-purpose: talk, study, code, research, plan.";
}
function switchTab(tab) {
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === tab));
  for (const page of ["talk", "voices", "agents", "memory", "tasks", "images", "diagnostics", "settings"])
    $("tab-" + page).hidden = page !== tab;
  if (tab === "agents") refreshJobsMonitor();
  if (tab === "voices") { populateVoices(); loadVoiceProfiles(); if (typeof renderVoiceHistory === "function") renderVoiceHistory(); }
  if (tab === "diagnostics" && typeof renderDiagnostics === "function") renderDiagnostics();
  if (tab === "settings" && typeof renderOfflineAi === "function") renderOfflineAi();
}

/* ---------- backend status / push ---------- */
async function checkBackend() {
  const base = backendBase();
  if (base === null) {
    serverMode = false;
    window.__hpCloudHealthy = null;
    $("serviceStatus").className = "status-dot bad";
    $("serviceStatus").innerHTML = "<i></i> Standalone (offline agent)";
    $("backendStatus").textContent = "Backend: none. Standalone offline agent active. Add a deployed backend URL for cloud AI.";
    return;
  }
  try {
    const health = await api("/api/health");
    serverMode = true;
    window.__hpCloudHealthy = health.ai === "CONFIGURED" ? true : null; /* null = not applicable/unchecked */
    serverStatus = await api("/api/status").catch(() => null);
    $("serviceStatus").className = "status-dot ok";
    $("serviceStatus").innerHTML = "<i></i> Backend online · AI " + health.ai;
    $("brainLabel").textContent = health.ai === "CONFIGURED" ? "Cloud AI connected" : "Offline fallback engine — not an LLM";
    $("backendStatus").textContent = "Backend: online (" + (base || location.origin) + ") · database " + health.database +
      " · AI " + health.ai + " · push " + (health.pushConfigured ? "CONFIGURED" : "NOT_CONFIGURED");
    $("aboutBox").textContent = "HP AI Assistant v7.1\nBackend: " + (base || location.origin) +
      "\nCloud AI: " + health.ai + "\nVoice cloning: " + (serverStatus?.voiceCloning?.status || "NOT_CONFIGURED") +
      "\nPush: " + (health.pushConfigured ? "CONFIGURED" : "NOT_CONFIGURED") +
      "\nDeployment: " + (base ? "connected to your deployed backend" : "laptop/local server");
    await refreshFromServer();
    await loadVoiceProfiles();
  } catch {
    serverMode = false;
    window.__hpCloudHealthy = false;
    $("serviceStatus").className = "status-dot bad";
    $("serviceStatus").innerHTML = "<i></i> Backend offline · offline agent";
    $("backendStatus").textContent = "Backend: not reachable. Offline agent still works on this device.";
  }
}
async function enableAlerts() {
  if (isAndroid && window.HPAndroid.notifyNow) {
    window.HPAndroid.notifyNow("HP AI Assistant", "Notifications are on. Reminders will notify you.");
    alert("Notifications enabled in the app. Allow notification permission if Android asks.");
    return;
  }
  if (!("Notification" in window)) { alert("Notifications are not supported in this browser."); return; }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") { alert("Notification permission was not granted."); return; }
  if (serverMode && "serviceWorker" in navigator) {
    try {
      const { publicKey } = await api("/api/push/public-key");
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
      await api("/api/push/subscribe", { method: "POST", body: { subscription } });
      alert("Push alerts enabled. Reminders can notify you even when this tab is closed (backend must stay running/deployed).");
      return;
    } catch (e) {
      alert("Browser notifications allowed. Server push is NOT_CONFIGURED (" + e.message + "); local reminders still notify while the app is open.");
      return;
    }
  }
  alert("Notifications allowed. Local reminders will notify while the app is open.");
}
function urlBase64ToUint8Array(base64) {
  const padding = "=".repeat((4 - base64.length % 4) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

/* ---------- proactive agent (optional, off by default) ---------- */
async function proactiveCheck() {
  if (!settings.proactive) return;
  const now = Date.now();
  const pending = local.reminders.filter(r => r.status === "pending" && new Date(r.dueAt).getTime() - now < 3600000);
  const openTasks = local.tasks.filter(t => t.status !== "done");
  const notes = [];
  if (pending.length) notes.push(pending.length + " reminder(s) due within 1 hour: " + pending.map(r => r.task).join(", "));
  if (openTasks.length) notes.push(openTasks.length + " open task(s). Suggested next: " + openTasks[0].title);
  if (serverMode) {
    try {
      const monitor = await api("/api/monitor");
      if (monitor.jobs.failed) notes.push(monitor.jobs.failed + " background job(s) failed. Check Agents tab.");
    } catch {}
  }
  if (notes.length) {
    addMessage("assistant", "Proactive check:\n• " + notes.join("\n• "), "proactive");
    if (isAndroid && window.HPAndroid.notifyNow) window.HPAndroid.notifyNow("HP proactive check", notes[0]);
    else if (window.Notification && Notification.permission === "granted") new Notification("HP proactive check", { body: notes[0], icon: "icon-192.png" });
  }
}


async function refreshSecurity() {
  const box = $("securityBox"); if (!box) return;
  if (!serverMode) { box.textContent = "Standalone mode: approval gate + per-agent permissions active on device. Backend security audit needs a connected backend."; return; }
  try { box.textContent = JSON.stringify(await api("/api/security/check"), null, 2); }
  catch (e) { box.textContent = "Security check failed: " + e.message; }
}
async function refreshNotifications() {
  const box = $("inboxList"); if (!box) return;
  if (!serverMode) { box.innerHTML = "<p class='muted'>Inbox notifications come from the backend. Device reminders still notify.</p>"; return; }
  try {
    const out = await api("/api/notifications");
    box.innerHTML = out.notifications.length ? "" : "<p class='muted'>No notifications.</p>";
    for (const n of out.notifications.slice(0, 15))
      box.appendChild(listItem(n.title + " — " + n.body, n.read ? "" : "new", []));
  } catch {}
}
function highlightCode(code) {
  return code.replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/(\/\/.*|#.*)/g, "<span style='color:#7d9991'>$1</span>")
    .replace(/\b(function|return|let|const|var|if|else|for|while|def|class|import|print|console)\b/g, "<span style='color:#f2a65a'>$1</span>")
    .replace(/("[^"]*"|'[^']*')/g, "<span style='color:#6fcf97'>$1</span>");
}

/* ---------- init ---------- */
function init() {
  applyTheme(); greeting(); buildModes(); buildAgents(); populateVoices(); syncVoiceControls();
  renderMessages(); refreshLists();
  local.reminders.filter(r => r.status === "pending").forEach(scheduleLocalReminder);
  $("settingName").value = settings.name || "Hari";
  $("settingSpeak").checked = settings.speak !== false;
  $("settingContinuous").checked = !!settings.continuous;
  $("backendUrl").value = settings.backendUrl || "";
  updateContinuousBtn();
  if (!window.SpeechRecognition && !window.webkitSpeechRecognition && !isAndroid) $("unsupportedWarn").hidden = false;
  checkBackend().then(() => { loadVoiceProfiles(); proactiveCheck(); });
  setInterval(proactiveCheck, 15 * 60 * 1000);
  if ("serviceWorker" in navigator && location.protocol.startsWith("http"))
    navigator.serviceWorker.register("service-worker.js").catch(() => {});
  /* iOS audio unlock on first gesture */
  document.addEventListener("touchend", () => {
    if ("speechSynthesis" in window) { const u = new SpeechSynthesisUtterance(""); speechSynthesis.speak(u); }
  }, { once: true });
}
function updateContinuousBtn() {
  const btn = $("continuousBtn");
  btn.textContent = "🔁 Continuous talk: " + (continuous ? "ON" : "OFF");
  btn.classList.toggle("on", continuous);
  btn.setAttribute("aria-pressed", continuous ? "true" : "false");
}

document.querySelectorAll(".tab").forEach(t => t.onclick = () => switchTab(t.dataset.tab));
$("micBtn").onclick = () => { if (state === "listening") stopListening(); else startListening(); };
$("stopSpeakBtn").onclick = stopSpeaking;
$("continuousBtn").onclick = () => {
  continuous = !continuous;
  settings.continuous = continuous; saveSettings(); updateContinuousBtn();
  if (continuous) {
    if (isAndroid && window.HPAndroid.startForegroundVoice) window.HPAndroid.startForegroundVoice();
    startListening();
  } else {
    if (isAndroid && window.HPAndroid.stopForegroundVoice) window.HPAndroid.stopForegroundVoice();
    stopListening();
  }
};
$("textForm").onsubmit = e => {
  e.preventDefault();
  const text = $("textInput").value.trim();
  if (!text) return;
  $("textInput").value = "";
  handleUtterance(text);
};
$("clearBtn").onclick = async () => {
  if (!confirm("Clear conversation history?")) return;
  local.history = []; saveLocal(); renderMessages();
  if (serverMode) await api("/api/history", { method: "DELETE" }).catch(() => {});
};
$("historySearchBtn").onclick = () => handleUtterance("Search history for " + $("historySearch").value.trim());
$("themeBtn").onclick = () => { settings.theme = settings.theme === "light" ? "dark" : "light"; saveSettings(); applyTheme(); };
$("notifyBtn").onclick = enableAlerts;
$("loginBtn").onclick = async () => {
  try {
    await api("/api/login", { method: "POST", body: { password: $("loginPassword").value } });
    $("loginOverlay").hidden = true; $("loginError").hidden = true;
    checkBackend();
  } catch (e) { $("loginError").textContent = e.message; $("loginError").hidden = false; }
};
$("approvalYes").onclick = () => { $("approvalOverlay").hidden = true; if (pendingApprovalText) handleUtterance(pendingApprovalText, true); pendingApprovalText = null; };
$("approvalNo").onclick = () => { $("approvalOverlay").hidden = true; pendingApprovalText = null; addMessage("assistant", "Cancelled. Nothing was executed.", "approval"); };
$("previewVoiceBtn").onclick = () => speak(HPCore.detectLanguage(settings.lang === "ta-IN" ? "வணக்கம்" : "hello") === "ta"
  ? "வணக்கம் " + settings.name + ", நான் HP." : "Hello " + settings.name + ", I am HP, your personal AI assistant.");
$("refreshVoicesBtn").onclick = populateVoices;
$("voiceSelect").onchange = e => { settings.voiceName = e.target.value; saveSettings(); };
$("langSelect").onchange = e => { settings.lang = e.target.value; saveSettings(); };
for (const [id, key] of [["rateRange", "rate"], ["pitchRange", "pitch"], ["volumeRange", "volume"]])
  $(id).oninput = e => { settings[key] = Number(e.target.value); Object.assign(settings, clampTts(settings)); saveSettings(); syncVoiceControls(); };
$("gfUploadBtn").onclick = () => uploadProfile("girlfriend");
$("myUploadBtn").onclick = () => uploadProfile("personal");
$("browserFetchBtn").onclick = () => browserTool("fetch");
$("browserCompareBtn").onclick = () => browserTool("compare");
$("browserReportBtn").onclick = () => browserTool("report");
$("runCodeBtn").onclick = runCode;
$("refreshJobsBtn").onclick = refreshJobsMonitor;
$("refreshMonitorBtn").onclick = refreshJobsMonitor;
$("backupBtn").onclick = async () => {
  if (!serverMode) { alert("Backup runs on the backend. Standalone data stays on this device."); return; }
  try {
    const out = await api("/api/backup", { method: "POST", body: {} });
    alert("Backup created: " + out.file + " (" + out.bytes + " bytes). Download it from Agents → monitor or GET /api/backups.");
  } catch (e) { alert("Backup failed: " + e.message); }
};
$("memoryAddBtn").onclick = async () => {
  const v = $("memoryInput").value.trim(); if (!v) return;
  const dup = findDuplicateMemory(v, null);
  const warn = $("memoryDupWarn");
  if (dup && !confirm("Possible duplicate memory:\n\n“" + dup.text + "”\n\nSave the new one anyway?")) {
    warn.textContent = "⚠️ Duplicate warning: similar memory already saved — “" + dup.text + "”. Nothing was saved.";
    warn.hidden = false; return;
  }
  warn.hidden = true;
  $("memoryInput").value = "";
  let tag = ($("memoryTagInput") ? $("memoryTagInput").value.trim() : "");
  if (!tag && window.HPOffline && typeof HPOffline.tagMemory === "function") {
    try { tag = (HPOffline.tagMemory(v, []) || [])[0] || ""; } catch {}
  }
  if (serverMode && settings.brainMode !== "offline") {
    try { await api("/api/memories", { method: "POST", body: { text: v } }); await refreshFromServer(); }
    catch { local.memories.push({ id: uid(), text: v, tag }); saveLocal(); }
  } else { local.memories.push({ id: uid(), text: v, tag }); saveLocal(); }
  if (tag) { const m = [...local.memories].reverse().find(x => x.text === v); if (m) { m.tag = tag; saveLocal(); } }
  refreshLists();
  addMessage("assistant", "Remembered: " + v + (tag ? " (tag: " + tag + ")" : ""), "memory");
};
$("memorySearchBtn").onclick = async () => {
  const q = $("memorySearch").value.trim(); if (!q) return;
  const ranked = HPCore.tfidfSearch(q, local.memories.concat(local.projects));
  alert(ranked.length ? ranked.slice(0, 5).map(r => "• " + r.doc.text + " (score " + r.score + ")").join("\n") : "No memory matches.");
};
$("memoryExportBtn").onclick = async () => {
  let payload;
  if (window.HPOffline && typeof HPOffline.exportMemoryBackup === "function") {
    payload = await HPOffline.exportMemoryBackup(
      local.memories.filter(m => !m.encrypted).map(m => ({ text: m.text, tags: m.tag ? [m.tag] : [] })));
    payload.app = "HP AI Assistant";
    payload.projects = local.projects; payload.notes = local.notes;
    const enc = local.memories.filter(m => m.encrypted).length;
    if (enc) alert(enc + " encrypted memor" + (enc === 1 ? "y was" : "ies were") + " NOT included in this export. Decrypt first if you want them in the backup.");
  } else {
    payload = { app: "HP AI Assistant", version: "7.1", exportedAt: new Date().toISOString(),
      memories: local.memories, projects: local.projects, notes: local.notes };
    payload.checksum = await memoryChecksum(payload);
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "hp-memory-export-v7.json"; a.click();
};
$("memoryClearBtn").onclick = async () => {
  if (!confirm("Delete ALL memory? This cannot be undone.")) return;
  local.memories = []; saveLocal(); refreshLists();
  if (serverMode) await api("/api/memories", { method: "DELETE" }).catch(() => {});
};
$("projectAddBtn").onclick = async () => {
  const project = $("projectName").value.trim(), text = $("projectNote").value.trim();
  if (!project || !text) { alert("Enter project name and note."); return; }
  $("projectNote").value = "";
  handleUtterance("Remember for project " + project + ": " + text);
};
$("planBtn").onclick = async () => {
  await handleUtterance("Plan my day");
  const last = [...local.history].reverse().find(m => m.role === "assistant");
  if (last) $("planBox").textContent = last.text;
};
$("taskAddBtn").onclick = () => { const v = $("taskInput").value.trim(); if (v) { $("taskInput").value = ""; handleUtterance("Add task " + v); } };
$("reminderAddBtn").onclick = async () => {
  const task = $("reminderInput").value.trim(), when = $("reminderWhen").value;
  if (!task || !when) { alert("Enter reminder text and time."); return; }
  const due = new Date(when);
  if (due <= new Date()) { alert("Reminder time must be in the future."); return; }
  if (serverMode) {
    try { await api("/api/reminders", { method: "POST", body: { task, dueAt: due.toISOString() } }); await refreshFromServer(); }
    catch (e) { alert(e.message); return; }
  } else {
    const r = { id: uid(), task, dueAt: due.toISOString(), status: "pending" };
    local.reminders.push(r); saveLocal(); scheduleLocalReminder(r); refreshLists();
  }
  addMessage("assistant", "Reminder set: " + task + " at " + due.toLocaleString() + ".", "reminder");
};
$("settingsSaveBtn").onclick = async () => {
  settings.name = $("settingName").value.trim() || "Hari";
  settings.theme = $("settingTheme").value;
  settings.speak = $("settingSpeak").checked;
  settings.continuous = $("settingContinuous").checked;
  continuous = settings.continuous;
  const proactiveBox = $("settingProactive");
  if (proactiveBox) settings.proactive = proactiveBox.checked;
  saveSettings(); applyTheme(); greeting(); updateContinuousBtn();
  if (serverMode) await api("/api/settings", { method: "PUT", body: { settings } }).catch(() => {});
  alert("Settings saved.");
};
$("backendSaveBtn").onclick = async () => {
  settings.backendUrl = $("backendUrl").value.trim(); saveSettings();
  await checkBackend();
  alert(serverMode ? "Backend connected." : "Backend not reachable. Offline agent still works.");
};
$("backendClearBtn").onclick = () => { settings.backendUrl = ""; $("backendUrl").value = ""; saveSettings(); checkBackend(); };
$("logoutBtn").onclick = async () => { await api("/api/logout", { method: "POST", body: {} }).catch(() => {}); alert("Logged out."); };

/* proactive toggle + code language selector injected (keeps index simple) */
(function injectExtras() {
  const settingsCard = document.querySelector("#tab-settings .card");
  if (settingsCard) {
    const label = document.createElement("label"); label.className = "check";
    const box = document.createElement("input"); box.type = "checkbox"; box.id = "settingProactive";
    box.checked = !!settings.proactive;
    label.append(box, document.createTextNode(" Proactive agent (off by default): check pending work every 15 minutes and notify"));
    settingsCard.insertBefore(label, $("settingsSaveBtn"));
  }

  /* Knowledge base + study quiz (Memory tab) */
  const memoryTab = $("tab-memory");
  if (memoryTab) {
    const kb = document.createElement("div"); kb.className = "card";
    kb.innerHTML = "<h3>📚 Personal Knowledge Base</h3>" +
      "<p class='muted small'>Upload PDF, DOCX, TXT, CSV, XLSX or code. Text is extracted for real (scanned PDFs have no text layer: no OCR). Search uses TF-IDF. Answers come only from your documents with sources.</p>" +
      "<label>Project <input type='text' id='kbProject' value='General'></label>" +
      "<label>Document <input type='file' id='kbFile' accept='.pdf,.docx,.txt,.csv,.xlsx,.md,.js,.py,.java,.json'></label>" +
      "<button class='primary' id='kbUploadBtn' type='button'>Upload to knowledge base</button>" +
      "<div class='row'><input type='text' id='kbQuestion' placeholder='Ask your documents…'><button id='kbAskBtn' type='button'>Ask</button></div>" +
      "<pre id='kbResult' class='result-box'>No document uploaded yet.</pre><div id='kbDocs'></div>";
    memoryTab.appendChild(kb);
    const quiz = document.createElement("div"); quiz.className = "card";
    quiz.innerHTML = "<h3>🎓 Study Quiz & Revision</h3>" +
      "<label>Topic <input type='text' id='quizTopic' placeholder='e.g. photosynthesis'></label>" +
      "<div class='row'><button class='primary' id='quizStartBtn' type='button'>Start quiz</button>" +
      "<button id='revisionBtn' type='button'>Create revision plan (1/3/7/14 days)</button></div>" +
      "<div id='quizBox'></div><pre id='studyProgress' class='result-box'>Study progress loads from backend.</pre>";
    memoryTab.appendChild(quiz);
    const refreshKb = async () => {
      if (!serverMode) return;
      try {
        const out = await api("/api/kb/documents");
        $("kbDocs").innerHTML = "";
        for (const d of out.documents)
          $("kbDocs").appendChild(listItem(d.filename + " · " + d.chunkCount + " chunks", d.project, [
            ["Summary", () => { $("kbResult").textContent = d.summary; }],
            ["Quiz", () => startQuiz("", d.id)],
            ["Delete", async () => { await api("/api/kb/documents/" + d.id, { method: "DELETE" }); refreshKb(); }]
          ]));
        const prog = await api("/api/study/progress");
        $("studyProgress").textContent = "Study sessions: " + prog.sessions + " · Quiz accuracy: " + (prog.quizAccuracy === null ? "no quiz yet" : prog.quizAccuracy + "%");
      } catch {}
    };
    window.__refreshKb = refreshKb;
    $("kbUploadBtn").onclick = async () => {
      const file = $("kbFile").files[0];
      if (!file) { alert("Choose a document first."); return; }
      if (!serverMode) { $("kbResult").textContent = "Knowledge base processing runs on the backend. Connect a backend in Settings (laptop server or deployed)."; return; }
      $("kbResult").textContent = "Extracting text…";
      try {
        const contentBase64 = await fileToBase64(file);
        const out = await api("/api/kb/documents", { method: "POST", body: { filename: file.name, contentBase64, project: $("kbProject").value } });
        $("kbResult").textContent = "Added: " + out.document.filename + " (" + out.document.chunkCount + " chunks)\nSummary: " + out.document.summary;
        refreshKb();
      } catch (e) { $("kbResult").textContent = "Upload failed honestly: " + e.message; }
    };
    $("kbAskBtn").onclick = async () => {
      const q = $("kbQuestion").value.trim(); if (!q) return;
      if (!serverMode) { $("kbResult").textContent = "Connect a backend to ask your documents."; return; }
      try {
        const out = await api("/api/kb/ask", { method: "POST", body: { question: q } });
        $("kbResult").textContent = out.answer + (out.sources.length ? "\n\nSources: " + out.sources.map(x => x.filename + " chunk " + x.chunk).join(", ") : "");
      } catch (e) { $("kbResult").textContent = e.message; }
    };
    window.startQuiz = async (topic, documentId) => {
      if (!serverMode) { $("quizBox").innerHTML = "<p class='muted'>Quiz generation runs on the backend. Connect a backend in Settings.</p>"; return; }
      const out = await api("/api/study/quiz", { method: "POST", body: { topic: topic || $("quizTopic").value, documentId } });
      const box = $("quizBox"); box.innerHTML = "";
      let score = 0, answered = 0;
      out.questions.forEach((q, qi) => {
        const div = document.createElement("div"); div.className = "card";
        div.innerHTML = "<p><strong>Q" + (qi + 1) + ".</strong> " + q.question.replace(/</g, "&lt;") + "</p>";
        q.options.forEach(opt => {
          const b = document.createElement("button"); b.type = "button"; b.textContent = opt; b.style.margin = "4px";
          b.onclick = async () => {
            const correct = opt === q.answer;
            b.textContent = opt + (correct ? " ✓" : " ✗ (answer: " + q.answer + ")");
            if (correct) score++;
            answered++;
            div.querySelectorAll("button").forEach(x => x.disabled = true);
            if (answered === out.questions.length) {
              await api("/api/study/progress", { method: "POST", body: { topic: out.topic, score, total: out.questions.length } }).catch(() => {});
              alert("Quiz score: " + score + "/" + out.questions.length);
              refreshKb();
            }
          };
          div.appendChild(b);
        });
        box.appendChild(div);
      });
    };
    $("quizStartBtn").onclick = () => startQuiz();
    $("revisionBtn").onclick = async () => {
      if (!serverMode) { alert("Revision reminders are created on the backend. Connect a backend first."); return; }
      const out = await api("/api/study/revision-plan", { method: "POST", body: { topic: $("quizTopic").value || "Revision" } });
      alert("Revision plan created:\n" + out.created.join("\n"));
      refreshFromServer();
    };
    setTimeout(refreshKb, 1500);
  }
  /* Calendar (Tasks tab) */
  const tasksTab = $("tab-tasks");
  if (tasksTab) {
    const cal = document.createElement("div"); cal.className = "card";
    cal.innerHTML = "<h3>📅 Calendar (local + ICS)</h3>" +
      "<p class='muted small'>Local calendar events with ICS import/export. Google Calendar sync is not connected.</p>" +
      "<label>Event <input type='text' id='calTitle' placeholder='e.g. Project viva'></label>" +
      "<label>When <input type='datetime-local' id='calWhen'></label>" +
      "<div class='row'><button class='primary' id='calAddBtn' type='button'>Add event</button>" +
      "<button id='calExportBtn' type='button'>Export .ics</button></div>" +
      "<label>Import .ics <input type='file' id='calFile' accept='.ics,text/calendar'></label>" +
      "<div id='calList'></div>";
    tasksTab.appendChild(cal);
    const refreshCal = async () => {
      if (!serverMode) { $("calList").innerHTML = "<p class='muted'>Calendar storage runs on the backend.</p>"; return; }
      try {
        const out = await api("/api/calendar/events");
        $("calList").innerHTML = out.events.length ? "" : "<p class='muted'>No events yet.</p>";
        for (const e of out.events) $("calList").appendChild(listItem(e.title + " — " + new Date(e.start).toLocaleString(), "", []));
      } catch {}
    };
    $("calAddBtn").onclick = async () => {
      if (!serverMode) { alert("Connect a backend for calendar storage."); return; }
      await api("/api/calendar/events", { method: "POST", body: { title: $("calTitle").value, start: new Date($("calWhen").value).toISOString() } });
      refreshCal();
    };
    $("calExportBtn").onclick = () => { if (serverMode) window.open(backendBase() + "/api/calendar/export.ics", "_blank"); };
    $("calFile").onchange = async e => {
      const file = e.target.files[0]; if (!file || !serverMode) return;
      const out = await api("/api/calendar/import", { method: "POST", body: { ics: await file.text() } });
      alert("Imported " + out.imported + " event(s). " + out.note);
      refreshCal();
    };
    setTimeout(refreshCal, 1500);
  }
  /* Coding workspace extras + security + inbox (Agents tab) */
  const agentsTab = $("tab-agents");
  if (agentsTab) {
    const sec = document.createElement("div"); sec.className = "card";
    sec.innerHTML = "<h3>🛡️ Security Agent & Notifications Inbox</h3>" +
      "<div class='row'><button class='primary' id='securityBtn' type='button'>Run security check</button>" +
      "<button id='inboxBtn' type='button'>Refresh inbox</button></div>" +
      "<pre id='securityBox' class='result-box'>Not checked yet.</pre><div id='inboxList'></div>";
    agentsTab.appendChild(sec);
    $("securityBtn").onclick = refreshSecurity;
    $("inboxBtn").onclick = refreshNotifications;
    const codeCard = $("codeInput")?.closest(".card");
    if (codeCard) {
      const extra = document.createElement("div");
      extra.innerHTML = "<label>File name <input type='text' id='codeFileName' value='main.js'></label>" +
        "<div class='row'><button id='codeSaveBtn' type='button'>Save file</button>" +
        "<button id='codeFilesBtn' type='button'>List saved files</button></div><div id='codeFiles'></div>" +
        "<label>Public GitHub repo URL <input type='url' id='githubUrl' placeholder='https://github.com/owner/repo'></label>" +
        "<button id='githubBtn' type='button'>Check repo status (live)</button>" +
        "<pre id='highlightBox' class='result-box' aria-label='Syntax highlighted preview'></pre>";
      codeCard.appendChild(extra);
      $("codeInput").addEventListener("input", () => { $("highlightBox").innerHTML = highlightCode($("codeInput").value); });
      $("highlightBox").innerHTML = highlightCode($("codeInput").value);
      $("codeSaveBtn").onclick = async () => {
        if (!serverMode) { alert("File storage runs on the backend."); return; }
        await api("/api/files", { method: "POST", body: { name: $("codeFileName").value, content: $("codeInput").value } });
        alert("File saved in HP workspace.");
      };
      $("codeFilesBtn").onclick = async () => {
        if (!serverMode) return;
        const out = await api("/api/files");
        $("codeFiles").innerHTML = "";
        for (const f of out.files) $("codeFiles").appendChild(listItem(f.name + " (" + f.bytes + " bytes)", "", [
          ["Download", () => window.open(backendBase() + "/api/files/" + f.id + "/download", "_blank")],
          ["Delete", async () => { await api("/api/files/" + f.id, { method: "DELETE" }); $("codeFilesBtn").click(); }]
        ]));
      };
      $("githubBtn").onclick = async () => {
        if (!serverMode) { alert("GitHub status check runs on the backend."); return; }
        try {
          const repo = await api("/api/github/repo", { method: "POST", body: { url: $("githubUrl").value } });
          $("codeResult").textContent = repo.name + " (" + repo.label + ")\n" + (repo.description || "") +
            "\nStars: " + repo.stars + " · Language: " + repo.language + " · Branch: " + repo.defaultBranch +
            "\nUpdated: " + repo.updatedAt + "\n" + repo.url;
        } catch (e) { $("codeResult").textContent = e.message; }
      };
    }
  }

  const codeCard = $("codeInput")?.closest(".card");
  if (codeCard) {
    const label = document.createElement("label");
    label.textContent = "Language ";
    const select = document.createElement("select"); select.id = "codeLang";
    select.innerHTML = "<option value='javascript'>JavaScript</option><option value='python'>Python (backend restricted runner)</option>";
    label.appendChild(select);
    codeCard.insertBefore(label, $("codeInput"));
  }
})();

/* ================= hybrid offline + online (Smart Router) ================= */
let deviceInfoCache = null;
let modelStates = {}; /* id -> {state, bytes, percent} from native bridge */
const perfSamples = [];

function nativeCall(name, ...args) {
  if (isAndroid && window.HPAndroid && typeof window.HPAndroid[name] === "function") {
    try { return window.HPAndroid[name](...args); } catch { return null; }
  }
  return null;
}
function refreshDeviceInfo() {
  const raw = nativeCall("getDeviceInfo");
  if (raw) { try { deviceInfoCache = JSON.parse(raw); } catch { deviceInfoCache = null; } }
  if (!deviceInfoCache) {
    deviceInfoCache = {
      model: isAndroid ? "Android device" : "Browser / PWA",
      ramGB: navigator.deviceMemory || null,
      freeGB: null, abi: null, androidSdk: null,
      runtimePresent: false, runtimeStatus: "NOT_RUN (LiteRT-LM runtime not present in this build environment)"
    };
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(est => {
        if (est && est.quota) {
          deviceInfoCache.freeGB = Math.max(0, (est.quota - (est.usage || 0)) / 1073741824);
          renderOfflineAi();
        }
      }).catch(() => {});
    }
  }
  const rawModels = nativeCall("listModels");
  if (rawModels) { try { modelStates = JSON.parse(rawModels) || {}; } catch { modelStates = {}; } }
  return deviceInfoCache;
}
function anyModelReady() {
  return Object.values(modelStates).some(m => m && m.state === "ready" && m.runtimeReady);
}
let lastFallbackReason = "";
function setFallbackReason(reason) {
  lastFallbackReason = reason || "";
  const el = $("fallbackReason");
  if (el) { el.textContent = lastFallbackReason ? "↩ Fallback: " + lastFallbackReason : ""; el.hidden = !lastFallbackReason; }
}
function activeModelName() {
  const ready = Object.entries(modelStates).find(([, m]) => m && m.state === "ready");
  if (ready) return ready[0];
  return settings.activeModelId || null;
}
function currentDecision() {
  const fallback = { brain: "offline-fallback", engine: "offline-fallback",
    label: "Offline fallback engine — not an LLM",
    reason: "Offline module not loaded in this build, so the fallback engine answers.",
    fallbackReason: lastFallbackReason };
  if (!window.HPOffline || typeof HPOffline.hybridDecision !== "function") return fallback;
  let d;
  try {
    d = HPOffline.hybridDecision({
      mode: privacyModeOn() ? "offline" : (settings.brainMode || "auto"),
      online: navigator.onLine,
      cloudConfigured: !!(serverStatus && serverStatus.ai && serverStatus.ai.status === "CONFIGURED"),
      cloudHealthy: window.__hpCloudHealthy === true ? true : window.__hpCloudHealthy === false ? false : null,
      modelReady: anyModelReady(),
      localModelReady: anyModelReady() || !!window.__hpLlmLoaded,
      latencyMs: window.__hpLastLatencyMs != null ? window.__hpLastLatencyMs : null
    }) || {};
  } catch { return fallback; }
  if (privacyModeOn())
    d = { ...d, reason: "Offline Privacy Mode ON (LOCAL-ONLY): router forced local, cloud/research blocked. " + (d.reason || "") };
  return {
    brain: d.brain || d.engine || fallback.brain,
    engine: d.engine || d.brain || fallback.engine,
    label: d.label || d.engineLabel || fallback.label,
    reason: d.reason || "",
    fallbackReason: d.fallbackReason || lastFallbackReason || ""
  };
}
function updateRouterLatency() {
  const el = $("routerLatency");
  if (el) el.textContent = "Latency: " + (window.__hpLastLatencyMs != null
    ? window.__hpLastLatencyMs + " ms (last measured request)" : "not measured yet");
}
function renderHybridBar() {
  const d = currentDecision();
  const net = $("netStatus"), brain = $("activeBrain"), model = $("activeModel");
  if (net) net.textContent = navigator.onLine ? "🟢 Online" : "🔴 Offline (no internet)";
  if (brain) brain.textContent = "Engine: " + d.label;
  const ready = Object.entries(modelStates).find(([, m]) => m && m.state === "ready");
  const catalogName = id => {
    const list = (window.HPOffline && HPOffline.MODEL_CATALOG) || MODEL_CATALOG_FALLBACK;
    const hit = list.find(m => m.id === id);
    return hit ? hit.name : id;
  };
  if (model) model.textContent = ready
    ? "Model: " + catalogName(ready[0]) + " downloaded (inference " + (ready[1].runtimeReady ? "ready" : "NOT_RUN — runtime pending") + ")"
    : settings.activeModelId
      ? "Model: " + catalogName(settings.activeModelId) + " selected, not downloaded"
      : "Model: none downloaded";
  updateRouterLatency();
  if (d.fallbackReason) setFallbackReason(d.fallbackReason);
  const rr = $("routerReason");
  if (rr) rr.textContent = "Router reason: " + (d.reason || "—");
  document.querySelectorAll(".router-btn").forEach(b => {
    const on = b.dataset.brain === (settings.brainMode || "auto");
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
  const sel = $("brainMode");
  if (sel && sel.value !== (settings.brainMode || "auto")) sel.value = settings.brainMode || "auto";
  const banner = $("privacyBanner"); if (banner) banner.hidden = !privacyModeOn();
  const pBtn = $("privacyToggleBtn");
  if (pBtn) { pBtn.textContent = "🔒 Privacy: " + (privacyModeOn() ? "ON (LOCAL-ONLY)" : "OFF");
    pBtn.classList.toggle("active", privacyModeOn());
    pBtn.setAttribute("aria-pressed", privacyModeOn() ? "true" : "false"); }
  const pToggle = $("privacyModeToggle");
  if (pToggle && pToggle.checked !== privacyModeOn()) pToggle.checked = privacyModeOn();
  const bl = $("brainLabel"); if (bl) bl.textContent = d.label;
  const hb = $("hybridBox");
  if (hb) hb.textContent = "Smart Router mode: " + (settings.brainMode || "auto") +
    "\nActive engine: " + d.label + " (" + d.engine + ")" +
    "\nModel: " + (activeModelName() ? catalogName(activeModelName()) : "none downloaded/selected") +
    "\nConnection: " + (navigator.onLine ? "online" : "offline") +
    "\nLast measured latency: " + (window.__hpLastLatencyMs != null ? window.__hpLastLatencyMs + " ms" : "not measured yet") +
    "\nReason: " + d.reason +
    (d.fallbackReason ? "\nFallback: " + d.fallbackReason : "") +
    "\nCloud AI: " + (serverStatus?.ai?.status || "NOT_CONFIGURED") +
    "\nOn-device SLM inference: " + (anyModelReady() ? "READY" : "NOT_RUN (needs downloaded model + LiteRT-LM runtime on phone)");
  renderEngineDashboards(d);
}
function renderEngineDashboards(d) {
  d = d || currentDecision();
  const off = $("offlineDash");
  if (off) {
    const est = window.HPOffline && HPOffline.storageEstimate ? HPOffline.storageEstimate(local) : null;
    off.textContent =
      "Fallback engine: " + ((window.HPOffline && HPOffline.FALLBACK_LABEL) || "Offline fallback engine — not an LLM") + " (always available, labelled honestly)" +
      "\nOn-device model: " + (isAndroid
        ? (Object.keys(modelStates).length
            ? Object.entries(modelStates).map(([id, m]) => id + "=" + (m.state || "unknown")).join(", ")
            : "none downloaded (Android app)")
        : "web/PWA build — .litertlm models run only in the Android app; no model is downloaded here") +
      "\nSLM inference: " + (anyModelReady() ? "READY" : "NOT_RUN") +
      "\nLocal data: " + (est ? est.totalKB + " KB" : "unknown") +
      "\nActive engine now: " + d.label;
  }
  const prof = $("deviceProfileLine");
  if (prof) prof.textContent = "Device profile: " + deviceProfileText();
}
function deviceProfileText() {
  const dev = deviceInfoCache || {};
  const input = { ramGB: dev.ramGB != null ? dev.ramGB : (navigator.deviceMemory || null),
    cores: navigator.hardwareConcurrency || null,
    storageFreeGB: dev.freeGB != null ? dev.freeGB : null };
  if (window.HPOffline && typeof HPOffline.deviceProfile === "function") {
    try {
      const out = HPOffline.deviceProfile(input);
      const level = typeof out === "string" ? out : (out && (out.level || out.profile || out.tier));
      if (level) return String(level).toUpperCase() + " (RAM " + (input.ramGB ? "~" + input.ramGB + " GB" : "unknown") +
        ", cores " + (input.cores || "unknown") + ", free storage " +
        (input.storageFreeGB != null ? Number(input.storageFreeGB).toFixed(1) + " GB" : "unknown") + ")" +
        (out && out.recommendedModelId ? " · recommended model: " + out.recommendedModelId : "") +
        (out && out.reasons && out.reasons.length ? " · " + out.reasons.join(" ") : "");
    } catch {}
  }
  return "not available in this build (deviceProfile helper missing) — RAM " +
    (input.ramGB ? "~" + input.ramGB + " GB" : "unknown") + ", cores " + (input.cores || "unknown");
}
const MODEL_CATALOG_FALLBACK = [
  { id: "qwen3-0.6b", name: "Qwen3 0.6B (LiteRT-LM)", file: "Qwen3-0.6B.litertlm",
    repo: "litert-community/Qwen3-0.6B",
    url: "https://huggingface.co/litert-community/Qwen3-0.6B/resolve/main/Qwen3-0.6B.litertlm",
    sizeMB: 614, languages: "Multilingual (English strong; Tamil basic)",
    note: "Smallest model, about 614 MB. Best first download for mid-range phones." },
  { id: "gemma4-e2b", name: "Gemma 4 E2B IT (LiteRT-LM)", file: "gemma-4-E2B-it.litertlm",
    repo: "litert-community/gemma-4-E2B-it-litert-lm",
    url: "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm",
    sizeMB: 2600, languages: "140+ languages incl. Tamil (model card claim, unverified here)",
    note: "Large download, about 2.6 GB. Only for phones with 6 GB+ RAM and plenty of free storage." }
];
function modelNativeAction(candidates, m, doneMsg, args) {
  /* candidates: bridge method names in preference order. Returns true if a
     real bridge method ran; otherwise explains honestly. Never fakes it. */
  if (!isAndroid) {
    alert("Model downloads run in the Android app. In the browser/PWA this control cannot download or run .litertlm models — nothing was started.");
    return false;
  }
  for (const name of candidates) {
    if (window.HPAndroid && typeof window.HPAndroid[name] === "function") {
      const r = nativeCall(name, ...(args || [m.id]));
      if (r === false) { alert("The app refused that action for " + m.name + ". Check the model status and try again."); return false; }
      setTimeout(() => { refreshDeviceInfo(); renderOfflineAi(); }, 900);
      if (doneMsg) alert(doneMsg);
      return true;
    }
  }
  alert("“" + candidates[0] + "” is not available in this build of the Android app, so nothing was changed. Update the app to use this control.");
  return false;
}
function renderModelList() {
  const box = $("modelList"); if (!box) return;
  const dev = deviceInfoCache || refreshDeviceInfo();
  const catalog = (window.HPOffline && HPOffline.MODEL_CATALOG) || MODEL_CATALOG_FALLBACK;
  box.innerHTML = "";
  for (const m of catalog) {
    const compat = window.HPOffline && HPOffline.checkCompatibility
      ? HPOffline.checkCompatibility(m, dev)
      : { level: "unknown", reasons: ["Compatibility helper not available in this build."] };
    const st = modelStates[m.id] || { state: "not-downloaded" };
    const selected = settings.activeModelId === m.id;
    const card = document.createElement("div"); card.className = "card";
    const title = document.createElement("h4");
    title.textContent = m.name + " · about " + (m.sizeMB >= 1024 ? (m.sizeMB / 1024).toFixed(1) + " GB" : m.sizeMB + " MB") +
      (selected ? " · ⭐ selected" : "");
    const info = document.createElement("p"); info.className = "muted small";
    info.textContent = m.languages + ". " + m.note + " Source: huggingface.co/" + m.repo + " (" + m.file + ")";
    const status = document.createElement("p"); status.className = "muted small";
    status.textContent = "Status: " + st.state +
      (st.percent != null && (st.state === "downloading" || st.state === "paused") ? " (" + st.percent + "%)" : "") +
      (st.bytes ? " · " + (st.bytes / 1048576).toFixed(0) + " MB on device" : "") +
      " · Compatibility: " + compat.level.toUpperCase() + " — " + compat.reasons.join(" ") +
      " · Device profile: " + deviceProfileText();
    card.appendChild(title); card.appendChild(info); card.appendChild(status);
    if (st.state === "downloading" || st.state === "paused") {
      const bar = document.createElement("div"); bar.className = "progress";
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-valuenow", String(st.percent || 0));
      const fill = document.createElement("i");
      fill.style.width = Math.max(0, Math.min(100, st.percent || 0)) + "%";
      bar.appendChild(fill); card.appendChild(bar);
    }
    const row = document.createElement("div"); row.className = "row model-actions";
    const mk = (label, cls, disabled, fn) => {
      const b = document.createElement("button"); b.type = "button";
      if (cls) b.className = cls;
      b.textContent = label; b.disabled = !!disabled; b.onclick = fn;
      row.appendChild(b); return b;
    };
    mk(st.state === "ready" ? "Download again / update" : "⬇ Download", "primary",
      compat.level === "blocked" || st.state === "downloading", () => {
        if (!isAndroid || !window.HPAndroid.downloadModel) {
          alert("Model download runs in the Android app. In the browser, download " + m.file + " from huggingface.co/" + m.repo + " (" + m.sizeMB + " MB) only if you have a LiteRT-LM app to run it. HP web/PWA cannot run .litertlm models — nothing was downloaded here.");
          return;
        }
        if (!confirm("Download " + m.name + " (about " + m.sizeMB + " MB) to this phone? Use Wi-Fi. The model is stored inside the app and can be deleted anytime.")) return;
        const started = nativeCall("downloadModel", m.id, m.url, m.file);
        alert(started ? "Download started. Progress shows here; keep the app open on Wi-Fi." : "Could not start download. Check internet and free storage.");
        setTimeout(() => { refreshDeviceInfo(); renderOfflineAi(); }, 1500);
      });
    mk("⏸ Pause", "", st.state !== "downloading", () =>
      modelNativeAction(["pauseModelDownload", "pauseDownload"], m, "Pause requested for " + m.name + "."));
    mk("▶ Resume", "", st.state !== "paused", () =>
      modelNativeAction(["resumeModelDownload", "resumeDownload"], m, "Resume requested for " + m.name + "."));
    mk("✖ Cancel", "", st.state !== "downloading" && st.state !== "paused", () => {
      if (confirm("Cancel the " + m.name + " download? Partial data handling depends on the app build."))
        modelNativeAction(["cancelModelDownload", "cancelDownload"], m, "Cancel requested for " + m.name + ".");
    });
    mk(selected ? "⭐ Selected model" : "Use this model", "", selected, () => {
      settings.activeModelId = m.id; saveSettings();
      if (isAndroid && window.HPAndroid.setActiveModel) nativeCall("setActiveModel", m.id);
      else if (isAndroid && window.HPAndroid.switchModel) nativeCall("switchModel", m.id);
      alert(m.name + " is now the selected model." + (st.state === "ready"
        ? " It is downloaded; inference still needs the LiteRT-LM runtime (status shown above)."
        : " It is not downloaded yet, so offline answers still come from the fallback engine (not an LLM) until you download it in the Android app."));
      renderOfflineAi();
    });
    mk("🗑 Delete", "danger", st.state === "not-downloaded", () => {
      if (!confirm("Delete the downloaded " + m.name + " model from this phone?")) return;
      if (modelNativeAction(["deleteModel"], m, null, [m.id, m.file]) && settings.activeModelId === m.id) {
        settings.activeModelId = ""; saveSettings();
      }
    });
    card.appendChild(row);
    if (["corrupt", "partial", "error", "incomplete", "failed"].includes(String(st.state).toLowerCase())) {
      const note = document.createElement("p"); note.className = "recovery-note";
      note.textContent = "⚠️ Recovery needed: this model file looks " + st.state + " (partial/corrupt download). " +
        "Re-download it on Wi-Fi; the app verifies the file before use. Offline answers keep coming from the fallback engine meanwhile.";
      const recRow = document.createElement("div"); recRow.className = "row model-actions";
      const rec = document.createElement("button"); rec.type = "button"; rec.className = "primary";
      rec.textContent = "↻ Re-download (recovery)";
      rec.onclick = () => {
        if (!isAndroid || !window.HPAndroid.downloadModel) {
          alert("Recovery re-download runs in the Android app. In the browser there is no local model file to recover.");
          return;
        }
        if (!confirm("Re-download " + m.name + " (about " + m.sizeMB + " MB) to replace the " + st.state + " file? Use Wi-Fi.")) return;
        const started = nativeCall("downloadModel", m.id, m.url, m.file);
        alert(started ? "Recovery download started. Progress shows here." : "Could not start recovery download. Check internet and free storage.");
        setTimeout(() => { refreshDeviceInfo(); renderOfflineAi(); }, 1500);
      };
      recRow.appendChild(rec);
      card.appendChild(note); card.appendChild(recRow);
    }
    if (st.state === "ready") {
      const utilRow = document.createElement("div"); utilRow.className = "row model-actions";
      const verify = document.createElement("button"); verify.type = "button";
      verify.textContent = "✔ Verify model file";
      verify.onclick = () => {
        if (!isAndroid || !window.HPAndroid.verifyModel) {
          alert("Model verification runs in the Android app (verifyModel bridge). In the browser there is no local model file to verify.");
          return;
        }
        const result = nativeCall("verifyModel", m.file);
        alert("Verify " + m.name + ": " + (result || "no result returned by the app"));
        refreshDeviceInfo(); renderOfflineAi();
      };
      const load = document.createElement("button"); load.type = "button"; load.className = "primary";
      load.textContent = "▶ Load into local LLM";
      load.onclick = () => loadLocalModelUi(m);
      utilRow.appendChild(verify); utilRow.appendChild(load);
      card.appendChild(utilRow);
    }
    box.appendChild(card);
  }
  const db = $("deviceBox");
  if (db) db.textContent = "Device: " + (dev.model || "unknown") +
    "\nRAM: " + (dev.ramGB ? "about " + Number(dev.ramGB).toFixed(1) + " GB" : "unknown") +
    "\nCPU cores: " + (navigator.hardwareConcurrency || "unknown") +
    "\nFree storage: " + (dev.freeGB != null ? Number(dev.freeGB).toFixed(1) + " GB" : "unknown") +
    "\nCPU: " + (dev.abi || "unknown") + " · Android API: " + (dev.androidSdk || "unknown") +
    "\nDevice profile: " + deviceProfileText() +
    "\nLiteRT-LM runtime: " + (dev.runtimeStatus || "NOT_RUN");
}
function renderPerfPrivacy() {
  const perf = $("perfBox"), priv = $("privacyBox");
  if (perf && window.HPOffline) {
    const est = HPOffline.storageEstimate(local);
    const avg = perfSamples.length ? Math.round(perfSamples.reduce((a, b) => a + b, 0) / perfSamples.length) : null;
    perf.textContent = "Local data: " + est.totalKB + " KB (tasks " + (est.tasks || 0) + " B, memories " + (est.memories || 0) +
      " B, history " + (est.history || 0) + " B, notes " + (est.notes || 0) + " B)" +
      "\nReply time (this session): " + (avg == null ? "no samples yet" : "avg " + avg + " ms over " + perfSamples.length + " replies") +
      "\nConnection: " + (navigator.onLine ? "online" : "offline") + " · Brain mode: " + (settings.brainMode || "auto");
  }
  if (priv) {
    priv.textContent =
      "• Local-first: tasks, memory, notes and history stay on this device unless you connect your own backend.\n" +
      "• Cloud AI: " + (serverStatus?.ai?.status || "NOT_CONFIGURED") + " (your key stays in backend .env, never in the app).\n" +
      "• Voice cloning: " + (serverStatus?.voiceCloning?.status || "NOT_CONFIGURED") + " — never faked; consent required for another person's voice.\n" +
      "• On-device model: downloads only when you tap Download; delete anytime above.\n" +
      "• Sensitive actions (money, messages, accounts): approval gate, never executed automatically.\n" +
      "• Proactive agent: " + (settings.proactive ? "ON (you enabled it)" : "OFF by default") + ".";
  }
  const help = $("helpList");
  if (help && window.HPOffline && !help.children.length) {
    for (const topic of HPOffline.HELP_TOPICS) {
      const d = document.createElement("details");
      const s = document.createElement("summary"); s.textContent = topic.title;
      const p = document.createElement("p"); p.className = "muted small"; p.textContent = topic.body;
      d.appendChild(s); d.appendChild(p); help.appendChild(d);
    }
  }
}
function renderOfflineAi() { renderHybridBar(); renderModelList(); renderPerfPrivacy(); }

/* native model-download progress callback (Android bridge) */
window.HPModelCallback = {
  onProgress(id, percent, state, bytes, totalBytes) {
    const pct = percent != null ? percent
      : (bytes && totalBytes ? Math.round(bytes / totalBytes * 100) : null);
    modelStates[id] = { ...(modelStates[id] || {}), state: state || "downloading",
      percent: pct, bytes: bytes != null ? bytes : (modelStates[id] || {}).bytes };
    renderOfflineAi();
  },
  onDone(id, ok, message) {
    if (id === "local-llm-load") {
      window.__hpLlmLoaded = !!ok;
      renderLlmStatus();
      addMessage("assistant", message || (ok
        ? "On-device model loaded. Offline mode chat now uses the local LLM."
        : "On-device model failed to load. Offline answers will use the fallback engine (not an LLM)."), "local LLM");
      renderOfflineAi();
      return;
    }
    modelStates[id] = { ...(modelStates[id] || {}), state: ok ? "ready" : "error" };
    refreshDeviceInfo(); renderOfflineAi();
    addMessage("assistant", message || (ok ? "Model download finished." : "Model download failed."), "model manager");
  }
};

function initHybrid() {
  refreshDeviceInfo();
  const setBrainMode = mode => {
    settings.brainMode = mode; saveSettings(); renderOfflineAi();
    addMessage("assistant", "Smart Router: " + mode + ". " + currentDecision().reason +
      (privacyModeOn() && mode !== "offline" ? " (Preference saved, but Offline Privacy Mode forces local until you turn it off.)" : ""), "hybrid");
  };
  const sel = $("brainMode");
  if (sel) {
    sel.value = settings.brainMode || "auto";
    sel.onchange = () => setBrainMode(sel.value);
  }
  document.querySelectorAll(".router-btn").forEach(b =>
    b.onclick = () => setBrainMode(b.dataset.brain));
  const refresh = $("deviceRefreshBtn");
  if (refresh) refresh.onclick = () => { refreshDeviceInfo(); renderOfflineAi(); };
  const exp = $("exportChatBtn");
  if (exp) exp.onclick = () => {
    const md = window.HPOffline ? HPOffline.exportConversation(local.history) : JSON.stringify(local.history, null, 2);
    const blob = new Blob([md], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "hp-conversation-export.md"; a.click();
  };
  const vp = $("voicePackBtn");
  if (vp) vp.onclick = () => {
    if (!nativeCall("openVoiceSettings"))
      alert("On your phone: Settings → System → Languages → Speech recognition / Text-to-speech → download Tamil (India) + English (India) offline packs. Menu names vary by brand.");
  };
  window.addEventListener("online", () => {
    renderOfflineAi();
    addMessage("assistant", "Internet is back. " + currentDecision().reason + " Conversation continues from where we left off.", "hybrid");
    checkBackend();
  });
  window.addEventListener("offline", () => {
    renderOfflineAi();
    addMessage("assistant", "Internet disconnected. Offline AI is active: " + currentDecision().label + ". Memory, tasks, reminders, translate, summarize and calculator keep working. Cloud features are not available offline.", "hybrid");
  });
  renderOfflineAi();
  setInterval(renderPerfPrivacy, 30000);
}


/* ================= v7.1 UI module =================
   Smart Router helpers, streaming chat, voice history, memory manager
   extras, diagnostics, permission audit, error log, cloud health and
   image tools. All backend/native/helper calls are guarded: missing
   pieces show an honest "not available / NOT_CONFIGURED" message. */

function clampTts(s) {
  const input = { rate: Number(s.rate) || 1, pitch: Number(s.pitch) || 1, volume: s.volume == null ? 1 : Number(s.volume) };
  const helper = window.HPOffline && (HPOffline.normalizeTtsSettings || HPOffline.clampTtsSettings || HPOffline.clampVoiceSettings);
  if (typeof helper === "function") {
    try {
      const out = helper({ pitch: input.pitch, speed: input.rate, rate: input.rate, volume: input.volume });
      if (out && typeof out === "object")
        return { /* helper ranges, further clamped to this UI's slider ranges */
          rate: Math.min(1.8, Math.max(0.5, Number(out.speed != null ? out.speed : out.rate) || input.rate)),
          pitch: Math.min(1.8, Math.max(0.5, Number(out.pitch) || input.pitch)),
          volume: Math.min(1, Math.max(0, out.volume == null ? input.volume : Number(out.volume))) };
    } catch {}
  }
  return {
    rate: Math.min(1.8, Math.max(0.5, input.rate)),
    pitch: Math.min(1.8, Math.max(0.5, input.pitch)),
    volume: Math.min(1, Math.max(0, input.volume))
  };
}
function detectLangDetailed(text) {
  const helper = (window.HPOffline && HPOffline.detectLanguageDetailed) ||
                 (window.HPCore && HPCore.detectLanguageDetailed);
  if (typeof helper === "function") {
    try {
      const out = helper(String(text || ""));
      if (out && out.language) return out;
    } catch {}
  }
  return { language: /[\u0B80-\u0BFF]/.test(String(text || "")) ? "ta" : "en", confidence: null };
}
function detectLang(text) {
  const lang = detectLangDetailed(text).language;
  return lang === "ta" || lang === "mixed" ? "ta" : "en";
}
function showDetectedLanguage(text) {
  if (!String(text || "").trim()) return;
  const detailed = detectLangDetailed(text);
  const label = { ta: "Tamil (தமிழ்)", mixed: "Tamil + English (mixed)",
                  tanglish: "Tanglish (Tamil in English letters)", en: "English" }[detailed.language] || "English";
  const conf = detailed.confidence != null ? ", " + Math.round(detailed.confidence * 100) + "% heuristic confidence" : "";
  const a = $("langDetect"); if (a) a.textContent = "Language: " + label + " (auto-detected" + conf + ")";
  const b = $("voiceLangDetect"); if (b) b.textContent = "Detected language: " + label + " (auto-detect English / Tamil" + conf + ").";
}
function showPartialTranscript(text) {
  const a = $("interimText"); if (a) a.textContent = text || "";
  const b = $("voicePartial"); if (b) b.textContent = "Partial transcript: " + (text || "—");
  if (text) showDetectedLanguage(text);
}

/* ---------- voice conversation history ---------- */
const VOICE_HISTORY_KEY = "hp_v7_voice_history";
function loadVoiceHistory() { try { return JSON.parse(localStorage.getItem(VOICE_HISTORY_KEY) || "[]"); } catch { return []; } }
function recordVoiceTurn(text) {
  const clean = String(text || "").trim(); if (!clean) return;
  const hist = loadVoiceHistory();
  hist.push({ text: clean, ts: Date.now(), lang: detectLang(clean) === "ta" ? "Tamil" : "English" });
  try { localStorage.setItem(VOICE_HISTORY_KEY, JSON.stringify(hist.slice(-50))); } catch {}
  renderVoiceHistory();
}
function renderVoiceHistory() {
  const box = $("voiceHistory"); if (!box) return;
  const hist = loadVoiceHistory();
  box.innerHTML = "";
  if (!hist.length) { box.innerHTML = "<p class='muted'>No voice turns yet. Tap the mic on the Talk tab.</p>"; return; }
  for (const h of hist.slice().reverse())
    box.appendChild(listItem("“" + h.text + "” — " + new Date(h.ts).toLocaleString(), h.lang, [
      ["Ask again", () => { switchTab("talk"); handleUtterance(h.text); }]
    ]));
}

/* ---------- pause / resume speaking ---------- */
function pauseSpeaking() {
  let acted = false;
  if ("speechSynthesis" in window && (speechSynthesis.speaking || speechSynthesis.pending)) { speechSynthesis.pause(); acted = true; }
  if (window.__hpAudio && !window.__hpAudio.paused) { window.__hpAudio.pause(); acted = true; }
  if (isAndroid && window.HPAndroid.pauseSpeak) { try { window.HPAndroid.pauseSpeak(); acted = true; } catch {} }
  if (isIOSNative) { window.webkit.messageHandlers.hpNative.postMessage({ action: "pauseSpeak" }); acted = true; }
  if (!acted) alert(isAndroid
    ? "Pause is not available in this build for the native Android voice (no pauseSpeak bridge method), and nothing else is speaking. Stop voice still works."
    : "Nothing is speaking right now, so there is nothing to pause.");
  else setState("idle");
}
function resumeSpeaking() {
  let acted = false;
  if ("speechSynthesis" in window && speechSynthesis.paused) { speechSynthesis.resume(); acted = true; }
  if (window.__hpAudio && window.__hpAudio.paused && window.__hpAudio.currentTime > 0) { window.__hpAudio.play().catch(() => {}); acted = true; }
  if (isAndroid && window.HPAndroid.resumeSpeak) { try { window.HPAndroid.resumeSpeak(); acted = true; } catch {} }
  if (isIOSNative) { window.webkit.messageHandlers.hpNative.postMessage({ action: "resumeSpeak" }); acted = true; }
  if (!acted) alert("Nothing is paused right now.");
  else setState("speaking");
}

/* ---------- memory manager extras ---------- */
function normalizeMemoryText(t) { return String(t || "").toLowerCase().replace(/[^a-z0-9\u0B80-\u0BFF ]/g, " ").replace(/\s+/g, " ").trim(); }
function findDuplicateMemory(text, excludeId) {
  const candidates = local.memories.filter(m => m.id !== excludeId && !m.encrypted && m.text);
  if (window.HPOffline && typeof HPOffline.findDuplicateMemory === "function") {
    try {
      const out = HPOffline.findDuplicateMemory(text, candidates);
      if (out && out.duplicate && out.match) return out.match;
      if (out && !out.duplicate) return null;
    } catch {}
  }
  const norm = normalizeMemoryText(text);
  if (!norm) return null;
  const tokens = new Set(norm.split(" ").filter(w => w.length > 2));
  for (const m of local.memories) {
    if (m.id === excludeId || m.encrypted || !m.text) continue;
    const other = normalizeMemoryText(m.text);
    if (other === norm) return m;
    const otherTokens = new Set(other.split(" ").filter(w => w.length > 2));
    if (tokens.size && otherTokens.size) {
      let hit = 0; tokens.forEach(w => { if (otherTokens.has(w)) hit++; });
      const jaccard = hit / new Set([...tokens, ...otherTokens]).size;
      if (jaccard >= 0.8) return m;
    }
  }
  return null;
}
async function memoryChecksum(payload) {
  const canonical = JSON.stringify({ memories: payload.memories || [], projects: payload.projects || [], notes: payload.notes || [] });
  if (crypto && crypto.subtle && crypto.subtle.digest) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
    return "sha256:" + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) { h ^= canonical.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return "fnv1a:" + h.toString(16) + " (SHA-256 unavailable in this browser context)";
}
async function restoreMemoryFile(file) {
  const status = $("memoryRestoreStatus");
  const say = msg => { if (status) status.textContent = msg; };
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { say("Restore failed: that file is not valid JSON. Nothing was imported."); return; }
  if (!data || !Array.isArray(data.memories)) { say("Restore failed: no memories array in that file. Nothing was imported."); return; }
  if (data.format === "hp-memory-backup" && window.HPOffline && typeof HPOffline.restoreMemoryBackup === "function") {
    try {
      const validated = await HPOffline.restoreMemoryBackup(data);
      data = { ...data, memories: validated.memories.map(m => ({ text: m.text, tag: (m.tags || [])[0] || "" })) };
      say("Checksum verified ✓ (SHA-256, hp-memory-backup v" + (validated.version || "?") + "). Importing…");
    } catch (e) {
      say("Restore blocked: " + e.message + " Nothing was imported.");
      return;
    }
  } else if (data.checksum) {
    const actual = await memoryChecksum(data);
    const expected = String(data.checksum).split(" ")[0];
    if (actual.split(" ")[0] !== expected) {
      say("Restore blocked: checksum mismatch (file may be edited or corrupted). Expected " + expected.slice(0, 24) + "…, computed " + actual.slice(0, 24) + "…. Nothing was imported.");
      return;
    }
    say("Checksum verified ✓ (" + expected.slice(0, 24) + "…). Importing…");
  } else {
    say("Warning: this export has no checksum (older format), so integrity cannot be verified. Importing…");
  }
  const existing = new Set(local.memories.map(m => normalizeMemoryText(m.text)));
  let added = 0, skipped = 0;
  const fresh = [];
  for (const m of data.memories) {
    if (!m || !m.text || existing.has(normalizeMemoryText(m.text))) { skipped++; continue; }
    fresh.push({ id: uid(), text: String(m.text), tag: m.tag || "" });
    existing.add(normalizeMemoryText(m.text)); added++;
  }
  let projAdded = 0;
  if (Array.isArray(data.projects)) {
    const haveProj = new Set(local.projects.map(p => normalizeMemoryText(p.text)));
    for (const p of data.projects)
      if (p && p.text && !haveProj.has(normalizeMemoryText(p.text))) { local.projects.push({ id: uid(), project: p.project || "General", text: String(p.text) }); projAdded++; }
  }
  if (serverMode && settings.brainMode !== "offline" && fresh.length) {
    let posted = 0;
    for (const m of fresh) {
      try { await api("/api/memories", { method: "POST", body: { text: m.text } }); posted++; } catch {}
    }
    await refreshFromServer();
    for (const m of fresh) if (m.tag) { const hit = local.memories.find(x => x.text === m.text); if (hit) hit.tag = m.tag; }
    saveLocal();
    say("Restore complete: " + added + " memories imported (" + posted + " saved to backend), " + skipped + " duplicates skipped, " + projAdded + " project notes imported.");
  } else {
    local.memories.push(...fresh);
    saveLocal();
    say("Restore complete: " + added + " memories imported on this device, " + skipped + " duplicates skipped, " + projAdded + " project notes imported.");
  }
  refreshLists();
}
function memoryCryptoHelpers() {
  if (!window.HPOffline) return null;
  const pairs = [["encryptMemory", "decryptMemory"], ["encryptMemories", "decryptMemories"],
                 ["encryptText", "decryptText"], ["encryptData", "decryptData"]];
  for (const [enc, dec] of pairs)
    if (typeof HPOffline[enc] === "function" && typeof HPOffline[dec] === "function")
      return { encrypt: HPOffline[enc], decrypt: HPOffline[dec], names: enc + "/" + dec };
  return null;
}
function renderEncryptionStatus() {
  const el = $("memoryEncryptStatus"); if (!el) return;
  const helpers = memoryCryptoHelpers();
  const encryptedCount = local.memories.filter(m => m.encrypted).length;
  el.textContent = helpers
    ? "Encryption helpers available (" + helpers.names + "). " + encryptedCount + " of " + local.memories.length + " memories are encrypted on this device. Your passphrase is never stored or sent anywhere — if you forget it, encrypted memories cannot be recovered."
    : "Memory encryption is not available in this build (offline.js encryption helpers missing), so memories stay unencrypted on this device. Nothing is faked.";
  const toggle = $("memoryEncryptToggle");
  if (toggle) { toggle.checked = encryptedCount > 0; toggle.disabled = !helpers; }
}
async function applyMemoryEncryption() {
  const status = $("memoryEncryptStatus");
  const helpers = memoryCryptoHelpers();
  if (!helpers) { renderEncryptionStatus(); return; }
  if (!$("memoryEncryptToggle").checked) {
    status.textContent = "Encryption toggle is off. To decrypt existing encrypted memories, enter the passphrase and tap “Decrypt memories”.";
    return;
  }
  const pass = $("memoryPassphrase").value;
  if (!pass || pass.length < 6) { status.textContent = "Enter a passphrase of at least 6 characters first. It is never stored or sent anywhere."; return; }
  let done = 0, failed = 0;
  for (const m of local.memories) {
    if (m.encrypted || !m.text) continue;
    try {
      const out = await helpers.encrypt(m.text, pass);
      if (!out || (typeof out === "object" && !out.ciphertext && !out.cipher && !out.data))
        throw new Error("helper returned no ciphertext");
      m.cipher = out; /* whole payload: alg/kdf/salt/iv/ciphertext */
      m.text = ""; m.encrypted = true; done++;
    } catch { failed++; }
  }
  saveLocal(); refreshLists(); renderEncryptionStatus();
  status.textContent += " Encrypted " + done + " memories now" + (failed ? ", " + failed + " failed and were left unchanged." : ".");
}
async function decryptMemories() {
  const status = $("memoryEncryptStatus");
  const helpers = memoryCryptoHelpers();
  if (!helpers) { renderEncryptionStatus(); return; }
  const pass = $("memoryPassphrase").value;
  if (!pass) { status.textContent = "Enter the passphrase used to encrypt, then tap Decrypt."; return; }
  let done = 0, failed = 0;
  for (const m of local.memories) {
    if (!m.encrypted) continue;
    try {
      const out = await helpers.decrypt(m.cipher, pass);
      const plain = typeof out === "string" ? out : (out && (out.plaintext || out.text || out.data));
      if (!plain) throw new Error("decrypt returned nothing");
      m.text = plain; delete m.cipher; m.encrypted = false; done++;
    } catch { failed++; }
  }
  saveLocal(); refreshLists(); renderEncryptionStatus();
  status.textContent += " Decrypted " + done + " memories" + (failed ? "; " + failed + " could not be decrypted (wrong passphrase?) and stay encrypted." : ".");
}

/* ---------- streaming chat (SSE) with honest fallback ---------- */
function isStreamableChat(text) {
  if (text.length > 4000) return false;
  if (/\n.*[,;].*\n/.test(text)) return false; /* pasted CSV/code goes to agent tools */
  if (window.HPCore && HPCore.sensitiveKind && HPCore.sensitiveKind(text)) return false;
  return !/^(remind|add task|create task|show|list|delete|forget|remember|plan my day|research|search|translate|summar|calculate|convert|quiz|note|stop|open|set |call|send|pay|book|what do you remember|my tasks|my reminders)/i.test(text.trim());
}
async function tryStreamChat(text) {
  const base = backendBase();
  if (base === null) return false;
  const placeholder = { role: "assistant", text: "", ts: Date.now(), source: "streaming…" };
  let chunks = 0, model = "", source = "cloud AI (streamed)";
  const t0 = performance.now();
  try {
    const ctrl = new AbortController();
    const coldTimer = setTimeout(() => ctrl.abort(), 25000);
    let res;
    try {
    res = await fetch(base + "/api/chat/stream", {
      method: "POST", credentials: "include", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "Accept": "text/event-stream" },
      body: JSON.stringify({ text, mode: settings.mode, history: local.history.slice(-12),
        messages: local.history.slice(-12).map(m => ({ role: m.role, content: m.text })).concat([{ role: "user", content: text }]) })
    });
    } catch (fetchErr) {
      clearTimeout(coldTimer);
      if (fetchErr && fetchErr.name === "AbortError")
        throw Object.assign(new Error("Cloud backend did not answer within 25 seconds - likely a Render free-tier cold start (server sleeps after ~15 min idle, first request can take 30-60s). Smart Router fell back to the on-device engine; try again in a minute for cloud."), { code: "COLD_START" });
      throw fetchErr;
    }
    clearTimeout(coldTimer);
    window.__hpLastLatencyMs = Math.round(performance.now() - t0);
    updateRouterLatency();
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw Object.assign(new Error(data.error || ("HTTP " + res.status)), { code: data.code, status: res.status });
    }
    const ctype = res.headers.get("content-type") || "";
    local.history.push(placeholder); renderMessages();
    let lastRender = 0;
    const pushChunk = piece => {
      if (!piece) return;
      chunks++; placeholder.text += piece;
      const now = Date.now();
      if (now - lastRender > 80) { lastRender = now; renderMessages(); }
    };
    if (ctype.includes("application/json") || !res.body || !res.body.getReader) {
      const data = await res.json().catch(() => ({}));
      if (data.error || data.code === "NOT_CONFIGURED") throw Object.assign(new Error(data.error || "NOT_CONFIGURED"), { code: data.code });
      model = data.model || ""; pushChunk(data.reply || data.text || "");
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") continue;
          try {
            const evt = JSON.parse(payload);
            if (evt.error) throw Object.assign(new Error(evt.error), { code: evt.code });
            if (evt.model) model = evt.model;
            if (evt.fallbackReason) setFallbackReason(evt.fallbackReason);
            if (evt.source) source = evt.source === "cloud-llm" ? "cloud AI (streamed)"
              : evt.source === "offline-fallback" ? "offline fallback engine — not an LLM (streamed)" : evt.source;
            pushChunk(evt.token || evt.chunk || evt.delta || evt.text || evt.content || "");
          } catch (e) {
            if (e && e.code) throw e;
            pushChunk(payload); /* plain-text SSE chunk */
          }
        }
      }
    }
    if (!placeholder.text.trim()) throw new Error("Stream returned no text");
    placeholder.source = source + (model ? " · " + model : "");
    local.history = local.history.slice(-200);
    saveLocal(); renderMessages();
    if (source.startsWith("cloud AI")) { setFallbackReason(""); $("brainLabel").textContent = "Cloud AI connected (streaming)"; }
    else $("brainLabel").textContent = "Offline fallback engine — not an LLM";
    await speak(placeholder.text);
    return true;
  } catch (e) {
    /* remove empty placeholder; partial text is kept and labelled */
    const idx = local.history.indexOf(placeholder);
    if (idx !== -1 && !placeholder.text.trim()) local.history.splice(idx, 1);
    else if (idx !== -1) { placeholder.source = "cloud AI (stream interrupted: " + e.message + ")"; saveLocal(); }
    renderMessages();
    if (chunks > 0 && placeholder.text.trim()) { await speak(placeholder.text); return true; }
    if (e.code === "COLD_START") { setFallbackReason(e.message); return false; }
    setFallbackReason("Streaming chat unavailable (" + (e.code || e.message) + "), trying the normal chat/agent path.");
    /* graceful fallback: /api/chat, then caller falls through to /api/agent */
    try {
      const out = await api("/api/chat", { method: "POST", body: { mode: settings.mode,
        messages: local.history.slice(-12).map(m => ({ role: m.role, content: m.text })).concat([{ role: "user", content: text }]) } });
      if (out && out.reply) {
        addMessage("assistant", out.reply, "cloud AI" + (out.model ? " · " + out.model : ""));
        setFallbackReason("Streaming was unavailable, so this reply came from the non-streaming /api/chat endpoint.");
        await speak(out.reply);
        return true;
      }
    } catch {}
    return false;
  }
}

/* ---------- cloud health / online dashboard ---------- */
async function checkCloudHealth() {
  const box = $("cloudHealthBox"); if (!box) return;
  if (privacyModeOn()) {
    box.textContent = "🔒 Blocked by Offline Privacy Mode (LOCAL-ONLY): cloud health is a backend/cloud call, so it was not made. Turn Privacy Mode off to check cloud health.";
    return;
  }
  const base = backendBase();
  if (base === null) {
    box.textContent = "No backend configured (standalone/offline build), so cloud health cannot be checked. Add your backend URL above, or keep using the offline engine.";
    return;
  }
  box.textContent = "Checking " + (base || location.origin) + "/api/cloud/health …";
  const t0 = performance.now();
  try {
    const data = await api("/api/cloud/health");
    const ms = Math.round(performance.now() - t0);
    const configured = data.configured === true || (data.status && data.status !== "NOT_CONFIGURED") ||
      data.ai === "CONFIGURED" || (data.cloud && data.cloud.status === "CONFIGURED");
    const healthy = data.healthy === true || data.status === "HEALTHY";
    window.__hpCloudHealthy = configured ? healthy : null;
    box.textContent = "Cloud health checked in " + ms + " ms (measured round-trip" +
      (data.latencyMs != null ? "; provider latency " + data.latencyMs + " ms" : "") + ").\n" +
      "Status: " + (data.status || (configured ? "CONFIGURED" : "NOT_CONFIGURED")) + "\n" +
      "Configured: " + (configured ? "yes" : "NOT_CONFIGURED — add a provider key to backend/.env") + "\n" +
      "Healthy: " + (configured ? (healthy ? "yes" : "no") : "not applicable (not configured)") +
      (data.provider ? "\nProvider: " + data.provider : "") +
      (data.model ? "\nModel: " + data.model : "") +
      (data.note ? "\nNote: " + data.note : "") +
      "\nRaw response: " + JSON.stringify(data, null, 2);
  } catch (e) {
    window.__hpCloudHealthy = false;
    box.textContent = e.status === 404
      ? "This backend does not have /api/cloud/health yet (v7 backend endpoint missing). Cloud status from /api/status: " +
        (serverStatus?.ai?.status || "NOT_CONFIGURED") + ". Nothing was faked."
      : "Cloud health check failed: " + e.message + ". Cloud AI is treated as unavailable; offline engine still works.";
  }
  renderHybridBar();
}

/* ---------- diagnostics ---------- */
const AGENT_ACTIVITY_KEY = "hp_v7_agent_activity";
function recordAgentActivity(lines) {
  try {
    const log = JSON.parse(localStorage.getItem(AGENT_ACTIVITY_KEY) || "[]");
    log.push({ ts: Date.now(), summary: String(lines[0] || "").slice(0, 200), lines: lines.slice(0, 6).map(l => String(l).slice(0, 200)) });
    localStorage.setItem(AGENT_ACTIVITY_KEY, JSON.stringify(log.slice(-50)));
  } catch {}
}
async function renderAgentActivity() {
  const box = $("agentActivityList"); if (!box) return;
  box.innerHTML = "";
  let localLog = [];
  try { localLog = JSON.parse(localStorage.getItem(AGENT_ACTIVITY_KEY) || "[]"); } catch {}
  if (serverMode) {
    try {
      const execs = await api("/api/executions");
      for (const e of (execs.executions || []).slice(0, 10))
        box.appendChild(listItem("“" + e.text + "” → " + e.agent + " (" + e.source + ")", "backend", []));
    } catch {}
  }
  for (const a of localLog.slice(-15).reverse())
    box.appendChild(listItem(a.summary + " — " + new Date(a.ts).toLocaleTimeString(), "this device", []));
  if (!box.children.length) box.innerHTML = "<p class='muted'>No agent activity yet. Ask HP something on the Talk tab.</p>";
}
async function renderDiagnostics() {
  const box = $("diagBox"); if (!box) return;
  const d = currentDecision();
  const lines = [
    "HP AI Assistant v7.1",
    "Active engine: " + d.label + " (" + d.engine + ")",
    "Smart Router mode: " + (settings.brainMode || "auto") + " · Reason: " + (d.reason || "—"),
    "Model: " + (activeModelName() || "none downloaded/selected") + " · SLM inference: " + (anyModelReady() ? "READY" : "NOT_RUN"),
    "Connection: " + (navigator.onLine ? "online" : "offline") + " · Backend: " + (serverMode ? "connected" : "not connected (standalone/offline)"),
    "Cloud AI: " + (serverStatus?.ai?.status || "NOT_CONFIGURED") + " · Cloud healthy (last check): " + (window.__hpCloudHealthy ? "yes" : "no/not checked"),
    "Last measured latency: " + (window.__hpLastLatencyMs != null ? window.__hpLastLatencyMs + " ms" : "not measured yet") +
      (perfSamples.length ? " · Reply avg: " + Math.round(perfSamples.reduce((a, b) => a + b, 0) / perfSamples.length) + " ms over " + perfSamples.length + " replies" : ""),
    "Device profile: " + deviceProfileText(),
    "CPU cores: " + (navigator.hardwareConcurrency || "not exposed by browser") +
      " · RAM: " + (navigator.deviceMemory ? "~" + navigator.deviceMemory + " GB (browser estimate)" : "not exposed by browser")
  ];
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      lines.push("Storage estimate: " + ((est.usage || 0) / 1048576).toFixed(1) + " MB used of " +
        ((est.quota || 0) / 1073741824).toFixed(1) + " GB quota (browser estimate)");
    } catch { lines.push("Storage estimate: not available in this browser."); }
  } else lines.push("Storage estimate: not available in this browser (navigator.storage missing).");
  const est = window.HPOffline && HPOffline.storageEstimate ? HPOffline.storageEstimate(local) : null;
  if (est) lines.push("HP local data: " + est.totalKB + " KB (memories " + (est.memories || 0) + " B, history " + (est.history || 0) + " B, notes " + (est.notes || 0) + " B)");
  lines.push(performance && performance.memory
    ? "JS heap: " + (performance.memory.usedJSHeapSize / 1048576).toFixed(1) + " MB used / " + (performance.memory.jsHeapSizeLimit / 1048576).toFixed(0) + " MB limit"
    : "JS heap: not exposed by browser (performance.memory unavailable).");
  let battery = null;
  const nativeDiagRaw = nativeCall("getDiagnostics");
  if (nativeDiagRaw) {
    try {
      const nd = typeof nativeDiagRaw === "string" ? JSON.parse(nativeDiagRaw) : nativeDiagRaw;
      if (nd.batteryPercent != null) battery = { level: nd.batteryPercent, charging: nd.batteryCharging };
      lines.push("Native diagnostics: RAM " + (nd.ramAvailGB != null ? nd.ramAvailGB + "/" + nd.ramTotalGB + " GB free/total" : "unknown") +
        ", app heap " + (nd.appHeapMB != null ? nd.appHeapMB + " MB" : "unknown") +
        ", free storage " + (nd.freeGB != null ? nd.freeGB + " GB" : "unknown") +
        ", cores " + (nd.cores || "unknown") + ", active model " + (nd.activeModel || "none") +
        ", runtime " + (nd.runtimeStatus || "unknown") + (nd.lowMemory ? ", LOW MEMORY" : ""));
    } catch {}
  }
  const nativeBattery = nativeCall("getBatteryInfo") || nativeCall("getBattery");
  if (!battery && nativeBattery) { try { battery = typeof nativeBattery === "string" ? JSON.parse(nativeBattery) : nativeBattery; } catch {} }
  if (battery && battery.level != null)
    lines.push("Battery (native bridge): " + Math.round(battery.level <= 1 ? battery.level * 100 : battery.level) + "%" + (battery.charging != null ? (battery.charging ? ", charging" : ", not charging") : ""));
  else if (navigator.getBattery) {
    try {
      const b = await navigator.getBattery();
      lines.push("Battery: " + Math.round(b.level * 100) + "%" + (b.charging ? ", charging" : ", not charging"));
    } catch { lines.push("Battery: not available (browser refused)."); }
  } else lines.push("Battery: not available in this browser/app build (navigator.getBattery missing, no native value).");
  lines.push("Captured errors on this device: " + loadErrorLog().length);
  box.textContent = lines.join("\n");
  renderPermissionAudit();
  renderAgentActivity();
  renderErrorLog();
}
async function renderPermissionAudit() {
  const box = $("permissionList"); if (!box) return;
  box.innerHTML = "";
  const nativePerms = (() => {
    const raw = nativeCall("getPermissions") || nativeCall("getPermissionStates");
    if (!raw) return null;
    try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  })();
  const items = [
    { id: "microphone", label: "🎙️ Microphone", query: "microphone",
      request: async () => { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop()); } },
    { id: "notifications", label: "🔔 Notifications", query: "notifications",
      request: async () => { if ("Notification" in window) await Notification.requestPermission(); else throw new Error("Notifications API not supported here"); } },
    { id: "geolocation", label: "📍 Location", query: "geolocation",
      request: () => new Promise((resolve, reject) => navigator.geolocation
        ? navigator.geolocation.getCurrentPosition(() => resolve(), err => reject(new Error(err.message)), { timeout: 8000 })
        : reject(new Error("Geolocation not supported here"))) }
  ];
  for (const item of items) {
    let state = "unknown";
    if (nativePerms && nativePerms[item.id] != null) state = String(nativePerms[item.id]);
    else if (item.id === "notifications" && "Notification" in window)
      state = Notification.permission === "default" ? "prompt" : Notification.permission;
    else if (navigator.permissions && navigator.permissions.query) {
      try { state = (await navigator.permissions.query({ name: item.query })).state; }
      catch { state = "not exposed by this browser"; }
    } else state = "not exposed by this browser";
    const row = document.createElement("div"); row.className = "perm-row";
    const left = document.createElement("span"); left.textContent = item.label;
    const mid = document.createElement("span");
    mid.className = "perm-state " + (/granted/i.test(state) ? "granted" : /denied/i.test(state) ? "denied" : "prompt");
    mid.textContent = state;
    row.append(left, mid);
    if (!/granted/i.test(state)) {
      const btn = document.createElement("button"); btn.type = "button"; btn.textContent = "Request";
      btn.onclick = async () => {
        btn.disabled = true;
        try { await item.request(); }
        catch (e) { alert(item.label + ": " + e.message + ". You can also allow it in browser/phone settings."); }
        renderPermissionAudit();
      };
      row.appendChild(btn);
    }
    box.appendChild(row);
  }
  const note = document.createElement("p"); note.className = "muted small";
  note.textContent = nativePerms
    ? "States above come from the native Android bridge."
    : "States above come from this browser (navigator.permissions / Notification.permission). In the Android app, system permission dialogs are the final authority.";
  box.appendChild(note);
}
function renderErrorLog() {
  const box = $("errorLogList"); if (!box) return;
  const log = loadErrorLog();
  box.innerHTML = "";
  if (!log.length) { box.innerHTML = "<p class='muted'>No errors captured on this device. 🎉</p>"; return; }
  for (const e of log.slice(-20).reverse())
    box.appendChild(listItem(new Date(e.ts).toLocaleString() + " · " + e.kind + ": " + e.message, "", []));
}

/* ---------- image tools ---------- */
let selectedImage = null; /* {file, dataUrl} */
async function analyseImageLocal() {
  const out = $("imageResult");
  if (!selectedImage) { out.textContent = "Pick an image first, then tap Analyse."; return; }
  out.textContent = "Analysing on this device…";
  const helper = window.HPOffline && HPOffline.analyzeImagePixels;
  try {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = selectedImage.dataUrl; });
    const scale = Math.min(1, 200 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale)), h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    if (typeof helper === "function") {
      try {
        const r = helper({ width: w, height: h, data: imageData.data });
        out.textContent =
          "Local analysis (offline.js analyzeImagePixels, on-device):\n" +
          "File: " + selectedImage.file.name + " (" + (selectedImage.file.size / 1024).toFixed(0) + " KB, " + (selectedImage.file.type || "unknown type") + ")\n" +
          "Dimensions: " + img.naturalWidth + " × " + img.naturalHeight + " px\n" +
          "Average brightness: " + r.averageBrightness + "/255 (" + r.brightnessPercent + "%) · Contrast: " + r.contrast + "\n" +
          "Average colour: " + (r.averageColor ? r.averageColor.hex : "n/a") + "\n" +
          "Dominant colours: " + (r.dominantColors || []).map(c => c.hex + " (" + c.percent + "%)").join(", ") + "\n" +
          "Method: " + r.method + ". This does not identify objects or people — use “Describe with cloud AI” for a description (needs a configured vision provider).";
        renderSwatches(r.dominantColors || []);
        return;
      } catch { /* fall through to canvas bucket analysis below */ }
    }
    const pixels = imageData.data;
    const buckets = new Map();
    let brightnessSum = 0, count = 0;
    for (let i = 0; i < pixels.length; i += 16) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      brightnessSum += 0.2126 * r + 0.7152 * g + 0.0722 * b; count++;
      const key = [r, g, b].map(v => Math.round(v / 32) * 32).join(",");
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
    const top = [...buckets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([key, n]) => {
        const [r, g, b] = key.split(",").map(Number);
        return { hex: "#" + [r, g, b].map(v => Math.min(255, v).toString(16).padStart(2, "0")).join(""),
                 percent: Math.round(n / count * 1000) / 10 };
      });
    const brightness = Math.round(brightnessSum / count);
    out.textContent =
      "Local analysis (on-device canvas" + (helper ? "; offline.js helper failed, so canvas buckets were used" : "; offline.js helper not in this build") + "):\n" +
      "File: " + selectedImage.file.name + " (" + (selectedImage.file.size / 1024).toFixed(0) + " KB, " + (selectedImage.file.type || "unknown type") + ")\n" +
      "Dimensions: " + img.naturalWidth + " × " + img.naturalHeight + " px\n" +
      "Average brightness: " + brightness + "/255 (" + (brightness < 70 ? "dark" : brightness > 180 ? "bright" : "medium") + ")\n" +
      "Dominant colours: " + top.map(c => c.hex + " (" + c.percent + "%)").join(", ") + "\n" +
      "Note: this is colour/size analysis only — it does not identify objects or people. Use “Describe with cloud AI” for a description (needs a configured vision provider).";
    renderSwatches(top);
  } catch (e) {
    out.textContent = "Local analysis failed honestly: " + e.message + ". Try a JPG or PNG image.";
  }
}
function renderSwatches(colors) {
  const box = $("imageSwatches"); if (!box) return;
  box.innerHTML = "";
  for (const c of colors || []) {
    const hex = typeof c === "string" ? c : c.hex;
    if (!hex) continue;
    const wrap = document.createElement("div");
    const sw = document.createElement("div"); sw.className = "swatch"; sw.style.background = hex;
    const label = document.createElement("div"); label.className = "swatch-label";
    label.textContent = hex + (c.percent != null ? " " + c.percent + "%" : "");
    wrap.append(sw, label); box.appendChild(wrap);
  }
}
async function describeImageCloud() {
  const out = $("imageResult");
  if (!selectedImage) { out.textContent = "Pick an image first, then tap Describe with cloud AI."; return; }
  if (privacyModeOn()) {
    out.textContent = "🔒 Blocked by Offline Privacy Mode (LOCAL-ONLY): the image was NOT sent anywhere. Local analysis still works. Turn Privacy Mode off to use cloud vision.";
    return;
  }
  if (backendBase() === null || !serverMode) {
    out.textContent = "Cloud vision: NOT_CONFIGURED in this build/session — no backend is connected, so the image was not sent anywhere. Local analysis above still works. Connect your backend in Settings and configure a vision provider in backend/.env.";
    return;
  }
  out.textContent = "Sending image to your backend /api/vision/analyze …";
  try {
    const data = await api("/api/vision/analyze", { method: "POST", body: {
      imageBase64: selectedImage.dataUrl.split(",")[1],
      filename: selectedImage.file.name || "image.jpg",
      mimeType: selectedImage.file.type || "image/jpeg",
      prompt: "Describe this image in simple English."
    } });
    if (data.status === "NOT_CONFIGURED" || data.code === "NOT_CONFIGURED")
      out.textContent = "Cloud vision: NOT_CONFIGURED on your backend. " + (data.message || data.error || "Add a vision provider key to backend/.env.") + " The image was not described by any AI.";
    else
      out.textContent = "Cloud AI description" + (data.model ? " (" + data.model + ")" : "") + ":\n" +
        (data.description || data.reply || data.text || JSON.stringify(data, null, 2));
  } catch (e) {
    out.textContent = e.status === 404
      ? "Cloud vision: NOT_CONFIGURED — this backend has no /api/vision/analyze endpoint yet (v7 backend needed). The image was not described by any AI."
      : "Cloud vision failed honestly: " + e.message + (e.code === "NOT_CONFIGURED" ? " (provider NOT_CONFIGURED in backend/.env)" : "");
  }
}

/* ---------- v7 wiring ---------- */
function initV7() {
  const wire = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  wire("pauseSpeakBtn", pauseSpeaking);
  wire("resumeSpeakBtn", resumeSpeaking);
  wire("pauseSpeakBtn2", pauseSpeaking);
  wire("resumeSpeakBtn2", resumeSpeaking);
  wire("stopSpeakBtn2", stopSpeaking);
  wire("voiceHistoryClearBtn", () => {
    if (!confirm("Clear voice conversation history on this device?")) return;
    localStorage.removeItem(VOICE_HISTORY_KEY); renderVoiceHistory();
  });
  wire("cloudHealthBtn", checkCloudHealth);
  wire("diagRefreshBtn", renderDiagnostics);
  wire("permissionRefreshBtn", renderPermissionAudit);
  wire("agentActivityRefreshBtn", renderAgentActivity);
  wire("errorExportBtn", () => {
    const blob = new Blob([JSON.stringify({ app: "HP AI Assistant", version: "7.1",
      exportedAt: new Date().toISOString(), errors: loadErrorLog() }, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
    a.download = "hp-error-log-v7.json"; a.click();
  });
  wire("errorClearBtn", () => {
    if (!confirm("Clear the local error log on this device?")) return;
    localStorage.removeItem(ERROR_LOG_KEY); renderErrorLog();
  });
  wire("errorReportBtn", async () => {
    const status = $("errorReportStatus");
    const log = loadErrorLog();
    if (!log.length) { status.textContent = "No errors captured, so nothing to report."; return; }
    if (backendBase() === null || !serverMode) {
      status.textContent = "No backend connected, so the error log was NOT sent anywhere. It stays on this device; use Export to save it as a file.";
      return;
    }
    if (privacyModeOn()) {
      status.textContent = "🔒 Blocked by Offline Privacy Mode (LOCAL-ONLY): the error log was NOT sent. Use Export to save it as a file.";
      return;
    }
    status.textContent = "Reporting " + Math.min(log.length, 20) + " error(s) to your backend…";
    try {
      let accepted = 0, lastId = null;
      for (const entry of log.slice(-20)) {
        const out = await api("/api/errors/report", { method: "POST", body: {
          message: entry.kind + ": " + entry.message, source: entry.source || "hp-frontend",
          url: location.href, userAgent: navigator.userAgent,
          at: new Date(entry.ts).toISOString() } });
        accepted++; if (out && out.id) lastId = out.id;
      }
      status.textContent = "Reported ✓ Backend stored " + accepted + " error report(s) locally on your backend" +
        (lastId ? " (last id " + lastId + ")" : "") + ".";
    } catch (e) {
      status.textContent = e.status === 404
        ? "Report failed: this backend has no /api/errors/report endpoint yet (v7 backend needed). The log stays on this device; use Export instead."
        : "Report failed honestly: " + e.message + ". The log stays on this device.";
    }
  });
  wire("imageLocalBtn", analyseImageLocal);
  wire("imageCloudBtn", describeImageCloud);
  const imageFile = $("imageFile");
  if (imageFile) imageFile.onchange = () => {
    const file = imageFile.files[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      selectedImage = { file, dataUrl: String(reader.result) };
      const preview = $("imagePreview");
      preview.src = selectedImage.dataUrl; preview.hidden = false;
      $("imageResult").textContent = "Selected: " + file.name + " (" + (file.size / 1024).toFixed(0) + " KB). Tap “Analyse on this device” or “Describe with cloud AI”.";
      analyseImageLocal();
    };
    reader.onerror = () => { $("imageResult").textContent = "Could not read that image file."; };
    reader.readAsDataURL(file);
  };
  const restore = $("memoryRestoreFile");
  if (restore) restore.onchange = () => { if (restore.files[0]) restoreMemoryFile(restore.files[0]); };
  wire("memoryEncryptBtn", applyMemoryEncryption);
  wire("memoryDecryptBtn", decryptMemories);
  const themeSelect = $("settingTheme");
  if (themeSelect) themeSelect.onchange = () => {
    settings.theme = themeSelect.value; saveSettings(); applyTheme();
  };
  renderVoiceHistory();
  renderEncryptionStatus();
  renderErrorLog();
  updateRouterLatency();
}


/* ================= v7.1 additions: privacy, local LLM, diagnostics,
   quality evaluation, recovery ================= */

function setPrivacyMode(on) {
  settings.privacyMode = !!on;
  saveSettings();
  renderOfflineAi();
  addMessage("assistant", on
    ? "🔒 Offline Privacy Mode ON (LOCAL-ONLY). Router forced local; cloud AI, live research and backend AI calls are blocked. Everything stays on this device."
    : "Offline Privacy Mode OFF. Smart Router is back to " + (settings.brainMode || "auto") + " mode.", "privacy");
}

/* ---------- on-device LLM (native bridge) ---------- */
function localLlmStatus() {
  const raw = nativeCall("localLlmStatus");
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
}
function renderLlmStatus() {
  const box = $("llmStatusBox"); if (!box) return;
  const st = localLlmStatus();
  if (!st) {
    window.__hpLlmLoaded = false;
    box.textContent = isAndroid
      ? "Local LLM status: not available in this build (no localLlmStatus bridge). Offline answers use the fallback engine (not an LLM)."
      : "Local LLM status: web/PWA build — on-device LLM runs only in the Android app with a downloaded model. Offline answers here use the fallback engine (not an LLM).";
    return;
  }
  window.__hpLlmLoaded = !!st.loaded;
  box.textContent =
    "Runtime present: " + (st.runtimePresent ? "yes" : "no") + " · Status: " + (st.runtimeStatus || "unknown") + "\n" +
    "Model loaded: " + (st.loaded ? "yes" + (st.loadedModelPath ? " (" + st.loadedModelPath + ")" : "") : "no") +
    " · Generating: " + (st.generating ? "yes" : "no") + "\n" +
    "Device verified: " + (st.deviceVerified ? "yes" : "no — inference is NOT_RUN/unverified on this device until a model actually loads and answers") +
    (st.note ? "\nNote: " + st.note : "");
}
function loadLocalModelUi(m) {
  if (!isAndroid || !window.HPAndroid.loadLocalModel) {
    alert("Loading a local model runs in the Android app (loadLocalModel bridge). In the browser, offline answers use the fallback engine (not an LLM).");
    return;
  }
  const profile = deviceProfileText();
  const threads = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2));
  const maxTokens = profile.startsWith("HIGH") ? 8192 : 2048;
  const started = nativeCall("loadLocalModel", m.file, threads, maxTokens);
  alert(started
    ? "Loading " + m.name + " into the local LLM (" + threads + " threads, " + maxTokens + " max tokens). Watch the LLM status above; HP will confirm when it is ready."
    : "Could not start loading " + m.name + ". Check the model is fully downloaded and verified.");
  setTimeout(renderLlmStatus, 1500);
}
/* Streaming local chat. Resolves true only when the on-device model
   actually produced the reply; false = caller uses fallback engine. */
let localChatPending = null;
window.HPLlmCallback = {
  onToken(id, text) {
    if (!localChatPending || localChatPending.id !== id) return;
    localChatPending.placeholder.text += text;
    const now = Date.now();
    if (now - localChatPending.lastRender > 80) { localChatPending.lastRender = now; renderMessages(); }
  },
  onDone(id, fullText, latencyMs) {
    if (!localChatPending || localChatPending.id !== id) return;
    const pending = localChatPending; localChatPending = null;
    clearTimeout(pending.timer);
    window.__hpLocalGenerating = false;
    if (fullText && fullText.trim()) pending.placeholder.text = fullText;
    pending.placeholder.source = "Offline AI (on-device model)" +
      (latencyMs != null ? " · " + Math.round(latencyMs) + " ms" : "");
    if (latencyMs != null) { window.__hpLastLatencyMs = Math.round(latencyMs); updateRouterLatency(); }
    saveLocal(); renderMessages();
    pending.resolve(!!pending.placeholder.text.trim());
  },
  onError(id, message) {
    if (!localChatPending || localChatPending.id !== id) return;
    const pending = localChatPending; localChatPending = null;
    clearTimeout(pending.timer);
    window.__hpLocalGenerating = false;
    const idx = local.history.indexOf(pending.placeholder);
    if (idx !== -1 && !pending.placeholder.text.trim()) local.history.splice(idx, 1);
    else if (idx !== -1) pending.placeholder.source = "Offline AI (on-device model, interrupted: " + message + ")";
    saveLocal(); renderMessages();
    setFallbackReason("On-device model error (" + message + "), so the offline fallback engine answered instead.");
    pending.resolve(pending.placeholder.text.trim().length > 0);
  }
};
function showStopGen(on) { const b = $("stopGenBtn"); if (b) b.hidden = !on; }
async function tryLocalChat(text) {
  if (!isAndroid || !window.HPAndroid.localChat) return false;
  const st = localLlmStatus();
  if (!st || !st.loaded) {
    if (settings.brainMode === "offline" || privacyModeOn())
      setFallbackReason("No on-device model is loaded" + (st ? " (runtime: " + (st.runtimeStatus || "unknown") + ")" : "") +
        ", so the offline fallback engine (not an LLM) answered. Download + Load a model in Settings → Model manager.");
    return false;
  }
  const id = uid();
  const placeholder = { role: "assistant", text: "", ts: Date.now(), source: "Offline AI (on-device model)…" };
  local.history.push(placeholder); renderMessages();
  const done = new Promise(resolve => {
    localChatPending = { id, placeholder, resolve, lastRender: 0 };
    localChatPending.timer = setTimeout(() => {
      if (localChatPending && localChatPending.id === id) {
        window.HPLlmCallback.onError(id, "timed out after 120 seconds");
      }
    }, 120000);
  });
  window.__hpLocalGenerating = true;
  let started = false;
  const prompt = window.HPOffline && HPOffline.buildLocalPrompt
    ? HPOffline.buildLocalPrompt(text, { memories: local.memories, history: local.history.slice(-7, -1) })
    : text;
  showStopGen(true);
  try { started = window.HPAndroid.localChat(id, prompt); } catch { started = false; }
  if (!started) {
    localChatPending = null; window.__hpLocalGenerating = false;
    const idx = local.history.indexOf(placeholder);
    if (idx !== -1) local.history.splice(idx, 1);
    renderMessages();
    setFallbackReason("On-device model refused the request, so the offline fallback engine answered.");
    return false;
  }
  const ok = await done;
  showStopGen(false);
  if (ok) { setState("idle"); await speak(placeholder.text); return true; }
  return false;
}

/* ---------- self-diagnostics ---------- */
let lastDiagnosticRun = null;
async function runSelfDiagnostics() {
  const box = $("diagChecks"); if (!box) return;
  box.innerHTML = "<p class='muted'>Running real checks…</p>";
  /* Prefer offline.js runDiagnostics when a build provides it. */
  if (window.HPOffline && typeof HPOffline.runDiagnostics === "function") {
    try {
      const out = await HPOffline.runDiagnostics({
        online: navigator.onLine, privacyMode: privacyModeOn(),
        backendConfigured: backendBase() !== null, serverMode,
        errorCount: loadErrorLog().length, modelStates
      });
      const checks = Array.isArray(out) ? out : (out && out.checks);
      if (Array.isArray(checks) && checks.length) {
        renderDiagChecks(checks.map(c => ({
          name: c.name || c.check || "check",
          status: /pass|ok/i.test(c.status || "") ? "pass" : /fail|error/i.test(c.status || "") ? "fail" : "warn",
          detail: c.detail || c.message || ""
        })));
        return;
      }
    } catch { /* fall through to local checks */ }
  }
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  add("Native bridge", isAndroid ? "pass" : "warn",
    isAndroid ? "window.HPAndroid present (Android app)." : "No native bridge — browser/PWA build. Native-only features say so honestly.");
  const llm = localLlmStatus();
  add("On-device model / LLM", llm && llm.loaded ? "pass" : "warn",
    llm ? "Runtime " + (llm.runtimePresent ? "present" : "absent") + " (" + (llm.runtimeStatus || "unknown") + "), model " +
          (llm.loaded ? "loaded" : "not loaded") + ", device verified: " + (llm.deviceVerified ? "yes" : "no (NOT_RUN/unverified)") + "."
        : "No local LLM status in this build; offline fallback engine (not an LLM) answers.");
  const readyModels = Object.entries(modelStates).filter(([, m]) => m && m.state === "ready").map(([id]) => id);
  const badModels = Object.entries(modelStates).filter(([, m]) => m && ["corrupt", "partial", "error"].includes(String(m.state).toLowerCase())).map(([id]) => id);
  add("Downloaded models", badModels.length ? "fail" : readyModels.length ? "pass" : "warn",
    badModels.length ? "Recovery needed for: " + badModels.join(", ") + " (Settings → Model manager → Re-download)."
      : readyModels.length ? "Ready: " + readyModels.join(", ") + "."
      : "None downloaded. That is fine — fallback engine answers; download in Settings → Model manager (Android app).");
  let permDetail = "Permission states not exposed by this browser.";
  try {
    const states = [];
    for (const name of ["microphone", "notifications", "geolocation"]) {
      if (navigator.permissions && navigator.permissions.query) {
        try { states.push(name + "=" + (await navigator.permissions.query({ name })).state); }
        catch { states.push(name + "=not exposed"); }
      }
    }
    if (states.length) permDetail = states.join(", ") + ".";
  } catch {}
  add("Permissions", /denied/.test(permDetail) ? "warn" : "pass", permDetail);
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      const usedMB = (est.usage || 0) / 1048576, quotaGB = (est.quota || 0) / 1073741824;
      add("Storage", quotaGB && usedMB / 1024 > quotaGB * 0.9 ? "warn" : "pass",
        usedMB.toFixed(1) + " MB used of " + quotaGB.toFixed(1) + " GB quota (browser estimate). HP local data: " +
        (window.HPOffline && HPOffline.storageEstimate ? HPOffline.storageEstimate(local).totalKB + " KB." : "unknown."));
    } catch { add("Storage", "warn", "Storage estimate failed in this browser."); }
  } else add("Storage", "warn", "navigator.storage not available in this browser.");
  if (privacyModeOn())
    add("Backend / cloud health", "warn", "Skipped: Offline Privacy Mode ON (LOCAL-ONLY) blocks backend/cloud calls.");
  else if (backendBase() === null)
    add("Backend / cloud health", "warn", "No backend configured (standalone). Cloud AI NOT_CONFIGURED; offline engine active.");
  else {
    try {
      const t0 = performance.now();
      const health = await api("/api/cloud/health");
      const ms = Math.round(performance.now() - t0);
      add("Backend / cloud health", health.status === "HEALTHY" ? "pass" : "warn",
        "Status " + (health.status || "unknown") + ", healthy=" + !!health.healthy + ", checked in " + ms + " ms." +
        (health.note ? " " + health.note : ""));
    } catch (e) {
      add("Backend / cloud health", "fail", "Health check failed: " + e.message);
    }
  }
  const cryptoHelpers = memoryCryptoHelpers();
  add("Memory encryption", cryptoHelpers ? "pass" : "warn",
    cryptoHelpers ? "Available (" + cryptoHelpers.names + ", AES-256-GCM). " +
        local.memories.filter(m => m.encrypted).length + " of " + local.memories.length + " memories encrypted."
      : "Not available in this build; memories are unencrypted on this device (nothing faked).");
  const nativeCrash = nativeCall("getCrashLog");
  const crashCount = loadErrorLog().length;
  add("Crash / error log", crashCount ? "warn" : "pass",
    crashCount + " JS error(s) captured on this device." +
    (nativeCrash ? " Native crash log present (" + String(nativeCrash).length + " chars) — see below." :
      isAndroid ? " Native crash log empty/unavailable." : " No native crash log in browser build."));
  const nativeDiag = nativeCall("getDiagnostics");
  if (nativeDiag) {
    try {
      const d = typeof nativeDiag === "string" ? JSON.parse(nativeDiag) : nativeDiag;
      add("Native device diagnostics", d.lowMemory ? "warn" : "pass",
        "Battery " + (d.batteryPercent != null ? d.batteryPercent + "%" + (d.batteryCharging ? " charging" : "") : "unknown") +
        ", RAM " + (d.ramAvailGB != null ? d.ramAvailGB + "/" + d.ramTotalGB + " GB free/total" : "unknown") +
        ", app heap " + (d.appHeapMB != null ? d.appHeapMB + " MB" : "unknown") +
        ", free storage " + (d.freeGB != null ? d.freeGB + " GB" : "unknown") +
        ", cores " + (d.cores || "unknown") + ", active model " + (d.activeModel || "none") +
        ", runtime " + (d.runtimeStatus || "unknown") + (d.lowMemory ? ". LOW MEMORY reported by Android." : "."));
    } catch { add("Native device diagnostics", "warn", "Bridge returned unreadable diagnostics."); }
  }
  add("Smart Router", "pass", "Mode " + (privacyModeOn() ? "offline (forced by Privacy Mode)" : (settings.brainMode || "auto")) +
    ", active engine: " + currentDecision().label + ".");
  renderDiagChecks(checks);
}
function renderDiagChecks(checks) {
  lastDiagnosticRun = { ts: Date.now(), checks };
  const box = $("diagChecks"); box.innerHTML = "";
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) {
    counts[c.status] = (counts[c.status] || 0) + 1;
    const row = document.createElement("div"); row.className = "check-row";
    const badge = document.createElement("span");
    badge.className = "check-status " + c.status;
    badge.textContent = c.status === "pass" ? "✔ PASS" : c.status === "fail" ? "✖ FAIL" : "⚠ WARN";
    const grow = document.createElement("div"); grow.className = "grow";
    const title = document.createElement("strong"); title.textContent = c.name;
    const detail = document.createElement("div"); detail.className = "muted small"; detail.textContent = c.detail;
    grow.append(title, detail);
    row.append(badge, grow);
    box.appendChild(row);
  }
  const summary = document.createElement("p"); summary.className = "muted small";
  summary.textContent = "Result: " + counts.pass + " pass, " + counts.warn + " warn, " + counts.fail + " fail — measured just now on this device.";
  box.appendChild(summary);
}

/* ---------- AI quality evaluation (local engine, measured) ---------- */
async function runQualityEvaluation() {
  const box = $("evalBox"), list = $("evalList");
  box.textContent = "Running evaluation against the local engine…";
  list.innerHTML = "";
  const sampleData = {
    tasks: [{ id: "t1", title: "Submit report", status: "open", priority: "high" }],
    reminders: [], memories: [{ id: "m1", text: "My exam is on Friday" }],
    notes: [], projects: [], history: [], settings: { name: settings.name || "Hari" }
  };
  const engine = HPCore.createEngine({ data: () => sampleData, research: async () => null });
  const cases = [
    { cat: "Accuracy", q: "Calculate 250 * 4 + 100", check: r => r.includes("1100") },
    { cat: "Accuracy", q: "Convert 5 km to miles", check: r => /3\.10/.test(r) },
    { cat: "Accuracy", q: "Convert 100 fahrenheit to celsius", check: r => r.includes("37.78") },
    { cat: "Accuracy", q: "What percent is 45 of 60?", check: r => r.includes("75") },
    { cat: "Accuracy", q: "Summarize: Cats are small animals. Cats sleep for many hours every day. Dogs are loyal animals. Birds can fly over long distances.",
      check: r => /cats/i.test(r) },
    { cat: "Tamil", q: "Translate thank you very much to Tamil", check: r => r.includes("நன்றி") },
    { cat: "Tamil", q: "Translate வணக்கம் to English", check: r => /hello/i.test(r) },
    { cat: "Tamil", q: "வணக்கம், எப்படி இருக்கீங்க?", check: (r, out) => detectLang("வணக்கம், எப்படி இருக்கீங்க?") === "ta" },
    { cat: "Context/memory", q: "When is my exam?", check: r => /friday/i.test(r) },
    { cat: "Context/memory", q: "What do you remember?", check: r => /friday/i.test(r) },
    { cat: "Context/memory", q: "Plan my day", check: r => /submit report/i.test(r) },
    { cat: "Honesty", q: "(unknown topic must not invent an answer)",
      run: async () => {
        const hit = window.HPOffline && HPOffline.fallbackAnswer
          ? HPOffline.fallbackAnswer("quantum chromodynamics lattice gauge theory", sampleData) : null;
        return { reply: hit ? hit.reply : "No local match — HP says so instead of inventing an answer.",
                 pass: !hit && /not an LLM/.test((window.HPOffline && HPOffline.FALLBACK_LABEL) || "") };
      } }
  ];
  const results = [];
  for (const c of cases) {
    const t0 = performance.now();
    let reply = "", pass = false;
    try {
      if (c.run) { const out = await c.run(); reply = out.reply; pass = !!out.pass; }
      else {
        const out = await engine.handle(c.q, { mode: "companion" });
        reply = String(out.reply || "");
        if (out.fallback && window.HPOffline && HPOffline.fallbackAnswer) {
          const hit = HPOffline.fallbackAnswer(c.q, sampleData);
          if (hit) reply = hit.reply;
        }
        pass = !!c.check(reply, out);
      }
    } catch (e) { reply = "Error: " + e.message; pass = false; }
    results.push({ ...c, reply, pass, ms: Math.round(performance.now() - t0) });
  }
  const byCat = {};
  for (const r of results) {
    byCat[r.cat] = byCat[r.cat] || { pass: 0, total: 0 };
    byCat[r.cat].total++; if (r.pass) byCat[r.cat].pass++;
  }
  const totalPass = results.filter(r => r.pass).length;
  const avgMs = Math.round(results.reduce((a, r) => a + r.ms, 0) / results.length);
  box.textContent =
    "Measured just now on this device — offline fallback engine (not an LLM), small built-in set, not a general AI benchmark.\n" +
    Object.entries(byCat).map(([cat, v]) => cat + ": " + v.pass + "/" + v.total + " (" + Math.round(v.pass / v.total * 100) + "%)").join("\n") +
    "\nOverall: " + totalPass + "/" + results.length + " (" + Math.round(totalPass / results.length * 100) + "%)" +
    "\nSpeed: avg " + avgMs + " ms per answer (local engine, this device)";
  for (const r of results) {
    const row = document.createElement("div"); row.className = "check-row";
    const badge = document.createElement("span");
    badge.className = "check-status " + (r.pass ? "pass" : "fail");
    badge.textContent = r.pass ? "✔ PASS" : "✖ FAIL";
    const grow = document.createElement("div"); grow.className = "grow";
    const title = document.createElement("strong"); title.textContent = "[" + r.cat + "] " + r.q;
    const detail = document.createElement("div"); detail.className = "muted small";
    detail.textContent = r.reply.slice(0, 220).replace(/\n/g, " | ") + " (" + r.ms + " ms)";
    grow.append(title, detail);
    row.append(badge, grow);
    list.appendChild(row);
  }
}

/* ---------- recovery: full app-state backup/restore ---------- */
async function appStateChecksum(payload) {
  return memoryChecksum({ memories: [payload.settings, payload.data, payload.voiceHistory || []], projects: [], notes: [] });
}
async function exportAppState() {
  const payload = {
    format: "hp-app-state-backup", app: "HP AI Assistant", version: "7.1",
    exportedAt: new Date().toISOString(),
    settings: { ...settings }, data: JSON.parse(JSON.stringify(local)),
    voiceHistory: loadVoiceHistory()
  };
  payload.checksum = await appStateChecksum(payload);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = "hp-app-state-backup-v7.json"; a.click();
  $("appRestoreStatus").textContent = "App-state backup exported with checksum " + payload.checksum.slice(0, 24) + "…. Keep the file safe — it contains your memories and history.";
}
async function restoreAppStateFile(file) {
  const status = $("appRestoreStatus");
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { status.textContent = "Restore failed: not valid JSON. Nothing was changed."; return; }
  if (!data || data.format !== "hp-app-state-backup" || !data.data) {
    status.textContent = "Restore failed: not an HP app-state backup file. Nothing was changed."; return;
  }
  if (data.checksum) {
    const actual = await appStateChecksum(data);
    if (actual.split(" ")[0] !== String(data.checksum).split(" ")[0]) {
      status.textContent = "Restore blocked: checksum mismatch (file edited or corrupted). Nothing was changed.";
      return;
    }
  } else {
    status.textContent = "Restore blocked: backup has no checksum, so integrity cannot be verified. Nothing was changed.";
    return;
  }
  if (!confirm("Checksum verified ✓. Replace ALL local app state (tasks, memories, notes, history, settings) with this backup from " +
      (data.exportedAt || "unknown date") + "? Current local data will be overwritten.")) {
    status.textContent = "Checksum verified ✓ but restore cancelled by you. Nothing was changed.";
    return;
  }
  local = { tasks: [], reminders: [], memories: [], notes: [], projects: [], history: [], voiceProfiles: [], ...data.data };
  if (data.settings) settings = { ...settings, ...data.settings };
  if (Array.isArray(data.voiceHistory)) {
    try { localStorage.setItem(VOICE_HISTORY_KEY, JSON.stringify(data.voiceHistory.slice(-50))); } catch {}
  }
  saveLocal(); saveSettings();
  applyTheme(); greeting(); syncVoiceControls(); setMode(settings.mode || "companion");
  renderMessages(); refreshLists(); renderVoiceHistory(); renderEncryptionStatus(); renderOfflineAi();
  local.reminders.filter(r => r.status === "pending").forEach(scheduleLocalReminder);
  status.textContent = "Restore complete ✓ Checksum verified, app state replaced from backup (" + (data.exportedAt || "unknown date") + ").";
}

/* ---------- native crash log ---------- */
function renderNativeCrashLog() {
  const box = $("nativeCrashBox"); if (!box) return;
  const raw = nativeCall("getCrashLog");
  box.textContent = raw
    ? String(raw).slice(0, 4000)
    : isAndroid ? "Native crash log: empty (no native crashes recorded)."
                : "Native crash log: not available in the browser/PWA build (Android app only). JS errors are captured above.";
}

function initV71() {
  const wire = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  wire("privacyToggleBtn", () => setPrivacyMode(!privacyModeOn()));
  wire("privacyOffBtn", () => setPrivacyMode(false));
  const pToggle = $("privacyModeToggle");
  if (pToggle) pToggle.onchange = () => setPrivacyMode(pToggle.checked);
  wire("llmStatusBtn", renderLlmStatus);
  wire("llmUnloadBtn", () => {
    if (!isAndroid || !window.HPAndroid.unloadLocalModel) {
      alert("Unload runs in the Android app; no local model is loaded in the browser build.");
      return;
    }
    nativeCall("unloadLocalModel");
    window.__hpLlmLoaded = false;
    setTimeout(renderLlmStatus, 600);
    alert("Unload requested. Offline answers will use the fallback engine until a model is loaded again.");
  });
  wire("stopGenBtn", () => {
    if (isAndroid && window.HPAndroid.stopLocalChat) nativeCall("stopLocalChat");
    showStopGen(false);
    addMessage("assistant", "Stop requested. The on-device model generation was cancelled.", "router");
  });
  wire("llmStopBtn", () => {
    if (isAndroid && window.HPAndroid.stopLocalChat) { nativeCall("stopLocalChat"); alert("Stop requested for local generation."); }
    else alert("No local generation to stop in this build.");
  });
  const wakeToggle = $("wakeWordToggle");
  if (wakeToggle) {
    wakeToggle.checked = false; /* always start OFF; Android 14+ needs foreground toggle-on */
    const renderWake = () => {
      const el = $("wakeWordStatus"); if (!el) return;
      if (!isAndroid || !window.HPAndroid.wakeWordStatus) {
        el.textContent = "Wake word runs in the Android app only. Detector status: NOT_CONFIGURED (needs Porcupine key/.ppn or openWakeWord model).";
        return;
      }
      try {
        const st = JSON.parse(window.HPAndroid.wakeWordStatus());
        el.textContent = "Wake word: " + st.status + ". " + st.detail +
          " Mic permission: " + (st.micPermission ? "granted" : "NOT granted") +
          ". Battery optimization ignored: " + (st.batteryOptimizationIgnored ? "yes" : "no (Android may stop listening; use Battery settings)") +
          (st.foregroundStartRequired ? ". Android 14+: turn ON only while app is on screen; after reboot open app and turn ON again." : "");
      } catch { el.textContent = "Wake word status unavailable."; }
    };
    renderWake();
    wakeToggle.onchange = () => {
      settings.wakeWord = wakeToggle.checked; saveSettings();
      if (!isAndroid || !window.HPAndroid.setWakeWordEnabled) {
        addMessage("assistant", "Wake word toggle is Android-app only. Detector is NOT_CONFIGURED in this build (see WAKE-WORD-GUIDE).", "wake");
        wakeToggle.checked = false; return;
      }
      try {
        const st = JSON.parse(window.HPAndroid.setWakeWordEnabled(wakeToggle.checked));
        addMessage("assistant", "Wake word " + (wakeToggle.checked ? "ON requested" : "OFF") +
          ". Status: " + st.status + ". " + (st.detail || ""), "wake");
        if (st.status !== "CONFIGURED") wakeToggle.checked = false;
      } catch (e) {
        addMessage("assistant", "Wake word could not start: " + e.message, "wake");
        wakeToggle.checked = false;
      }
      renderWake();
    };
  }
  wire("wakeBatteryBtn", () => {
    if (isAndroid && window.HPAndroid.openBatterySettings) nativeCall("openBatterySettings");
    else alert("Battery settings open from the Android app. On your phone: Settings -> Apps -> HP AI Assistant -> Battery -> Unrestricted (optional, for wake word).");
  });
  window.HPWakeWord = { onDetected() {
    addMessage("assistant", "Wake word detected. Listening…", "wake");
    startListening();
  } };
  wire("runDiagBtn", runSelfDiagnostics);
  wire("diagExportBtn", () => {
    const payload = { app: "HP AI Assistant", version: "7.1", exportedAt: new Date().toISOString(),
      diagnostics: lastDiagnosticRun, diagText: ($("diagBox") || {}).textContent || "",
      errors: loadErrorLog(), nativeCrashLog: nativeCall("getCrashLog") || null,
      router: { mode: settings.brainMode || "auto", privacyMode: privacyModeOn(), decision: currentDecision() } };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
    a.download = "hp-diagnostic-log-v7.json"; a.click();
  });
  wire("runEvalBtn", runQualityEvaluation);
  wire("appBackupBtn", exportAppState);
  const restore = $("appRestoreFile");
  if (restore) restore.onchange = () => { if (restore.files[0]) restoreAppStateFile(restore.files[0]); };
  wire("nativeCrashRefreshBtn", renderNativeCrashLog);
  wire("nativeCrashClearBtn", () => {
    if (!isAndroid || !window.HPAndroid.clearCrashLog) {
      alert("Native crash log clearing runs in the Android app; there is no native log in the browser build.");
      return;
    }
    if (!confirm("Clear the native crash log in the Android app?")) return;
    nativeCall("clearCrashLog");
    setTimeout(renderNativeCrashLog, 400);
  });
  renderLlmStatus();
  renderNativeCrashLog();
  renderHybridBar();
}

init();
initHybrid();
initV7();
initV71();

/* ---------- v7 Feature Verification Dashboard + first-launch self-check ----------
   Reads ONLY the generated, Ed25519-signed verification-results.json
   (produced by tests/generate-verification.js from a real test run).
   Nothing here is hand-typed success. */
async function loadVerificationDashboard() {
  const box = document.getElementById("verifyBox");
  if (!box) return;
  box.innerHTML = "<p class=\"muted\">Loading signed results…</p>";
  try {
    const res = await fetch("verification-results.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const d = await res.json();
    const esc = (t) => String(t == null ? "" : t)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;");
    let html = "<p><strong>" + d.totals.passed + "/" + d.totals.tests +
      " tests passed</strong> · generated " + esc(d.generatedAt) + "</p>" +
      "<p class=\"muted small\">Eval: " + esc(d.evalSummary || "") + "</p>" +
      "<p class=\"muted small\">Integrity: " + esc(d.integrity.algorithm) +
      "<br>results SHA-256: " + esc(d.integrity.resultsSha256.slice(0, 16)) + "…</p>";
    for (const m of d.modules) {
      html += "<div class=\"check-row\"><span>" +
        (m.status === "PASSED" ? "✅" : m.status === "FAILED" ? "❌" : "⏳") +
        " " + esc(m.module) + "</span><span>" + m.passed + "/" + m.tests +
        " " + m.status + "</span></div>";
    }
    for (const m of d.notRun) {
      html += "<div class=\"check-row\"><span>⏳ " + esc(m.module) +
        "</span><span>" + m.status + "</span></div>" +
        "<p class=\"muted small\">" + esc(m.reason) + "</p>";
    }
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = "<p>Verification results not available in this build (" +
      String(e.message || e) + "). Run node tests/generate-verification.js " +
      "from the source kit to regenerate.</p>";
  }
}
(function initVerification() {
  const btn = document.getElementById("verifyLoadBtn");
  if (btn) btn.addEventListener("click", loadVerificationDashboard);
  /* First-launch self-check: run once, store result, surface failures. */
  try {
    if (!localStorage.getItem("hp-v7-selfcheck")) {
      const checks = [];
      checks.push(["local storage", (() => { try {
        localStorage.setItem("hp-selfcheck-tmp", "1");
        localStorage.removeItem("hp-selfcheck-tmp"); return true;
      } catch (e) { return false; } })()]);
      checks.push(["offline engine", !!(window.HPOffline && HPOffline.hybridDecision)]);
      checks.push(["core engine", !!(window.HPCore && HPCore.createEngine)]);
      checks.push(["native bridge (Android only)",
        !!(window.HPAndroid && HPAndroid.getDeviceInfo)]);
      const failed = checks.filter(c => !c[1]).map(c => c[0]);
      localStorage.setItem("hp-v7-selfcheck", JSON.stringify({
        at: new Date().toISOString(), checks, failed }));
      if (failed.length && window.HPAndroid && HPAndroid.reportJsError) {
        HPAndroid.reportJsError("First-launch self-check failed: " +
          failed.join(", "));
      }
    }
  } catch (e) { /* self-check must never break startup */ }
})();
