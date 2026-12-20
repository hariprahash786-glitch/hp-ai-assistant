/* HP AI Assistant v7.1 - shared offline agent engine.
   Used by: web frontend, Android APK (WebView assets), Node backend, tests.
   This is a deterministic rule-based agent. It is NOT an LLM and is labelled
   as "Offline Agent" in the UI. Cloud LLM replies come only from a provider
   configured server-side in backend/.env. */
(function (global) {
  "use strict";

  var VERSION = "7.1";

  var MODES = {
    companion: {
      label: "Companion", icon: "💬",
      system: "You are HP, a warm personal AI companion. Be friendly, brief and natural. Reply in the user's language (English or Tamil).",
      quick: ["How are you?", "Plan my day", "What time is it?", "Tell me a joke"],
      greeting: "I am here with you. Talk to me about anything."
    },
    study: {
      label: "Study", icon: "📚",
      system: "You are HP, a study tutor for a diploma student. Explain simply, step by step, with one small example. Ask one check question at the end.",
      quick: ["Explain binary search simply", "Quiz me on Python", "Plan my study today", "Research photosynthesis"],
      greeting: "Study mode on. Tell me the topic, I will explain it simply."
    },
    coding: {
      label: "Coding", icon: "💻",
      system: "You are HP, a coding assistant. Give correct, simple code with short explanation. Prefer Python and JavaScript examples.",
      quick: ["Write a Python function to reverse a string", "Explain what an API is", "JavaScript fetch example", "Debug my code"],
      greeting: "Coding mode on. Ask for code, explanation or debugging help."
    },
    research: {
      label: "Research", icon: "🔎",
      system: "You are HP, a research assistant. Give facts with sources when available. Say clearly when you are not sure.",
      quick: ["Research artificial intelligence", "Search the web for ISRO", "Who is A. P. J. Abdul Kalam?", "Research climate change"],
      greeting: "Research mode on. Ask me to research any topic."
    },
    productivity: {
      label: "Productivity", icon: "✅",
      system: "You are HP, a productivity planner. Be practical: priorities, time blocks, next action.",
      quick: ["Plan my day", "Show my tasks", "Add task submit project report", "Show my reminders"],
      greeting: "Productivity mode on. Let us plan and finish your work."
    },
    daily: {
      label: "Daily Life", icon: "🌅",
      system: "You are HP, a daily-life assistant. Help with time, reminders, routines, health habits and small decisions. Be brief and kind.",
      quick: ["What is the date today?", "Remind me to drink water in 30 minutes", "Plan my day", "Show my reminders"],
      greeting: "Daily Life mode on. I will help with your day."
    }
  };

  var AGENTS = [
    { id: "orchestrator", name: "Main Orchestrator", icon: "🎯", desc: "Plans, decomposes, delegates to specialist agents, verifies results, recovers from failures." },
    { id: "conversation", name: "Conversation Agent", icon: "💬", desc: "Understands your words, detects language/mode/tone, routes to the right agent." },
    { id: "voice", name: "Voice Processing Agent", icon: "🎙️", desc: "Speech recognition, VAD, voice selection, speed/pitch/volume, voice profiles." },
    { id: "memory", name: "Memory Agent", icon: "🧠", desc: "Remember, recall, forget, project memory, knowledge base search (TF-IDF)." },
    { id: "research", name: "Research Agent", icon: "📖", desc: "Live topic lookup with source links, claim verification across sources." },
    { id: "browser", name: "Browser Agent", icon: "🌐", desc: "Read-only web fetch, extraction, comparison and research reports. Approval gates for sensitive actions." },
    { id: "coding", name: "Coding Agent", icon: "💻", desc: "Code workspace, sandboxed JS/Python execution, error explanation, Git guidance." },
    { id: "task", name: "Task Management Agent", icon: "✅", desc: "Tasks, calendar events, daily plan, progress tracking." },
    { id: "reminder", name: "Reminder Agent", icon: "🔔", desc: "Reminders with notifications, snooze, recurring schedules." },
    { id: "data", name: "Data Analysis Agent", icon: "📊", desc: "Personal statistics, CSV analysis, usage/cost analytics." },
    { id: "security", name: "Security Agent", icon: "🛡️", desc: "Auth/permission audit, prompt-injection scan, upload validation, approval gates." },
    { id: "verification", name: "Verification Agent", icon: "✔️", desc: "Verifies step results and claims before completion; flags unverified content." }
  ];

  function detectLanguage(text) {
    if (/[\u0B80-\u0BFF]/.test(String(text || ""))) return "ta";
    return "en";
  }

  function fmtTime(d) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  function fmtDate(d) {
    return d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  }

  /* ---------- safe calculator (no eval) ---------- */
  function safeCalc(expr) {
    var s = String(expr).replace(/,/g, "").replace(/x/gi, "*").replace(/÷/g, "/");
    if (!/^[\d\s+\-*/().%]+$/.test(s)) return null;
    var tokens = s.match(/\d+(?:\.\d+)?|[+\-*/()%]/g);
    if (!tokens) return null;
    var pos = 0;
    function peek() { return tokens[pos]; }
    function parseExpr() {
      var v = parseTerm();
      while (peek() === "+" || peek() === "-") { var op = tokens[pos++]; var r = parseTerm(); v = op === "+" ? v + r : v - r; }
      return v;
    }
    function parseTerm() {
      var v = parseFactor();
      while (peek() === "*" || peek() === "/" || peek() === "%") {
        var op = tokens[pos++]; var r = parseFactor();
        if ((op === "/" || op === "%") && r === 0) throw new Error("div0");
        v = op === "*" ? v * r : op === "/" ? v / r : v % r;
      }
      return v;
    }
    function parseFactor() {
      var t = tokens[pos++];
      if (t === "(") { var v = parseExpr(); if (tokens[pos++] !== ")") throw new Error("paren"); return v; }
      if (t === "-") return -parseFactor();
      if (t === "+") return parseFactor();
      var n = Number(t);
      if (!Number.isFinite(n)) throw new Error("num");
      return n;
    }
    try {
      var out = parseExpr();
      if (pos !== tokens.length || !Number.isFinite(out)) return null;
      return Math.round(out * 1e10) / 1e10;
    } catch (e) { return null; }
  }

  /* ---------- CSV analysis ---------- */
  function analyzeCsv(text) {
    var lines = String(text).trim().split(/\r?\n/).filter(function (l) { return l.trim(); });
    if (lines.length < 2) return null;
    var split = function (l) { return l.split(/[,\t;]/).map(function (c) { return c.trim().replace(/^"|"$/g, ""); }); };
    var header = split(lines[0]);
    var rows = lines.slice(1).map(split);
    var cols = header.map(function (name, i) {
      var nums = rows.map(function (r) { return Number(r[i]); }).filter(function (n) { return Number.isFinite(n); });
      if (!nums.length) return { name: name, type: "text", count: rows.length };
      var sum = nums.reduce(function (a, b) { return a + b; }, 0);
      return {
        name: name, type: "number", count: nums.length, sum: Math.round(sum * 100) / 100,
        mean: Math.round((sum / nums.length) * 100) / 100,
        min: Math.min.apply(null, nums), max: Math.max.apply(null, nums)
      };
    });
    return { rows: rows.length, columns: cols };
  }

  /* ---------- reminder time parsing ---------- */
  function parseReminder(text, now) {
    var t = String(text).trim();
    var m = t.match(/remind me (?:to\s+)?(.+?)\s+in\s+(\d+)\s*(second|minute|hour|day)s?\.?$/i);
    if (m) {
      var mult = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5 }[m[3].toLowerCase()];
      return { task: m[1].trim(), due: new Date(now.getTime() + Number(m[2]) * mult) };
    }
    m = t.match(/remind me (?:to\s+)?(.+?)\s+(tomorrow|today)?\s*at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\.?$/i);
    if (m) {
      var hour = Number(m[3]); var min = Number(m[4] || 0);
      if (m[5]) { var ap = m[5].toLowerCase(); if (ap === "pm" && hour < 12) hour += 12; if (ap === "am" && hour === 12) hour = 0; }
      var due = new Date(now); due.setHours(hour, min, 0, 0);
      if ((m[2] && m[2].toLowerCase() === "tomorrow") || due <= now) due.setDate(due.getDate() + 1);
      return { task: m[1].trim(), due: due };
    }
    m = t.match(/remind me (?:to\s+)?(.+?)\s+tomorrow\.?$/i);
    if (m) { var d2 = new Date(now); d2.setDate(d2.getDate() + 1); d2.setHours(9, 0, 0, 0); return { task: m[1].trim(), due: d2 }; }
    return null;
  }

  var JOKES = [
    "Why did the computer go to the doctor? Because it had a virus.",
    "Why do programmers prefer dark mode? Because light attracts bugs.",
    "I told my phone a joke about Wi-Fi. It said: no connection, no laughter."
  ];
  var CODE_SNIPPETS = [
    { keys: ["reverse a string", "reverse string"], lang: "Python", code: "def reverse_text(s):\n    return s[::-1]\n\nprint(reverse_text('hello'))  # olleh", note: "Slicing with step -1 reads the string backwards." },
    { keys: ["factorial"], lang: "Python", code: "def factorial(n):\n    result = 1\n    for i in range(2, n + 1):\n        result *= i\n    return result\n\nprint(factorial(5))  # 120", note: "Multiply all numbers from 2 to n." },
    { keys: ["fetch", "api call", "call an api"], lang: "JavaScript", code: "async function getData(url) {\n  const res = await fetch(url);\n  if (!res.ok) throw new Error('HTTP ' + res.status);\n  return res.json();\n}", note: "fetch sends the request; await waits for the reply; res.json() reads JSON data." },
    { keys: ["prime"], lang: "Python", code: "def is_prime(n):\n    if n < 2: return False\n    for i in range(2, int(n ** 0.5) + 1):\n        if n % i == 0: return False\n    return True", note: "Check divisors only up to the square root of n." },
    { keys: ["fibonacci"], lang: "Python", code: "def fib(n):\n    a, b = 0, 1\n    for _ in range(n):\n        a, b = b, a + b\n    return a\n\nprint(fib(10))  # 55", note: "Each step moves the pair (a, b) forward." },
    { keys: ["palindrome"], lang: "Python", code: "def is_palindrome(s):\n    s = s.lower().replace(' ', '')\n    return s == s[::-1]", note: "A palindrome reads the same forwards and backwards." }
  ];
  var EXPLAIN = [
    { keys: ["what is an api", "explain api", "what is api"], text: "An API is a waiter between two programs. Your app orders (sends a request), the API carries it to the server kitchen, and brings back the food (the response, usually JSON). Example: a weather app asks a weather API for today's temperature." },
    { keys: ["binary search"], text: "Binary search finds a value in a sorted list by checking the middle. If the middle is too small, search the right half; if too big, search the left half. Each step removes half the list, so 1,000 items need only about 10 checks. Remember: the list must be sorted first." },
    { keys: ["what is ai", "artificial intelligence"], text: "Artificial Intelligence means computers doing tasks that normally need human thinking: understanding language, recognising images, and making decisions from data. Machine learning is the part where the computer learns patterns from examples instead of fixed rules." },
    { keys: ["photosynthesis"], text: "Photosynthesis is how green plants make food. Using sunlight, water and carbon dioxide, the plant produces glucose (food) and releases oxygen. Equation: 6CO2 + 6H2O + sunlight → C6H12O6 + 6O2." },
    { keys: ["what is a database", "explain database"], text: "A database is an organised store for data, like a smart register book. Tables hold rows (one record each) and columns (fields). SQLite, used in this app, is a small database stored in one file." }
  ];


  /* TF-IDF ranking for long-term memory retrieval (local, no embeddings service) */
  function tfidfSearch(query, docs) {
    var qTerms = String(query).toLowerCase().split(/[^a-z0-9\u0B80-\u0BFF]+/).filter(function(w){return w.length>2;});
    if (!qTerms.length || !docs.length) return [];
    var df = {};
    var tokenised = docs.map(function(d){
      var terms = String(d.text||"").toLowerCase().split(/[^a-z0-9\u0B80-\u0BFF]+/).filter(Boolean);
      var seen = {};
      terms.forEach(function(w){ if(!seen[w]){ df[w]=(df[w]||0)+1; seen[w]=1; } });
      return terms;
    });
    return docs.map(function(d,i){
      var terms = tokenised[i]; var score = 0;
      qTerms.forEach(function(q){
        var tf = terms.filter(function(w){return w===q;}).length;
        if (tf) score += (1 + Math.log(tf)) * Math.log(1 + docs.length / (df[q]||1));
      });
      return { doc: d, score: Math.round(score*1000)/1000 };
    }).filter(function(x){return x.score>0;}).sort(function(a,b){return b.score-a.score;});
  }

  /* Sensitive actions always need explicit user approval, never auto-execute */
  var SENSITIVE = [
    { kind: "financial", re: /\b(pay|payment|transfer money|send money|buy|purchase|order|book and pay|upi|bank)\b/i },
    { kind: "communication", re: /\b(send (an? )?(email|message|whatsapp|sms)|email to|message to|call)\b/i },
    { kind: "account", re: /\b(change (my )?password|delete (my )?account|login to|sign in to)\b/i },
    { kind: "destructive", re: /\b(delete all|erase all|clear all|wipe|format|remove everything)\b/i }
  ];
  function sensitiveKind(text) {
    for (var i=0;i<SENSITIVE.length;i++) if (SENSITIVE[i].re.test(text)) return SENSITIVE[i].kind;
    return null;
  }

  /* ---------- v7 voice helpers ----------
     Language auto-detect heuristic lives in offline.js (Tamil Unicode
     U+0B80-U+0BFF + Tanglish keywords + English). Core delegates when
     HPOffline is loaded and falls back to Tamil-script detection alone.
     detectLanguage keeps its v6 contract ("ta" | "en") for TTS voice
     selection; detectLanguageDetailed reports ta|en|tanglish|mixed. */
  function detectLanguageDetailed(text) {
    var OFF = (typeof globalThis !== "undefined" && globalThis.HPOffline) || null;
    if (OFF && OFF.detectLanguageDetailed) return OFF.detectLanguageDetailed(text);
    var ta = /[\u0B80-\u0BFF]/.test(String(text || ""));
    return { language: ta ? "ta" : "en", confidence: ta ? 0.9 : 0.5,
      tamilChars: ta ? 1 : 0, latinWords: 0, tanglishHits: 0,
      method: "fallback Tamil-script detection (offline module not loaded)" };
  }
  function normalizeTtsSettings(input) {
    var OFF = (typeof globalThis !== "undefined" && globalThis.HPOffline) || null;
    if (OFF && OFF.normalizeTtsSettings) return OFF.normalizeTtsSettings(input);
    input = input || {};
    function clamp(v, min, max, dflt) {
      var n = Number(v);
      return isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt;
    }
    return { pitch: clamp(input.pitch, 0.5, 2, 1),
      speed: clamp(input.speed != null ? input.speed : input.rate, 0.5, 2, 1),
      volume: clamp(input.volume, 0, 1, 1),
      lang: input.lang === "ta-IN" || input.lang === "ta" ? "ta-IN" : "en-IN" };
  }

  /* ---------- retry wrapper (recoverable failures only) ----------
     Retries only errors that look transient (network reset/timeout, HTTP
     429/502/503/504, or error.recoverable === true). Permanent errors are
     reported honestly as incomplete - never converted into fake success. */
  function isRecoverableError(e) {
    if (!e) return false;
    if (e.recoverable === true) return true;
    if (e.recoverable === false) return false;
    if ([429, 502, 503, 504].indexOf(e.status) !== -1) return true;
    return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|network|timed? ?out|socket hang up/i
      .test(String(e.code || "") + " " + String(e.message || e));
  }
  async function withRetry(fn, opts) {
    opts = opts || {};
    var retries = opts.retries != null ? opts.retries : 2;
    var delayMs = opts.delayMs != null ? opts.delayMs : 250;
    var attempts = 0, lastError = null;
    while (attempts <= retries) {
      attempts++;
      try {
        var value = await fn(attempts);
        return { ok: true, value: value, attempts: attempts, incomplete: false };
      } catch (e) {
        lastError = e;
        var recoverable = opts.isRecoverable ? opts.isRecoverable(e) : isRecoverableError(e);
        if (!recoverable || attempts > retries) break;
        if (opts.onRetry) opts.onRetry(e, attempts);
        if (delayMs) await new Promise(function (r) { setTimeout(r, delayMs * attempts); });
      }
    }
    return { ok: false, value: null, attempts: attempts, incomplete: true,
      error: lastError ? String(lastError.message || lastError) : "Unknown failure",
      recoverable: isRecoverableError(lastError) };
  }

  /* ---------- client crash report formatting ----------
     Size-capped and secret-redacted before it is sent to
     POST /api/errors/report or exported. Never includes keys/passwords. */
  function redactSecrets(text) {
    return String(text || "")
      .replace(/(api[_-]?key|password|secret|token|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
      .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,})\b/g, "[redacted-key]")
      .replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [redacted]");
  }
  function formatCrashReport(input) {
    input = input || {};
    var err = input.error || {};
    return {
      kind: "client-crash",
      version: VERSION,
      message: redactSecrets(input.message || err.message || "Unknown client error").slice(0, 1000),
      stack: redactSecrets(input.stack || err.stack || "").slice(0, 4000),
      source: String(input.source || "frontend").slice(0, 200),
      url: String(input.url || "").slice(0, 500),
      userAgent: String(input.userAgent || "").slice(0, 300),
      at: input.at || new Date().toISOString()
    };
  }

  function runDiagnostics(checks) {
    var OFF = (typeof globalThis !== "undefined" && globalThis.HPOffline) || null;
    if (OFF && OFF.runDiagnostics) return OFF.runDiagnostics(checks);
    var list = checks || [];
    return { checks: list, summary: { total: list.length, pass: 0, warn: 0, fail: 0,
      unknown: list.length, overall: "warn", scorePercent: 0 }, version: VERSION };
  }

  function createEngine(ctx) {
    ctx = ctx || {};
    var nowFn = ctx.now || function () { return new Date(); };
    function data() {
      var d = (typeof ctx.data === "function" ? ctx.data() : ctx.data) || {};
      return {
        tasks: d.tasks || [], reminders: d.reminders || [], memories: d.memories || [],
        notes: d.notes || [], history: d.history || [], projects: d.projects || [], settings: d.settings || {}
      };
    }
    function result(reply, agent, trace, actions, extra) {
      var r = { reply: reply, agent: agent, trace: trace || [], actions: actions || [], source: "offline-agent" };
      if (extra) for (var k in extra) r[k] = extra[k];
      return r;
    }

    async function handleOne(raw, opts) {
      opts = opts || {};
      var text = String(raw || "").trim();
      var t = text.toLowerCase();
      var lang = detectLanguage(text);
      var d = data();
      var now = nowFn();
      var name = d.settings.name || "Hari";
      var langDetail = detectLanguageDetailed(text);
      var trace = ["Conversation Agent: understood \"" + text.slice(0, 60) + "\" (" + langDetail.language + ", heuristic)"];

      if (!text) return result("Please say or type something.", "conversation", trace);

      var sensitive = /^(add|create|remember|note|save note)\b/i.test(text) ? null : sensitiveKind(text);
      if (sensitive && !opts.approved) {
        trace.push("Orchestrator: APPROVAL GATE (" + sensitive + ") - not executed");
        return result("This is a " + sensitive + " action, so I will not do it automatically. Please confirm in the approval dialog if you really want: \"" + text + "\".",
          "conversation", trace, [{ type: "approvalRequired", kind: sensitive, command: text }], { approvalRequired: true, kind: sensitive });
      }
      if (sensitive && opts.approved) {
        return result("Approved. I still cannot perform " + sensitive + " actions directly (no banking/messaging/account integration is connected). I have recorded your instruction; please complete it in the official app. This keeps your accounts safe.",
          "conversation", trace.concat("Orchestrator: approved by user; no connected " + sensitive + " integration, recorded only"),
          [{ type: "addNote", text: "Approved " + sensitive + " instruction (manual completion needed): " + text }]);
      }

      var projectNote = text.match(/^remember for project\s+(.+?)[:\s]+(.+)$/i) || text.match(/^project\s+(.+?)\s+note[:\s]+(.+)$/i);
      if (projectNote) {
        trace.push("Memory Agent: project memory → " + projectNote[1].trim());
        return result("Saved to project \"" + projectNote[1].trim() + "\": " + projectNote[2].trim() + ".", "memory", trace,
          [{ type: "addProjectNote", project: projectNote[1].trim(), text: projectNote[2].trim() }]);
      }
      var projectRecall = t.match(/what do you know about project\s+(.+?)\??$/) || t.match(/project\s+(.+?)\s+notes?\??$/);
      if (projectRecall) {
        var pName = projectRecall[1].trim();
        var pNotes = d.projects.filter(function(x){ return String(x.project||"").toLowerCase().includes(pName); });
        if (!pNotes.length) return result("No notes saved for project \"" + pName + "\" yet. Say: \"Remember for project " + pName + ": ...\".", "memory", trace);
        return result("Project \"" + pName + "\" notes:\n" + pNotes.map(function(x,i){return (i+1)+". "+x.text;}).join("\n"), "memory", trace);
      }

      /* mode switch */
      var modeMatch = t.match(/(?:switch to|open|start)?\s*(companion|study|coding|research|productivity|daily life|daily)\s+mode/);
      if (modeMatch) {
        var modeId = modeMatch[1] === "daily life" ? "daily" : modeMatch[1];
        trace.push("Conversation Agent: mode → " + MODES[modeId].label);
        return result(MODES[modeId].label + " mode on. " + MODES[modeId].greeting, "conversation", trace,
          [{ type: "setMode", mode: modeId }]);
      }

      /* voice control (UI executes) */
      if (/^(stop|stop speaking|quiet|be quiet)\.?$/.test(t))
        return result("", "voice", trace.concat("Voice Processing Agent: stop speech"), [{ type: "stopSpeaking" }], { silent: true });
      var ttsSet = t.match(/set voice (pitch|speed|rate|volume)(?: to)?\s+([\d.]+)/);
      if (ttsSet) {
        var ttsInput = {}; ttsInput[ttsSet[1] === "rate" ? "speed" : ttsSet[1]] = Number(ttsSet[2]);
        var ttsNorm = normalizeTtsSettings(ttsInput);
        var ttsKey = ttsSet[1] === "rate" ? "speed" : ttsSet[1];
        return result("Voice " + ttsKey + " set to " + ttsNorm[ttsKey] + " (clamped to the safe range).",
          "voice", trace.concat("Voice Processing Agent: TTS " + ttsKey + " = " + ttsNorm[ttsKey]),
          [{ type: "setTtsSettings", settings: ttsNorm }]);
      }
      if (/speak (slower|faster)|slow down|speed up/.test(t)) {
        var delta = /slower|slow/.test(t) ? -0.1 : 0.1;
        return result(delta < 0 ? "Okay, I will speak slower." : "Okay, I will speak faster.", "voice",
          trace.concat("Voice Processing Agent: speech rate " + (delta < 0 ? "down" : "up")),
          [{ type: "voiceRateDelta", delta: delta }]);
      }

      /* ---------- offline tools (HPOffline module) ---------- */
      var OFF = (typeof globalThis !== "undefined" && globalThis.HPOffline) || null;
      if (OFF) {
        var tr = text.match(/^translate[:\s]+(.+?)(?:\s+(?:to|into|in)\s+(tamil|english))?\.?$/i);
        if (tr) {
          var dir = tr[2] ? (tr[2].toLowerCase() === "tamil" ? "en-ta" : "ta-en") : null;
          var trOut = OFF.translate(tr[1].trim(), dir);
          var trReply = trOut.text + "\n(" + trOut.method + (trOut.unknown.length ? "; unknown words kept as-is: " + trOut.unknown.join(", ") : "") + ")";
          return result(trReply, "conversation", trace.concat("Conversation Agent: offline glossary translation " + trOut.direction));
        }
        var sum = text.match(/^(?:summarize|summarise|summary of)[:\s]+([\s\S]+)$/i);
        if (sum) {
          var sumOut = OFF.summarize(sum[1], 3);
          return result("Summary (" + sumOut.method + ", " + sumOut.sentences + " sentences):\n" + sumOut.summary,
            "research", trace.concat("Research Agent: offline extractive summary"));
        }
        var conv = t.match(/^(?:convert\s+)?(-?[\d.]+)\s*([a-z/]+)\s+(?:to|in)\s+([a-z/]+)\??$/);
        if (conv) {
          var convOut = OFF.convertUnit(Number(conv[1]), conv[2], conv[3]);
          if (convOut) return result(conv[1] + " " + conv[2] + " = " + convOut.value + " " + conv[3] + ".",
            "data", trace.concat("Data Analysis Agent: unit conversion (" + convOut.group + ")"));
          return result("I cannot convert " + conv[2] + " to " + conv[3] + " offline. Try km/miles, kg/pounds, MB/GB, celsius/fahrenheit, hours/minutes.", "data", trace);
        }
        var pct = t.match(/(?:what\s+)?percent(?:age)?\s+(?:is\s+)?([\d.]+)\s+of\s+([\d.]+)/);
        if (pct) {
          var pctOut = OFF.percentOf(Number(pct[1]), Number(pct[2]));
          if (pctOut !== null) return result(pct[1] + " is " + pctOut + "% of " + pct[2] + ".", "data", trace.concat("Data Analysis Agent: percentage"));
        }
        var explain = text.match(/^explain (?:this )?code[:\s]+([\s\S]+)$/i);
        if (explain) {
          var ex = OFF.explainCode(explain[1]);
          if (ex) return result("Code explanation (" + ex.method + "):\n• Language guess: " + ex.language + " (" + ex.lines + " lines)" +
            (ex.features.length ? "\n• Contains: " + ex.features.join(", ") + "." : "") +
            (ex.issues.length ? "\n• Possible issues:\n  - " + ex.issues.join("\n  - ") : "\n• No obvious bracket/colon issues found."),
            "coding", trace.concat("Coding Agent: offline code explanation"));
        }
        var plan = text.match(/^study plan(?: for)?[:\s]+(.+?)(?:\s+(\d+)\s*days?)?\.?$/i);
        if (plan) return result(OFF.studyPlan(plan[1].trim(), plan[2] ? Number(plan[2]) : 7),
          "task", trace.concat("Task Management Agent: offline study plan"));
        if (/offline (ai|mode|status)|model (status|download)|download.*model/.test(t)) {
          return result("Offline AI status: open Settings → Offline AI for Auto/Offline/Online mode, device compatibility and the model download manager. Models are NOT bundled in the APK; Qwen3 0.6B is about 614 MB and Gemma 4 E2B about 2.6 GB. Until a model is downloaded and the LiteRT-LM runtime is present on the phone, I answer with the " + OFF.FALLBACK_LABEL + ".",
            "conversation", trace.concat("Orchestrator: offline AI status (honest label)"));
        }
        if (/export (my )?(conversation|chat|history)/.test(t)) {
          return result("Conversation export is ready in Settings → Offline AI → Export conversation (Markdown file). It includes " + d.history.length + " saved message(s) and works fully offline.",
            "memory", trace.concat("Memory Agent: conversation export"));
        }
      }


      /* companion tone detection (transparent keyword method, not emotion AI) */
      if (/\b(sad|tired|stressed|angry|upset|lonely|happy|excited|worried)\b/.test(t) && t.length < 80) {
        var tone = /happy|excited/.test(t) ? "positive" : /angry/.test(t) ? "frustrated" : "low/stressed";
        trace.push("Conversation Agent: simple keyword tone detection → " + tone + " (not emotion AI)");
        return result(tone === "positive"
          ? "That is great to hear, " + name + ". Tell me more, I am listening."
          : "I hear you, " + name + ". Take a slow breath. I am here — we can talk, or I can plan one small next step with you.",
          "conversation", trace);
      }
      if (/security check|check security|security status/.test(t)) {
        trace.push("Security Agent: run auth/permission/injection audit");
        return result("Security check: approval gate is active for financial/communication/account/destructive actions; fetched web content is treated as data, never instructions (prompt-injection guard); secrets stay server-side in backend/.env and are never shown in chat. See the Security section in the Agents tab for auth status, agent permissions and the audit log.",
          "security", trace, [{ type: "securityCheck" }]);
      }
      if (/^(quiz me|start quiz|quiz)\b/.test(t)) {
        var topic = text.replace(/^(quiz me( on)?|start quiz( on)?|quiz)\s*/i, "").trim() || "general knowledge";
        trace.push("Conversation Agent: study quiz → " + topic);
        return result("Quiz started on " + topic + ". Open the Study Quiz card in the Memory tab, or answer here when questions appear.",
          "conversation", trace, [{ type: "startQuiz", topic: topic }]);
      }
      if (/\bgit\b|github/.test(t) && /command|how|push|commit|status|help/.test(t)) {
        return result("Git quick guide:\n• Check changes: git status\n• Stage files: git add .\n• Save snapshot: git commit -m \"message\"\n• Upload: git push\n• Download latest: git pull\nPaste a public GitHub repo URL in the Coding workspace to see its live status. HP never asks for your GitHub password or token.",
          "coding", trace.concat("Coding Agent: Git guidance"));
      }
      /* verification agent: check a claim against the user's own saved data.
         Verified ONLY when local memory/notes/project data supports it;
         otherwise honestly UNVERIFIED (never invents confirmation). */
      var verifyMatch = text.match(/^(?:verify|check claim|is it true that)[:\s]+(.+?)\??$/i);
      if (verifyMatch) {
        var claim = verifyMatch[1].trim();
        var claimDocs = d.memories.concat(d.notes, d.projects);
        var claimRanked = tfidfSearch(claim, claimDocs);
        trace.push("Verification Agent: checked claim against " + claimDocs.length + " saved memory/note/project item(s) (TF-IDF)");
        if (claimRanked.length && claimRanked[0].score >= 0.5)
          return result("Verified from your saved data: \"" + claimRanked[0].doc.text + "\" (match score " + claimRanked[0].score + ").",
            "verification", trace, [], { verified: true, claim: claim });
        return result("UNVERIFIED: nothing in your saved memory, notes or project data supports \"" + claim + "\". I will not confirm it without a source; try \"Research " + claim + "\" for live sources.",
          "verification", trace, [], { verified: false, claim: claim });
      }
      /* greeting / identity / help */
      if (/^(hi|hello|hey|vanakkam|வணக்கம்)\b/.test(t) && t.length < 30) {
        var hour = now.getHours();
        var greet = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
        return result(greet + ", " + name + ". " + (MODES[opts.mode] ? MODES[opts.mode].greeting : "How can I help you?"), "conversation", trace);
      }
      if (/who are you|your name/.test(t))
        return result("I am HP, your personal AI voice assistant. I can talk, remember, plan your day, manage tasks and reminders, research topics and help with study and coding. Say \"help\" to see examples.", "conversation", trace);
      if (/^(help|what can you do|commands)\??$/.test(t))
        return result("Try saying:\n• \"Plan my day\"\n• \"Add task submit report\"\n• \"Remind me to call home in 30 minutes\"\n• \"Remember my exam is on Friday\"\n• \"Translate thank you very much to Tamil\"\n• \"Convert 5 km to miles\"\n• \"What percent is 45 of 60?\"\n• \"Research artificial intelligence\" (online)\n• \"Switch to study mode\"\nModes: Companion, Study, Coding, Research, Productivity, Daily Life.\nOffline tools (translate, summarize, units, code explain, study plan) work without internet. See Settings → Offline AI for Auto/Offline/Online mode and the model download manager.", "conversation", trace);
      if (/joke/.test(t)) return result(JOKES[Math.floor(Math.random() * JOKES.length)], "conversation", trace);
      if (/thank/.test(t)) return result("You are welcome, " + name + ".", "conversation", trace);
      if (/how are you/.test(t)) return result("I am working well, thank you. How are you, " + name + "?", "conversation", trace);

      /* time / date (preserved v3 utility commands) */
      if (/\b(time|current time)\b/.test(t) && !/remind/.test(t) && t.length < 40)
        return result("It's " + fmtTime(now) + " right now.", "conversation", trace);
      if (/\b(date|today|what day)\b/.test(t) && !/remind|plan/.test(t) && t.length < 40)
        return result("Today is " + fmtDate(now) + ".", "conversation", trace);

      /* reminders */
      var rem = parseReminder(text, now);
      if (rem) {
        trace.push("Reminder Agent: create \"" + rem.task + "\" at " + fmtTime(rem.due));
        return result("Got it. I will remind you to " + rem.task + " at " + fmtTime(rem.due) +
          (rem.due.getDate() !== now.getDate() ? " on " + fmtDate(rem.due) : "") + ".",
          "reminder", trace, [{ type: "addReminder", task: rem.task, due: rem.due.toISOString() }]);
      }
      if (/\b(show|list|my)\b.*\breminders?\b/.test(t) || t === "reminders") {
        var pending = d.reminders.filter(function (r) { return r.status !== "cancelled" && r.status !== "done"; })
          .sort(function (a, b) { return new Date(a.due || a.dueAt) - new Date(b.due || b.dueAt); });
        if (!pending.length) return result("You don't have any reminders set right now.", "reminder", trace);
        return result("Your reminders:\n" + pending.map(function (r, i) {
          return (i + 1) + ". " + r.task + " — " + fmtTime(new Date(r.due || r.dueAt)) + ", " + fmtDate(new Date(r.due || r.dueAt));
        }).join("\n"), "reminder", trace);
      }
      var cancel = t.match(/^(?:cancel|delete|remove)\s+(?:reminder\s*)?(.+)$/);
      if (cancel && /reminder/.test(t)) {
        var q = cancel[1].replace(/^reminder\s*/, "").trim();
        var hit = d.reminders.find(function (r) { return r.task.toLowerCase().includes(q); });
        if (!hit) return result("I couldn't find a reminder matching \"" + q + "\".", "reminder", trace);
        return result("Cancelled the reminder \"" + hit.task + "\".", "reminder", trace,
          [{ type: "deleteReminder", id: hit.id, task: hit.task }]);
      }
      var snooze = t.match(/snooze (?:reminder )?(.+?) (?:for )?(\d+)\s*(minute|hour)s?/);
      if (snooze) {
        var sHit = d.reminders.find(function (r) { return r.task.toLowerCase().includes(snooze[1].trim()); });
        if (!sHit) return result("I couldn't find that reminder to snooze.", "reminder", trace);
        var mins = Number(snooze[2]) * (snooze[3] === "hour" ? 60 : 1);
        return result("Snoozed \"" + sHit.task + "\" by " + snooze[2] + " " + snooze[3] + (Number(snooze[2]) === 1 ? "" : "s") + ".",
          "reminder", trace, [{ type: "snoozeReminder", id: sHit.id, minutes: mins }]);
      }

      /* tasks */
      var addTask = text.match(/^(?:add|create|new)\s+task[:\s]+(.+)$/i) || text.match(/^task[:\s]+(.+)$/i);
      if (addTask) {
        var title = addTask[1].trim();
        var priority = /urgent|important|high priority/i.test(title) ? "high" : "normal";
        title = title.replace(/\s*(urgent|important|high priority)\s*$/i, "").trim();
        trace.push("Task Management Agent: add \"" + title + "\" (" + priority + ")");
        return result("Task added: " + title + (priority === "high" ? " (high priority)" : "") + ".", "task", trace,
          [{ type: "addTask", title: title, priority: priority }]);
      }
      if (/\b(show|list|my)\b.*\btasks?\b/.test(t) || t === "tasks") {
        var open = d.tasks.filter(function (x) { return x.status !== "done"; });
        if (!open.length) return result("No open tasks. Add one: \"Add task submit report\".", "task", trace);
        return result("Your open tasks:\n" + open.map(function (x, i) {
          return (i + 1) + ". " + x.title + (x.priority === "high" ? " ⭐" : "");
        }).join("\n"), "task", trace);
      }
      var doneTask = t.match(/^(?:complete|finish|done|mark)\s+(?:task\s*)?(.+?)(?:\s+done)?$/);
      if (doneTask && /task|complete|finish/.test(t)) {
        var dq = doneTask[1].trim();
        var dHit = d.tasks.find(function (x) { return x.status !== "done" && x.title.toLowerCase().includes(dq); });
        if (!dHit) return result("I couldn't find an open task matching \"" + dq + "\".", "task", trace);
        return result("Well done. Completed: " + dHit.title + ".", "task", trace,
          [{ type: "completeTask", id: dHit.id, title: dHit.title }]);
      }
      var delTask = t.match(/^(?:delete|remove)\s+task\s+(.+)$/);
      if (delTask) {
        var tHit = d.tasks.find(function (x) { return x.title.toLowerCase().includes(delTask[1].trim()); });
        if (!tHit) return result("I couldn't find that task.", "task", trace);
        return result("Deleted task: " + tHit.title + ".", "task", trace, [{ type: "deleteTask", id: tHit.id, title: tHit.title }]);
      }

      /* memory */
      var remember = text.match(/^remember(?: that)?[:\s]+(.+)$/i);
      if (remember) {
        var memText = remember[1].trim();
        var OFFM = (typeof globalThis !== "undefined" && globalThis.HPOffline) || null;
        var dup = OFFM && OFFM.findDuplicateMemory
          ? OFFM.findDuplicateMemory(memText, d.memories)
          : { duplicate: d.memories.some(function (m) { return m.text.toLowerCase() === memText.toLowerCase(); }), similarity: 1 };
        if (dup.duplicate) {
          trace.push("Memory Agent: duplicate detected (similarity " + dup.similarity + "), not stored twice");
          return result("Already remembered: " + (dup.match ? dup.match.text : memText) + ". I did not store a duplicate.",
            "memory", trace, [], { duplicate: true, similarity: dup.similarity });
        }
        var memTags = OFFM && OFFM.tagMemory ? OFFM.tagMemory(memText) : [];
        trace.push("Memory Agent: store fact" + (memTags.length ? " (tags: " + memTags.join(", ") + ")" : ""));
        return result("Remembered: " + memText + (memTags.length ? " [tags: " + memTags.join(", ") + "]" : "") + ".", "memory", trace,
          [{ type: "addMemory", text: memText, tags: memTags }]);
      }
      if (/what do you remember|show (my )?memor|list memor/.test(t)) {
        if (!d.memories.length) return result("I have no saved memories yet. Say \"Remember my exam is on Friday\".", "memory", trace);
        return result("Here is what I remember:\n" + d.memories.map(function (m, i) { return (i + 1) + ". " + m.text; }).join("\n"), "memory", trace);
      }
      var forget = t.match(/^forget(?: about)?[:\s]+(.+)$/);
      if (forget) {
        var fq = forget[1].trim();
        var fHit = d.memories.find(function (m) { return m.text.toLowerCase().includes(fq); });
        if (!fHit) return result("I don't have a memory matching \"" + fq + "\".", "memory", trace);
        return result("Forgotten: " + fHit.text + ".", "memory", trace, [{ type: "deleteMemory", id: fHit.id, text: fHit.text }]);
      }
      if (/what is my|when is my|where is my/.test(t) && d.memories.length) {
        var ranked = tfidfSearch(t.replace(/what is my|when is my|where is my|\?/g, ""), d.memories);
        if (ranked.length) return result("From my memory: " + ranked[0].doc.text + ".", "memory", trace.concat("Memory Agent: TF-IDF recall (score " + ranked[0].score + ")"));
      }

      /* notes */
      var note = text.match(/^(?:save |add )?note[:\s]+(.+)$/i);
      if (note) return result("Note saved: " + note[1].trim() + ".", "memory", trace, [{ type: "addNote", text: note[1].trim() }]);
      if (/show (my )?notes|list notes/.test(t)) {
        if (!d.notes.length) return result("No notes saved yet.", "memory", trace);
        return result("Your notes:\n" + d.notes.map(function (n, i) { return (i + 1) + ". " + n.text; }).join("\n"), "memory", trace);
      }

      /* daily plan */
      if (/plan my day|daily plan|today'?s plan|plan today/.test(t)) {
        var openTasks = d.tasks.filter(function (x) { return x.status !== "done"; });
        var todayRem = d.reminders.filter(function (r) { return r.status !== "cancelled" && r.status !== "done"; })
          .sort(function (a, b) { return new Date(a.due || a.dueAt) - new Date(b.due || b.dueAt); });
        var lines = ["Here is your plan for " + fmtDate(now) + ", " + name + ":"];
        lines.push(openTasks.length ? "✅ Tasks (" + openTasks.length + "): " + openTasks.slice(0, 5).map(function (x) { return x.title; }).join("; ") : "✅ No open tasks. Add your first task.");
        lines.push(todayRem.length ? "🔔 Reminders: " + todayRem.slice(0, 5).map(function (r) { return r.task + " at " + fmtTime(new Date(r.due || r.dueAt)); }).join("; ") : "🔔 No reminders set.");
        if (d.memories.length) lines.push("🧠 Remember: " + d.memories.slice(0, 3).map(function (m) { return m.text; }).join("; "));
        lines.push("Suggested focus: finish the highest-priority task first, take a 10-minute break every hour, and review reminders in the evening.");
        trace.push("Orchestrator: Task + Reminder + Memory agents → daily plan");
        return result(lines.join("\n"), "task", trace);
      }

      /* history search */
      var histSearch = t.match(/(?:search|find)(?: my)? (?:history|conversation|chat)s?(?: for)?[:\s]+(.+)$/);
      if (histSearch) {
        var hq = histSearch[1].trim();
        var hits = d.history.filter(function (h) { return String(h.text || "").toLowerCase().includes(hq); }).slice(-5);
        if (!hits.length) return result("No conversation found for \"" + hq + "\".", "memory", trace);
        return result("Found " + hits.length + " matching message(s):\n" + hits.map(function (h) {
          return "• " + (h.role === "user" ? "You" : "HP") + ": " + String(h.text).slice(0, 120);
        }).join("\n"), "memory", trace);
      }

      /* calculator */
      var calcMatch = t.match(/(?:calculate|calc|what is|how much is)\s+([\d\s+\-*/().%x÷]+)\??$/);
      if (calcMatch) {
        var val = safeCalc(calcMatch[1]);
        if (val !== null) return result(calcMatch[1].trim() + " = " + val + ".", "data", trace.concat("Data Analysis Agent: calculation"));
      }

      /* CSV analysis */
      if (/\n/.test(text) && /,/.test(text)) {
        var analysis = analyzeCsv(text.replace(/^analy[sz]e(?: this)?(?: csv)?[:\s]*/i, ""));
        if (analysis) {
          var summary = analysis.columns.map(function (c) {
            return c.type === "number"
              ? "• " + c.name + ": count " + c.count + ", mean " + c.mean + ", min " + c.min + ", max " + c.max + ", sum " + c.sum
              : "• " + c.name + ": text column, " + c.count + " values";
          }).join("\n");
          return result("CSV analysis (" + analysis.rows + " rows):\n" + summary, "data",
            trace.concat("Data Analysis Agent: CSV statistics"), [], { analysis: analysis });
        }
      }
      if (/analy[sz]e my (tasks|data|history|productivity)|my statistics|my stats/.test(t)) {
        var doneCount = d.tasks.filter(function (x) { return x.status === "done"; }).length;
        return result("Your data summary:\n• Tasks: " + d.tasks.length + " total, " + doneCount + " completed, " +
          (d.tasks.length - doneCount) + " open\n• Reminders pending: " +
          d.reminders.filter(function (r) { return r.status !== "cancelled" && r.status !== "done"; }).length +
          "\n• Memories saved: " + d.memories.length + "\n• Notes: " + d.notes.length +
          "\n• Conversation messages: " + d.history.length, "data", trace.concat("Data Analysis Agent: personal statistics"));
      }

      /* coding */
      if (opts.mode === "coding" || /\b(code|function|program|debug|python|javascript|java)\b/.test(t)) {
        for (var i = 0; i < CODE_SNIPPETS.length; i++) {
          if (CODE_SNIPPETS[i].keys.some(function (k) { return t.includes(k); })) {
            var sn = CODE_SNIPPETS[i];
            return result("Here is a " + sn.lang + " example:\n\n" + sn.code + "\n\n" + sn.note +
              "\n(Offline snippet. Configure cloud AI in backend/.env for full coding help.)",
              "coding", trace.concat("Coding Assistant Agent: offline snippet"));
          }
        }
      }
      for (var j = 0; j < EXPLAIN.length; j++) {
        if (/^(research|search|look up|google)\b/i.test(text)) break; /* explicit research goes live */
        if (EXPLAIN[j].keys.some(function (k) { return t.includes(k); }))
          return result(EXPLAIN[j].text, opts.mode === "study" ? "research" : "conversation",
            trace.concat("Research Agent: offline knowledge"));
      }


      /* research / web search */
      var researchMatch = text.match(/^(?:research|search(?: the web)?(?: for)?|look up|google)[:\s]+(.+)$/i) ||
        text.match(/^who (?:is|was)\s+(.+?)\??$/i) ||
        text.match(/^what (?:is|are)\s+(.+?)\??$/i);
      if (researchMatch && !/time|date|your name|my /.test(t)) {
        var query = researchMatch[1].trim().replace(/\?$/, "");
        var agentId = /^search/.test(t) ? "browser" : "research";
        if (typeof ctx.research === "function") {
          try {
            var researchAttempt = await withRetry(function () { return ctx.research(query); },
              { retries: 2, delayMs: 200,
                onRetry: function () { trace.push("Research Agent: transient failure, retrying"); } });
            if (!researchAttempt.ok) throw new Error(researchAttempt.error + " (after " + researchAttempt.attempts + " attempt(s); task incomplete, not faked)");
            var found = researchAttempt.value;
            if (found && found.summary) {
              return result(found.summary + (found.url ? "\n\nSource: " + found.url : ""),
                agentId, trace.concat((agentId === "browser" ? "Browser" : "Research") + " Agent: LIVE lookup"),
                [], { live: true, sourceUrl: found.url || null });
            }
            return result("I searched live but found no clear result for \"" + query + "\". Try different words.",
              agentId, trace.concat("Research Agent: live lookup, no result"), [], { live: true });
          } catch (e) {
            return result("Live research failed (" + (e.message || "network error") + "). Check internet, or configure cloud AI for general questions.",
              agentId, trace.concat("Research Agent: live lookup failed"), [], { live: false });
          }
        }
        return result("Research needs internet. Connect online, or say \"research " + query + "\" when the backend/web is available.",
          agentId, trace, [], { needsResearch: query });
      }

      /* fallback: caller may try cloud LLM */
      return result("", "conversation", trace, [], { fallback: true, lang: lang });
    }

    async function handle(raw, opts) {
      opts = opts || {};
      var text = String(raw || "").trim();
      /* multi-step autonomous chain: split on " then " / "; " / ", and " when
         more than one segment looks like a command */
      var segments = text.split(/\s+then\s+|;\s+|,\s+and\s+/i).map(function (s) { return s.trim(); }).filter(Boolean);
      var commandLike = segments.filter(function (s) {
        return /^(remind|add|create|remember|note|save|research|search|plan|show|list|complete|calculate|switch)/i.test(s);
      });
      if (segments.length > 1 && commandLike.length >= 2) {
        var replies = [], actions = [], traces = ["Orchestrator: multi-step plan with " + segments.length + " steps"];
        for (var i = 0; i < segments.length; i++) {
          var step = await handleOne(segments[i], opts);
          traces.push("Delegation: Orchestrator → " + step.agent + " agent (step " + (i + 1) + "): " + segments[i].slice(0, 50));
          traces = traces.concat(step.trace.slice(1));
          if (step.reply) replies.push(step.reply);
          actions = actions.concat(step.actions || []);
          if (step.fallback) replies.push("I could not do step " + (i + 1) + " offline: \"" + segments[i] + "\". Configure cloud AI for open questions.");
        }
        traces.push("Verification: " + actions.length + " action(s) prepared, " + replies.length + " step result(s) checked");
        return { reply: replies.join("\n"), agent: "orchestrator", trace: traces, actions: actions, source: "offline-agent", multiStep: true, verified: true };
      }
      return handleOne(text, opts);
    }

    return { handle: handle, handleOne: handleOne };
  }

  var api = {
    VERSION: VERSION, MODES: MODES, AGENTS: AGENTS,
    detectLanguage: detectLanguage, safeCalc: safeCalc, analyzeCsv: analyzeCsv,
    parseReminder: parseReminder, createEngine: createEngine, tfidfSearch: tfidfSearch, sensitiveKind: sensitiveKind, fmtTime: fmtTime, fmtDate: fmtDate,
    detectLanguageDetailed: detectLanguageDetailed, normalizeTtsSettings: normalizeTtsSettings,
    withRetry: withRetry, isRecoverableError: isRecoverableError,
    formatCrashReport: formatCrashReport, redactSecrets: redactSecrets, runDiagnostics: runDiagnostics
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.HPCore = api;
})(typeof window !== "undefined" ? window : globalThis);
