/* HP AI Assistant v7.1 - offline intelligence module.
   Shared by web frontend, Android APK (WebView assets), Node backend, tests.

   HONEST STATUS: this is a genuinely improved OFFLINE FALLBACK ENGINE.
   It is NOT a language model. Real on-device SLM inference runs through
   LiteRT-LM (see MODEL_CATALOG + native ModelManager) only after the user
   downloads a .litertlm model on a compatible Android phone; until then the
   runtime adapter reports NOT_RUN and this engine answers instead.
   Everything here works with zero internet and zero API keys. */
(function (global) {
  "use strict";

  var VERSION = "7.1";
  var FALLBACK_LABEL = "Offline fallback engine — not an LLM";

  /* ---------- downloadable on-device model catalog ----------
     Verified 2026-12-20 against official sources:
     - LiteRT-LM Android library: com.google.ai.edge.litertlm:litertlm-android
       (Google AI Edge docs, developers.google.com/edge/litert-lm/android).
       Kotlin API; model is one .litertlm file, never bundled in the APK.
     - Qwen3-0.6B.litertlm: litert-community/Qwen3-0.6B on Hugging Face,
       dynamic INT8, context 4096, ~586-614 MB.
     - gemma-4-E2B-it.litertlm: litert-community/gemma-4-E2B-it-litert-lm,
       ~2.6 GB, Apache 2.0 (Android Developers LiteRT-LM guidance).
     Download URLs use the standard Hugging Face resolve pattern for the
     verified repo + file names. Sizes are approximate; the model manager
     verifies the downloaded byte count against minBytes before use. */
  var MODEL_CATALOG = [
    {
      id: "qwen3-0.6b",
      name: "Qwen3 0.6B (LiteRT-LM)",
      file: "Qwen3-0.6B.litertlm",
      repo: "litert-community/Qwen3-0.6B",
      url: "https://huggingface.co/litert-community/Qwen3-0.6B/resolve/main/Qwen3-0.6B.litertlm",
      sizeMB: 614, minBytes: 500 * 1024 * 1024,
      minRamGB: 3, recommendedRamGB: 4, contextTokens: 4096,
      languages: "Multilingual (English strong; Tamil basic)", sha256: null, /* no official SHA-256 published for this catalog entry */
      note: "Smallest model. Best first download for mid-range phones. Needs LiteRT-LM runtime on device."
    },
    {
      id: "gemma4-e2b",
      name: "Gemma 4 E2B IT (LiteRT-LM)",
      file: "gemma-4-E2B-it.litertlm",
      repo: "litert-community/gemma-4-E2B-it-litert-lm",
      url: "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm",
      sizeMB: 2600, minBytes: 2200 * 1024 * 1024,
      minRamGB: 6, recommendedRamGB: 8, contextTokens: 32768,
      languages: "140+ languages incl. Tamil (model card claim, unverified here)", sha256: null, /* no official SHA-256 published for this catalog entry */
      note: "Large download (about 2.6 GB). Only for phones with 6 GB+ RAM and plenty of free storage."
    }
  ];

  function modelById(id) {
    for (var i = 0; i < MODEL_CATALOG.length; i++)
      if (MODEL_CATALOG[i].id === id) return MODEL_CATALOG[i];
    return null;
  }

  /* device: {ramGB, freeGB, abi, androidSdk} - any field may be null/unknown.
     Returns {ok, level: ok|warn|blocked|unknown, reasons[]}. Never guesses:
     unknown hardware gives level "unknown", not a fake pass. */
  function checkCompatibility(model, device) {
    device = device || {};
    var reasons = [], blocked = false, warn = false, unknown = false;
    var needGB = model.sizeMB / 1024 * 1.3; /* download + working space */
    if (device.freeGB == null) { unknown = true; reasons.push("Free storage unknown on this device."); }
    else if (device.freeGB < needGB) { blocked = true; reasons.push("Needs about " + needGB.toFixed(1) + " GB free; only " + device.freeGB.toFixed(1) + " GB free."); }
    else reasons.push("Storage OK (" + device.freeGB.toFixed(1) + " GB free).");
    if (device.ramGB == null) { unknown = true; reasons.push("RAM unknown on this device."); }
    else if (device.ramGB < model.minRamGB) { blocked = true; reasons.push("Needs at least " + model.minRamGB + " GB RAM; this phone has about " + device.ramGB.toFixed(1) + " GB."); }
    else if (device.ramGB < model.recommendedRamGB) { warn = true; reasons.push("RAM is below the recommended " + model.recommendedRamGB + " GB; answers may be slow."); }
    else reasons.push("RAM OK (about " + device.ramGB.toFixed(1) + " GB).");
    if (device.abi && !/arm64|aarch64|x86_64/.test(device.abi)) {
      blocked = true; reasons.push("CPU type " + device.abi + " is not a 64-bit LiteRT-LM target.");
    }
    if (device.androidSdk != null && device.androidSdk < 24) {
      blocked = true; reasons.push("LiteRT-LM needs Android 7 (API 24) or newer.");
    }
    return {
      ok: !blocked,
      level: blocked ? "blocked" : warn ? "warn" : unknown ? "unknown" : "ok",
      reasons: reasons
    };
  }

  function downloadProgress(downloaded, total) {
    if (!total || total <= 0) return { percent: null, label: "Downloading…" };
    var pct = Math.max(0, Math.min(100, Math.round(downloaded / total * 100)));
    return { percent: pct, label: pct + "% (" + (downloaded / 1048576).toFixed(0) + " / " + (total / 1048576).toFixed(0) + " MB)" };
  }

  /* A downloaded file is only trusted when its size is plausible for the
     catalog entry. This catches truncated/corrupt downloads; it is NOT a
     cryptographic checksum (upstream publishes no stable SHA-256 we could
     verify here), and the UI says so. */
  function verifyModelFile(model, actualBytes) {
    if (!actualBytes) return { ok: false, reason: "File is empty or missing." };
    if (actualBytes < model.minBytes)
      return { ok: false, reason: "File is too small (" + (actualBytes / 1048576).toFixed(0) + " MB, expected about " + model.sizeMB + " MB). Download may be incomplete." };
    return { ok: true, reason: "Size looks correct (" + (actualBytes / 1048576).toFixed(0) + " MB). Size check only — no upstream checksum was available to verify." };
  }

  /* ---------- Smart AI Router v2 (hybrid brain switching) ----------
     mode: auto|offline|online. Facts in, decision out; pure + testable.
     Inputs: online, cloudConfigured, cloudHealthy (true|false|null/unknown),
     localModelReady (alias modelReady), privacyMode (hard local-only),
     latencyMs (last measured cloud latency, may be null).
     Returns {engine, brain, label, reason, fallbackReason, error} where
     engine is online|local-llm|fallback|online-research|error and brain
     keeps the v6 names for existing UI. Cloud is NEVER claimed available
     offline or when unhealthy; a forced-online failure is an honest
     engine:"error" state with the labelled fallback named as fallback. */
  var ROUTER_SLOW_LATENCY_MS = 8000;
  function hybridDecision(input) {
    input = input || {};
    var mode = input.mode || "auto";
    var online = !!input.online;
    var cloud = !!input.cloudConfigured;
    var modelReady = !!(input.localModelReady != null ? input.localModelReady : input.modelReady);
    var healthy = input.cloudHealthy; /* true | false | null/undefined = not checked yet */
    var latencyMs = (typeof input.latencyMs === "number" && isFinite(input.latencyMs)) ? input.latencyMs : null;
    var slow = latencyMs !== null && latencyMs > ROUTER_SLOW_LATENCY_MS;
    function local(fallbackReason, prefix) {
      return modelReady
        ? { engine: "local-llm", brain: "ondevice-slm", label: "Offline AI (on-device model)",
            reason: prefix + " Downloaded on-device model answers; no cloud used.", fallbackReason: fallbackReason || null, error: null }
        : { engine: "fallback", brain: "offline-fallback", label: FALLBACK_LABEL,
            reason: prefix + " No on-device model is downloaded yet, so the " + FALLBACK_LABEL + " answers.",
            fallbackReason: fallbackReason || null, error: null };
    }
    function cloudOk(prefix) {
      return { engine: "online", brain: "cloud-llm", label: "Online AI (cloud)",
        reason: prefix + (healthy === true ? " Cloud health check passed." : " Cloud health not checked yet; will fall back honestly if the provider fails.") +
          (slow ? " Last cloud latency was slow (" + Math.round(latencyMs) + " ms)." : ""),
        fallbackReason: null, error: null };
    }
    function forcedOnlineError(code, why) {
      var fb = local(why, "Online mode selected but " + why);
      fb.engine = "error"; fb.error = code;
      fb.label = FALLBACK_LABEL + " (online unavailable)";
      fb.reason += " Cloud features are NOT available offline in this state; this is an error state, not cloud AI.";
      return fb;
    }
    if (input.privacyMode) {
      /* Offline Privacy Mode is a HARD local-only switch: cloud and live
         research are refused even when online + configured + healthy. */
      var priv = local("Privacy Mode is ON: cloud AI and live research are refused; only on-device engines may answer.",
        "Privacy Mode ON (hard local-only).");
      priv.privacyMode = true;
      priv.refused = ["cloud-llm", "online-research"];
      if (mode === "online") priv.error = "PRIVACY_MODE";
      return priv;
    }
    if (mode === "offline") {
      /* manual offline is always respected, even if cloud is healthy */
      return local(null, "Offline mode selected (manual).");
    }
    if (mode === "online") {
      if (!online) return forcedOnlineError("ONLINE_UNAVAILABLE", "there is no internet connection.");
      if (!cloud) return { engine: "online-research", brain: "online-research", label: "Online research (no cloud AI key)",
        reason: "Online mode selected. Internet is on but no cloud AI key is configured (NOT_CONFIGURED). Live research works; open chat uses the offline engine.",
        fallbackReason: "Cloud AI NOT_CONFIGURED (no provider key).", error: null };
      if (healthy === false) return forcedOnlineError("CLOUD_UNHEALTHY", "the cloud provider health check failed.");
      return cloudOk("Online mode selected (manual) and cloud AI is configured.");
    }
    /* auto */
    if (online && cloud && healthy === false)
      return local("Cloud provider is unhealthy (health check failed), so Auto switched away from cloud.", "Auto: internet is on but cloud AI is unhealthy.");
    if (online && cloud && slow && modelReady)
      return local("Cloud latency " + Math.round(latencyMs) + " ms is over the " + ROUTER_SLOW_LATENCY_MS + " ms slow threshold.", "Auto: cloud is slow, preferring the on-device model.");
    if (online && cloud) return cloudOk("Auto: internet + cloud AI available.");
    if (online && !cloud) return { engine: "online-research", brain: "online-research", label: "Online research (no cloud AI key)",
      reason: "Auto: internet is on, cloud AI NOT_CONFIGURED. Live research + offline engine.",
      fallbackReason: "Cloud AI NOT_CONFIGURED (no provider key).", error: null };
    if (!online && modelReady) return local(null, "Auto: no internet.");
    return local("No internet and no downloaded on-device model.", "Auto: no internet.");
  }

  /* ---------- extractive summarization (real, offline) ---------- */
  var STOP = {};
  ("the a an and or but if then else of at by for with about into through after over between out against during without before under around among is are was were be been being have has had do does did will would shall should can could may might must i you he she it we they this that these those my your his her its our their me him them us as to in on from not no yes so very just also than too").split(" ").forEach(function (w) { STOP[w] = 1; });

  function splitSentences(text) {
    return String(text || "").replace(/\s+/g, " ").trim()
      .split(/(?<=[.!?।])\s+/)
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s.length > 2; });
  }

  function summarize(text, maxSentences) {
    maxSentences = maxSentences || 3;
    var sentences = splitSentences(text);
    if (!sentences.length) return { summary: "", sentences: 0, method: "extractive" };
    if (sentences.length <= maxSentences)
      return { summary: sentences.join(" "), sentences: sentences.length, method: "extractive (text already short)" };
    var freq = {};
    sentences.forEach(function (s) {
      s.toLowerCase().split(/[^a-z0-9\u0B80-\u0BFF]+/).forEach(function (w) {
        if (w.length > 2 && !STOP[w]) freq[w] = (freq[w] || 0) + 1;
      });
    });
    var scored = sentences.map(function (s, i) {
      var words = s.toLowerCase().split(/[^a-z0-9\u0B80-\u0BFF]+/).filter(function (w) { return w.length > 2 && !STOP[w]; });
      var score = words.reduce(function (a, w) { return a + (freq[w] || 0); }, 0) / Math.max(1, words.length);
      if (i === 0) score *= 1.25; /* lead sentence bias */
      return { s: s, i: i, score: score };
    });
    var picked = scored.slice().sort(function (a, b) { return b.score - a.score; })
      .slice(0, maxSentences).sort(function (a, b) { return a.i - b.i; });
    return {
      summary: picked.map(function (p) { return p.s; }).join(" "),
      sentences: sentences.length, kept: picked.length,
      method: "extractive (word-frequency ranking, offline)"
    };
  }

  /* ---------- Tamil <-> English glossary translator (offline) ----------
     Phrase + word glossary for everyday sentences. Honest limits: this is
     dictionary translation, not fluent MT. Unknown words are kept and marked. */
  var GLOSSARY = [
    ["good morning", "காலை வணக்கம்"], ["good afternoon", "மதிய வணக்கம்"],
    ["good evening", "மாலை வணக்கம்"], ["good night", "இனிய இரவு"],
    ["thank you very much", "மிக்க நன்றி"], ["thank you", "நன்றி"],
    ["how are you", "எப்படி இருக்கீங்க"], ["i am fine", "நான் நல்லா இருக்கேன்"],
    ["what is your name", "உங்க பேர் என்ன"], ["my name is", "என் பேர்"],
    ["please help me", "தயவு செஞ்சு எனக்கு உதவுங்க"], ["i need help", "எனக்கு உதவி வேணும்"],
    ["where is", "எங்கே இருக்கு"], ["how much", "எவ்வளவு"],
    ["i don't understand", "எனக்கு புரியல"], ["i understand", "எனக்கு புரியுது"],
    ["see you tomorrow", "நாளைக்கு பார்க்கலாம்"], ["see you later", "அப்புறம் பார்க்கலாம்"],
    ["happy birthday", "பிறந்தநாள் வாழ்த்துகள்"], ["congratulations", "வாழ்த்துகள்"],
    ["all the best", "எல்லாம் நல்லபடியா நடக்கட்டும்"], ["take care", "பத்திரமா இருங்க"],
    ["i love you", "நான் உன்னை காதலிக்கிறேன்"], ["i miss you", "உன்னை ரொம்ப மிஸ் பண்றேன்"],
    ["call me", "எனக்கு கால் பண்ணுங்க"], ["wait a minute", "ஒரு நிமிஷம் இருங்க"],
    ["come here", "இங்கே வாங்க"], ["go home", "வீட்டுக்கு போங்க"],
    ["drink water", "தண்ணீர் குடிங்க"], ["eat food", "சாப்பாடு சாப்பிடுங்க"],
    ["study well", "நல்லா படிங்க"], ["exam tomorrow", "நாளைக்கு தேர்வு"],
    ["project report", "திட்ட அறிக்கை"], ["good luck", "நல்ல அதிர்ஷ்டம்"],
    ["hello", "வணக்கம்"], ["hi", "வணக்கம்"], ["yes", "ஆமாம்"], ["no", "இல்லை"],
    ["please", "தயவு செய்து"], ["sorry", "மன்னிக்கவும்"], ["welcome", "வரவேற்கிறோம்"],
    ["today", "இன்று"], ["tomorrow", "நாளை"], ["yesterday", "நேற்று"],
    ["morning", "காலை"], ["evening", "மாலை"], ["night", "இரவு"], ["now", "இப்போது"],
    ["home", "வீடு"], ["school", "பள்ளி"], ["college", "கல்லூரி"], ["office", "அலுவலகம்"],
    ["hospital", "மருத்துவமனை"], ["market", "சந்தை"], ["bus", "பேருந்து"], ["train", "ரயில்"],
    ["water", "தண்ணீர்"], ["food", "சாப்பாடு"], ["tea", "டீ"], ["coffee", "காபி"],
    ["mother", "அம்மா"], ["father", "அப்பா"], ["friend", "நண்பன்"], ["teacher", "ஆசிரியர்"],
    ["student", "மாணவன்"], ["book", "புத்தகம்"], ["phone", "தொலைபேசி"], ["money", "பணம்"],
    ["work", "வேலை"], ["exam", "தேர்வு"], ["project", "திட்டம்"], ["task", "பணி"],
    ["reminder", "நினைவூட்டல்"], ["time", "நேரம்"], ["day", "நாள்"], ["week", "வாரம்"],
    ["month", "மாதம்"], ["year", "ஆண்டு"], ["good", "நல்ல"], ["bad", "கெட்ட"],
    ["big", "பெரிய"], ["small", "சிறிய"], ["new", "புதிய"], ["old", "பழைய"],
    ["happy", "சந்தோஷம்"], ["sad", "வருத்தம்"], ["fast", "வேகம்"], ["slow", "மெதுவாக"],
    ["i", "நான்"], ["you", "நீங்கள்"], ["we", "நாங்கள்"], ["they", "அவர்கள்"],
    ["want", "வேண்டும்"], ["need", "தேவை"], ["go", "போ"], ["come", "வா"],
    ["eat", "சாப்பிடு"], ["drink", "குடி"], ["study", "படி"], ["write", "எழுது"],
    ["read", "வாசி"], ["speak", "பேசு"], ["listen", "கேள்"], ["help", "உதவி"],
    ["love", "காதல்"], ["name", "பெயர்"], ["village", "கிராமம்"], ["city", "நகரம்"],
    ["road", "சாலை"], ["rain", "மழை"], ["sun", "சூரியன்"], ["health", "உடல்நலம்"]
  ];

  function translate(text, direction) {
    var src = String(text || "").trim();
    if (!src) return { text: "", known: 0, unknown: [], method: "glossary" };
    var toTamil = direction === "en-ta" ||
      (direction !== "ta-en" && !/[\u0B80-\u0BFF]/.test(src));
    var pairs = GLOSSARY.slice().sort(function (a, b) {
      return (toTamil ? b[0].length - a[0].length : b[1].length - a[1].length);
    });
    var work = " " + src.toLowerCase().replace(/[.!?,]+$/g, "") + " ";
    var known = 0;
    pairs.forEach(function (p) {
      var from = toTamil ? p[0] : p[1];
      var to = toTamil ? p[1] : p[0];
      var needle = " " + from + " ";
      while (work.indexOf(needle) !== -1) {
        work = work.replace(needle, " " + to + " ");
        known++;
      }
    });
    var out = work.trim().replace(/\s+/g, " ");
    var unknown = out.split(" ").filter(function (w) {
      return toTamil ? /^[a-z']+$/.test(w) : /[\u0B80-\u0BFF]/.test(w);
    });
    return {
      text: out, direction: toTamil ? "en-ta" : "ta-en",
      known: known, unknown: unknown,
      method: "offline glossary (dictionary translation, not fluent MT)"
    };
  }

  /* ---------- unit conversion + percentage (offline calculator+) ---------- */
  var UNITS = {
    length: { m: 1, meter: 1, meters: 1, km: 1000, kilometer: 1000, kilometers: 1000, cm: 0.01, mm: 0.001, mile: 1609.344, miles: 1609.344, foot: 0.3048, feet: 0.3048, ft: 0.3048, inch: 0.0254, inches: 0.0254 },
    mass: { kg: 1, kilogram: 1, kilograms: 1, g: 0.001, gram: 0.001, grams: 0.001, tonne: 1000, ton: 1000, pound: 0.453592, pounds: 0.453592, lb: 0.453592 },
    data: { byte: 1, bytes: 1, kb: 1024, mb: 1048576, gb: 1073741824, tb: 1099511627776 },
    time: { second: 1, seconds: 1, sec: 1, minute: 60, minutes: 60, min: 60, hour: 3600, hours: 3600, day: 86400, days: 86400, week: 604800, weeks: 604800 },
    speed: { "km/h": 1, kmh: 1, "m/s": 3.6, mph: 1.609344 }
  };
  function unitGroup(unit) {
    unit = String(unit || "").toLowerCase();
    for (var g in UNITS) if (UNITS[g][unit] != null) return g;
    return null;
  }
  function convertUnit(value, from, to) {
    from = String(from || "").toLowerCase(); to = String(to || "").toLowerCase();
    if (from === "celsius" || from === "c" || from === "fahrenheit" || from === "f" ||
        to === "celsius" || to === "c" || to === "fahrenheit" || to === "f") {
      var c = (from === "fahrenheit" || from === "f") ? (value - 32) * 5 / 9 : value;
      var out = (to === "fahrenheit" || to === "f") ? c * 9 / 5 + 32 : c;
      return { value: Math.round(out * 100) / 100, from: from, to: to, group: "temperature" };
    }
    var gf = unitGroup(from), gt = unitGroup(to);
    if (!gf || gf !== gt) return null;
    var result = value * UNITS[gf][from] / UNITS[gf][to];
    return { value: Math.round(result * 1e6) / 1e6, from: from, to: to, group: gf };
  }
  function percentOf(part, whole) {
    if (!whole) return null;
    return Math.round(part / whole * 10000) / 100;
  }

  /* ---------- coding explanation heuristics (offline) ---------- */
  function explainCode(code) {
    var src = String(code || "");
    if (!src.trim()) return null;
    var lang = /def |import |print\(|:\s*\n/.test(src) && !/function|const |let |=>/.test(src) ? "Python"
      : /public class|System\.out|void main/.test(src) ? "Java"
      : /#include|printf|int main/.test(src) ? "C/C++"
      : /function|const |let |=>|console\.log/.test(src) ? "JavaScript" : "unknown";
    var features = [];
    if (/\bfor\b|\bwhile\b/.test(src)) features.push("a loop (repeats work)");
    if (/\bif\b/.test(src)) features.push("a condition (if/else decision)");
    if (/def |function |=>/.test(src)) features.push("a function definition");
    if (/import |require\(|#include/.test(src)) features.push("imports/requires a library");
    if (/class /.test(src)) features.push("a class (object blueprint)");
    if (/return /.test(src)) features.push("returns a value");
    if (/print\(|console\.log|System\.out|printf/.test(src)) features.push("prints output");
    var issues = [];
    var open = (src.match(/\{/g) || []).length, close = (src.match(/\}/g) || []).length;
    if (open !== close) issues.push("Braces are unbalanced: " + open + " opening vs " + close + " closing.");
    var po = (src.match(/\(/g) || []).length, pc = (src.match(/\)/g) || []).length;
    if (po !== pc) issues.push("Parentheses are unbalanced: " + po + " opening vs " + pc + " closing.");
    if (lang === "Python" && /^\s*(if|for|while|def)\b[^:\n]*$/m.test(src))
      issues.push("A Python if/for/while/def line seems to miss the ending colon (:).");
    if (/[^=!<>]=(?!=)/.test(src) && /\bif\s*\([^)]*[^=!<>]=[^=][^)]*\)/.test(src))
      issues.push("Possible assignment (=) inside an if condition; comparison usually needs == or ===.");
    return {
      language: lang, lines: src.split("\n").length,
      features: features, issues: issues,
      method: "offline heuristic analysis (not a compiler)"
    };
  }

  /* ---------- local retrieval over the user's own data ---------- */
  function searchLocal(query, collections) {
    var q = String(query || "").toLowerCase().split(/[^a-z0-9\u0B80-\u0BFF]+/)
      .filter(function (w) { return w.length > 2 && !STOP[w]; });
    if (!q.length) return [];
    var hits = [];
    (collections || []).forEach(function (coll) {
      (coll.items || []).forEach(function (item) {
        var text = String(item.text || item.title || item.task || "");
        var lower = text.toLowerCase();
        var score = 0;
        q.forEach(function (w) { if (lower.indexOf(w) !== -1) score++; });
        if (score) hits.push({ source: coll.name, text: text, score: score / q.length });
      });
    });
    return hits.sort(function (a, b) { return b.score - a.score; }).slice(0, 5);
  }

  /* Answer an open question from local data only, with sources named.
     Returns null when nothing local matches - caller then says so honestly. */
  function fallbackAnswer(text, data) {
    data = data || {};
    var hits = searchLocal(text, [
      { name: "memory", items: data.memories || [] },
      { name: "notes", items: data.notes || [] },
      { name: "project memory", items: data.projects || [] },
      { name: "tasks", items: data.tasks || [] },
      { name: "knowledge base", items: data.knowledge || [] }
    ]).filter(function (h) { return h.score >= 0.34; });
    if (!hits.length) return null;
    return {
      reply: "From your own saved data (" + FALLBACK_LABEL + "):\n" +
        hits.map(function (h) { return "• [" + h.source + "] " + h.text; }).join("\n"),
      hits: hits
    };
  }

  /* ---------- study plan + help + export + storage ---------- */
  function studyPlan(topic, days) {
    days = Math.max(1, Math.min(30, Number(days) || 7));
    var phases = ["Learn the basics and key terms", "Work through examples slowly",
      "Practice problems without looking at answers", "Revise weak areas and make short notes",
      "Teach it aloud in simple words (viva practice)", "Mock test under time", "Final revision of formulas/points"];
    var lines = ["Study plan for \"" + topic + "\" (" + days + " day" + (days > 1 ? "s" : "") + ", offline):"];
    for (var i = 0; i < days; i++)
      lines.push("Day " + (i + 1) + ": " + phases[Math.min(i, phases.length - 1)] + " — 2 focused sessions of 45 minutes with breaks.");
    lines.push("Tip: say \"quiz me on " + topic + "\" after each day.");
    return lines.join("\n");
  }

  var HELP_TOPICS = [
    { title: "Talk & voice", body: "Tap the mic, or turn on Continuous talk. Say \"stop\" to interrupt. Tamil and English voice depend on your phone's voice packs; see Voices tab for offline pack guidance." },
    { title: "Offline AI & models", body: "Settings → Offline AI shows Auto/Offline/Online mode, the model download manager and device compatibility. No model is bundled in the APK. Until a model is downloaded and the LiteRT-LM runtime is present, answers come from the offline fallback engine (not an LLM) and are labelled that way." },
    { title: "Memory", body: "Say \"Remember my exam is on Friday\", \"What do you remember?\", \"Forget about exam\". Project memory: \"Remember for project StockLens: viva on Monday\"." },
    { title: "Tasks & reminders", body: "\"Add task submit report\", \"Show my tasks\", \"Remind me to drink water in 30 minutes\", \"Plan my day\"." },
    { title: "Translate & summarize", body: "\"Translate thank you very much to Tamil\", \"Translate வணக்கம் to English\", or paste a long paragraph and say \"summarize: <text>\"." },
    { title: "Calculator & units", body: "\"Calculate 250 * 4 + 100\", \"Convert 5 km to miles\", \"Convert 100 fahrenheit to celsius\", \"What percent is 45 of 60?\"." },
    { title: "Coding help offline", body: "Paste code and say \"explain this code: <code>\". The Coding sandbox runs JavaScript locally with a timeout." },
    { title: "Online features", body: "With internet: \"Research artificial intelligence\" gives live results with sources. Cloud AI chat needs your own provider key in the backend .env (NOT_CONFIGURED until then)." },
    { title: "Privacy", body: "Local data stays on this device unless you connect your own backend. Voice cloning is never faked: without a configured provider it shows NOT_CONFIGURED. Sensitive actions (money, messages, accounts) always need approval and are never executed automatically." }
  ];

  function exportConversation(history) {
    var lines = ["# HP AI Assistant — conversation export", ""];
    (history || []).forEach(function (h) {
      lines.push("**" + (h.role === "user" ? "You" : "HP") + ":** " + String(h.text || ""));
      lines.push("");
    });
    return lines.join("\n");
  }

  function storageEstimate(data) {
    var out = {}, total = 0;
    Object.keys(data || {}).forEach(function (k) {
      try {
        var bytes = JSON.stringify(data[k] || []).length;
        out[k] = bytes; total += bytes;
      } catch (e) { out[k] = 0; }
    });
    out.totalBytes = total;
    out.totalKB = Math.round(total / 102.4) / 10;
    return out;
  }

  /* CSV stats upgrade: median + standard deviation on top of core basics. */
  function csvStats(text) {
    var lines = String(text || "").trim().split(/\r?\n/).filter(function (l) { return l.trim(); });
    if (lines.length < 2) return null;
    var split = function (l) { return l.split(/[,;\t]/).map(function (c) { return c.trim().replace(/^"|"$/g, ""); }); };
    var header = split(lines[0]);
    var rows = lines.slice(1).map(split);
    return {
      rows: rows.length,
      columns: header.map(function (name, i) {
        var nums = rows.map(function (r) { return Number(r[i]); }).filter(function (n) { return Number.isFinite(n); });
        if (!nums.length) return { name: name, type: "text", count: rows.length };
        var sorted = nums.slice().sort(function (a, b) { return a - b; });
        var mean = nums.reduce(function (a, b) { return a + b; }, 0) / nums.length;
        var median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2]
          : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
        var variance = nums.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / nums.length;
        return {
          name: name, type: "number", count: nums.length,
          mean: Math.round(mean * 100) / 100, median: median,
          min: sorted[0], max: sorted[sorted.length - 1],
          stdDev: Math.round(Math.sqrt(variance) * 100) / 100,
          sum: Math.round(nums.reduce(function (a, b) { return a + b; }, 0) * 100) / 100
        };
      })
    };
  }

  /* ================= v7 additions ================= */

  /* ---------- model download manager logic (JS side) ----------
     Pure state machine + HTTP Range resume planning + SHA-256 integrity.
     The native Android ModelManager does the actual file download; this is
     the shared, unit-tested decision logic the UI/native layer mirrors. */
  var DOWNLOAD_STATES = ["idle", "downloading", "paused", "verifying", "ready", "cancelled", "failed"];
  var DOWNLOAD_TRANSITIONS = {
    start:    { from: ["idle", "cancelled", "failed"], to: "downloading" },
    progress: { from: ["downloading"], to: "downloading" },
    pause:    { from: ["downloading"], to: "paused" },
    resume:   { from: ["paused", "failed"], to: "downloading" },
    cancel:   { from: ["idle", "downloading", "paused", "failed"], to: "cancelled" },
    complete: { from: ["downloading"], to: "verifying" },
    verified: { from: ["verifying"], to: "ready" },
    fail:     { from: ["downloading", "paused", "verifying"], to: "failed" },
    reset:    { from: DOWNLOAD_STATES, to: "idle" }
  };
  function createDownloadState(modelId, totalBytes) {
    return { modelId: modelId || null, status: "idle", downloadedBytes: 0,
      totalBytes: totalBytes || null, lastError: null, recordedSha256: null, hashSource: null };
  }
  /* Returns a NEW state; invalid transitions keep the status and set
     lastError instead of silently pretending the action happened. */
  function transitionDownload(state, event) {
    var next = {};
    for (var k in state) next[k] = state[k];
    var type = typeof event === "string" ? event : (event && event.type);
    var rule = DOWNLOAD_TRANSITIONS[type];
    if (!rule) { next.lastError = "Unknown download event: " + type; return next; }
    if (rule.from.indexOf(state.status) === -1) {
      next.lastError = "Cannot " + type + " while download is " + state.status + ".";
      return next;
    }
    next.status = rule.to; next.lastError = null;
    if (event && typeof event === "object") {
      if (typeof event.downloadedBytes === "number") next.downloadedBytes = Math.max(0, event.downloadedBytes);
      if (typeof event.totalBytes === "number" && event.totalBytes > 0) next.totalBytes = event.totalBytes;
      if (event.error) next.lastError = String(event.error);
      if (event.recordedSha256) next.recordedSha256 = event.recordedSha256;
      if (event.hashSource) next.hashSource = event.hashSource;
    }
    if (type === "cancel") next.lastError = null; /* user choice, not an error */
    if (type === "reset") { next.downloadedBytes = 0; next.recordedSha256 = null; next.hashSource = null; }
    return next;
  }
  /* HTTP Range header for resuming at downloadedBytes. null = send a normal
     full request (nothing downloaded yet, or already complete). */
  function rangeHeaderFor(downloadedBytes, totalBytes) {
    var done = Math.floor(Number(downloadedBytes) || 0);
    if (done <= 0) return null;
    if (totalBytes && done >= totalBytes) return null;
    return "bytes=" + done + "-";
  }
  function planResume(downloadedBytes, totalBytes) {
    var done = Math.max(0, Math.floor(Number(downloadedBytes) || 0));
    var total = totalBytes ? Math.floor(totalBytes) : null;
    if (total && done > total)
      return { action: "restart", rangeHeader: null, startByte: 0, remainingBytes: total,
        reason: "Partial file is larger than the expected total; it is corrupt, restart from zero." };
    if (total && done === total)
      return { action: "complete", rangeHeader: null, startByte: done, remainingBytes: 0,
        reason: "All bytes already present; verify integrity instead of downloading." };
    if (done === 0)
      return { action: "fresh", rangeHeader: null, startByte: 0, remainingBytes: total,
        reason: "Nothing downloaded yet; full download." };
    return { action: "resume", rangeHeader: rangeHeaderFor(done, total), startByte: done,
      remainingBytes: total ? total - done : null,
      reason: "Resume with HTTP Range from byte " + done + " (server must reply 206; on 200 restart from zero)." };
  }

  /* SHA-256 hex via WebCrypto (browser + Node >= 19 global crypto), with a
     Node crypto fallback. Accepts string | Uint8Array | ArrayBuffer. */
  function toBytes(data) {
    if (typeof data === "string") return new TextEncoder().encode(data);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (data && data.buffer instanceof ArrayBuffer) return new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
    throw new Error("Expected string, Uint8Array or ArrayBuffer.");
  }
  function bytesToHex(bytes) {
    return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }
  async function sha256Hex(data) {
    var bytes = toBytes(data);
    var subtle = global.crypto && global.crypto.subtle;
    if (subtle && subtle.digest) {
      var digest = await subtle.digest("SHA-256", bytes);
      return bytesToHex(new Uint8Array(digest));
    }
    if (typeof require === "function") /* Node fallback */
      return require("crypto").createHash("sha256").update(Buffer.from(bytes)).digest("hex");
    throw new Error("SHA-256 is not available in this environment (WebCrypto needs a secure context).");
  }
  /* Integrity check. HONEST HASH SOURCE: upstream does NOT publish an
     official SHA-256 for our catalog entries (model.sha256 is null), so on
     first download we RECORD the computed hash and verify later downloads /
     the file on disk against that recorded value. That detects corruption
     and tampering after first download; it cannot prove the first download
     itself was genuine, and the result says so via hashSource. If a future
     catalog entry carries an officially published sha256, it is used. */
  function verifyModelIntegrity(model, info) {
    info = info || {};
    var bytes = info.bytes != null ? info.bytes : info.actualBytes;
    var sha = String(info.sha256 || "").toLowerCase();
    var size = verifyModelFile(model, bytes);
    if (!size.ok) return { ok: false, reason: size.reason, hashSource: null, action: "redownload" };
    if (!/^[0-9a-f]{64}$/.test(sha))
      return { ok: false, reason: "No valid SHA-256 was computed for the downloaded file; integrity is unverified.",
        hashSource: null, action: "compute-hash" };
    if (model.sha256) {
      var catalogOk = sha === String(model.sha256).toLowerCase();
      return { ok: catalogOk, hashSource: "catalog", action: catalogOk ? "use" : "redownload",
        reason: catalogOk ? "SHA-256 matches the officially published catalog hash."
          : "SHA-256 does NOT match the officially published catalog hash. File is corrupt or tampered; download again." };
    }
    if (info.recordedSha256) {
      var recordedOk = sha === String(info.recordedSha256).toLowerCase();
      return { ok: recordedOk, hashSource: "recorded-first-download", action: recordedOk ? "use" : "redownload",
        reason: recordedOk ? "SHA-256 matches the hash recorded on first download (no official upstream hash exists)."
          : "SHA-256 does NOT match the hash recorded on first download. File changed or is corrupt; download again." };
    }
    return { ok: true, hashSource: "recorded-first-download", action: "record-and-use", recordedSha256: sha,
      reason: "Size OK. No official upstream SHA-256 is published for this model, so this hash is recorded now and checked on every later use." };
  }
  async function verifyModelBytes(model, data, recordedSha256) {
    var bytes = toBytes(data);
    var sha = await sha256Hex(bytes);
    var out = verifyModelIntegrity(model, { bytes: bytes.length, sha256: sha, recordedSha256: recordedSha256 });
    out.sha256 = sha;
    return out;
  }
  /* Model switching selection: prefer an explicit choice that is downloaded
     and not blocked; else the best downloaded compatible model; else
     recommend the smallest compatible download; else none (honest). */
  function selectModel(opts) {
    opts = opts || {};
    var catalog = opts.catalog || MODEL_CATALOG;
    var downloaded = opts.downloadedIds || [];
    var device = opts.device || {};
    function entry(id) { for (var i = 0; i < catalog.length; i++) if (catalog[i].id === id) return catalog[i]; return null; }
    function blocked(m) { return checkCompatibility(m, device).level === "blocked"; }
    if (opts.preferredId && entry(opts.preferredId) && downloaded.indexOf(opts.preferredId) !== -1 && !blocked(entry(opts.preferredId)))
      return { selectedId: opts.preferredId, action: "use-downloaded", reason: "Preferred model is downloaded and compatible." };
    var usable = catalog.filter(function (m) { return downloaded.indexOf(m.id) !== -1 && !blocked(m); })
      .sort(function (a, b) { return b.contextTokens - a.contextTokens; });
    if (usable.length)
      return { selectedId: usable[0].id, action: "use-downloaded",
        reason: opts.preferredId && downloaded.indexOf(opts.preferredId) === -1
          ? "Preferred model is not downloaded yet; using downloaded " + usable[0].name + "."
          : "Using downloaded " + usable[0].name + "." };
    var downloadable = catalog.filter(function (m) { return !blocked(m); })
      .sort(function (a, b) { return a.sizeMB - b.sizeMB; });
    if (downloadable.length)
      return { selectedId: downloadable[0].id, action: "download",
        reason: "No model downloaded yet. Smallest compatible model is " + downloadable[0].name + " (about " + downloadable[0].sizeMB + " MB)." };
    return { selectedId: null, action: "none",
      reason: "No catalog model is compatible with this device; the " + FALLBACK_LABEL + " remains active." };
  }
  function switchModel(currentId, targetId, downloadedIds) {
    if (!modelById(targetId)) return { ok: false, activeId: currentId || null, reason: "Unknown model: " + targetId };
    if ((downloadedIds || []).indexOf(targetId) === -1)
      return { ok: false, activeId: currentId || null, reason: modelById(targetId).name + " is not downloaded yet; download it before switching." };
    return { ok: true, activeId: targetId, reason: "Switched to " + modelById(targetId).name + "." };
  }

  /* ---------- encrypted memory (AES-256-GCM + PBKDF2) ----------
     Environment-agnostic async API: WebCrypto in the browser, WebCrypto or
     Node crypto in Node. Payload is JSON-serialisable; ciphertext carries
     the GCM auth tag appended (WebCrypto format) in both paths, so a
     payload encrypted in one environment decrypts in the other. Wrong
     passphrase or any tampering fails GCM authentication and throws. */
  var MEMORY_KDF_ITERATIONS = 120000;
  function bytesToB64(bytes) {
    if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
    var bin = "";
    for (var i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function b64ToBytes(b64) {
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(String(b64), "base64"));
    var bin = atob(String(b64)), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function randomBytes(n) {
    var out = new Uint8Array(n);
    if (global.crypto && global.crypto.getRandomValues) { global.crypto.getRandomValues(out); return out; }
    if (typeof require === "function") return new Uint8Array(require("crypto").randomBytes(n));
    throw new Error("Secure random is not available in this environment.");
  }
  async function deriveMemoryKey(passphraseOrKey, salt, iterations) {
    var subtle = global.crypto && global.crypto.subtle;
    if (typeof passphraseOrKey === "string") {
      if (!passphraseOrKey) throw new Error("Passphrase is required.");
      if (subtle) {
        var base = await subtle.importKey("raw", new TextEncoder().encode(passphraseOrKey), "PBKDF2", false, ["deriveKey"]);
        return subtle.deriveKey({ name: "PBKDF2", salt: salt, iterations: iterations, hash: "SHA-256" },
          base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      }
      if (typeof require === "function")
        return require("crypto").pbkdf2Sync(passphraseOrKey, Buffer.from(salt), iterations, 32, "sha256");
      throw new Error("WebCrypto is not available (needs a secure context).");
    }
    var raw = toBytes(passphraseOrKey);
    if (raw.length !== 32) throw new Error("Raw key must be exactly 32 bytes (AES-256).");
    if (subtle) return subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    return Buffer.from(raw);
  }
  async function encryptMemory(plaintext, passphraseOrKey, opts) {
    opts = opts || {};
    var iterations = opts.iterations || MEMORY_KDF_ITERATIONS;
    var salt = randomBytes(16), iv = randomBytes(12);
    var key = await deriveMemoryKey(passphraseOrKey, salt, iterations);
    var data = new TextEncoder().encode(String(plaintext));
    var cipherBytes;
    var subtle = global.crypto && global.crypto.subtle;
    if (subtle && key && typeof key === "object" && key.type === "secret") {
      cipherBytes = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: iv }, key, data));
    } else if (typeof require === "function") {
      var crypto = require("crypto");
      var cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipherBytes = new Uint8Array(Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]));
    } else throw new Error("AES-GCM is not available in this environment.");
    return { v: 1, alg: "AES-256-GCM",
      kdf: typeof passphraseOrKey === "string" ? "PBKDF2-SHA256" : "raw-key",
      iterations: typeof passphraseOrKey === "string" ? iterations : null,
      salt: bytesToB64(salt), iv: bytesToB64(iv), ciphertext: bytesToB64(cipherBytes) };
  }
  async function decryptMemory(payload, passphraseOrKey) {
    if (!payload || payload.alg !== "AES-256-GCM" || !payload.ciphertext || !payload.iv)
      throw new Error("Not an encrypted-memory payload.");
    var salt = payload.salt ? b64ToBytes(payload.salt) : new Uint8Array(0);
    var iv = b64ToBytes(payload.iv);
    var cipherBytes = b64ToBytes(payload.ciphertext);
    var key = await deriveMemoryKey(passphraseOrKey, salt, payload.iterations || MEMORY_KDF_ITERATIONS);
    try {
      var subtle = global.crypto && global.crypto.subtle;
      if (subtle && key && typeof key === "object" && key.type === "secret") {
        var plain = await subtle.decrypt({ name: "AES-GCM", iv: iv }, key, cipherBytes);
        return new TextDecoder().decode(plain);
      }
      if (typeof require === "function") {
        var crypto = require("crypto");
        var tag = cipherBytes.subarray(cipherBytes.length - 16);
        var body = cipherBytes.subarray(0, cipherBytes.length - 16);
        var decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(Buffer.from(tag));
        return Buffer.concat([decipher.update(Buffer.from(body)), decipher.final()]).toString("utf8");
      }
      throw new Error("AES-GCM is not available in this environment.");
    } catch (e) {
      if (/not available/.test(e.message)) throw e;
      throw new Error("Decryption failed: wrong passphrase or tampered data (GCM authentication failed).");
    }
  }

  /* ---------- memory tagging + duplicate detection ---------- */
  var TAG_RULES = [
    ["exam", /\b(exam|viva|test|quiz|marks|study|revision)\b/i],
    ["project", /\b(project|report|submission|demo|code|bug)\b/i],
    ["health", /\b(doctor|hospital|medicine|health|fever|exercise|sleep)\b/i],
    ["family", /\b(amma|appa|mother|father|family|home|brother|sister)\b/i],
    ["money", /\b(money|fee|fees|payment|bank|salary|price)\b/i],
    ["travel", /\b(bus|train|travel|trip|village|chennai|ticket)\b/i],
    ["work", /\b(job|office|meeting|interview|work)\b/i],
    ["birthday", /\b(birthday|anniversary)\b/i]
  ];
  function normalizeTags(tags) {
    var seen = {}, out = [];
    (tags || []).forEach(function (t) {
      var tag = String(t || "").trim().toLowerCase().replace(/^#/, "").replace(/[^a-z0-9\u0B80-\u0BFF-]/g, "");
      if (tag && !seen[tag]) { seen[tag] = 1; out.push(tag); }
    });
    return out.slice(0, 10);
  }
  function tagMemory(text, explicitTags) {
    var tags = normalizeTags(explicitTags);
    var hashtags = String(text || "").match(/#([\w\u0B80-\u0BFF-]+)/g) || [];
    tags = normalizeTags(tags.concat(hashtags));
    TAG_RULES.forEach(function (rule) {
      if (rule[1].test(String(text || "")) && tags.indexOf(rule[0]) === -1) tags.push(rule[0]);
    });
    return tags.slice(0, 10);
  }
  function normalizeMemoryText(text) {
    return String(text || "").toLowerCase()
      .replace(/#[\w\u0B80-\u0BFF-]+/g, " ")
      .replace(/[^a-z0-9\u0B80-\u0BFF]+/g, " ").trim().replace(/\s+/g, " ");
  }
  function memorySimilarity(a, b) {
    var na = normalizeMemoryText(a), nb = normalizeMemoryText(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    var setA = {}, setB = {}, inter = 0, union = {};
    na.split(" ").forEach(function (w) { setA[w] = 1; union[w] = 1; });
    nb.split(" ").forEach(function (w) { setB[w] = 1; union[w] = 1; });
    Object.keys(setA).forEach(function (w) { if (setB[w]) inter++; });
    return Math.round(inter / Object.keys(union).length * 1000) / 1000; /* Jaccard */
  }
  function findDuplicateMemory(text, memories, threshold) {
    var limit = typeof threshold === "number" ? threshold : 0.85;
    var best = null, bestScore = 0;
    (memories || []).forEach(function (m) {
      var score = memorySimilarity(text, typeof m === "string" ? m : m.text);
      if (score > bestScore) { bestScore = score; best = m; }
    });
    return { duplicate: bestScore >= limit, similarity: bestScore, match: bestScore >= limit ? best : null, threshold: limit };
  }
  /* Export/restore JSON with SHA-256 checksum over the canonical memory list.
     Restore REJECTS any checksum mismatch instead of importing corrupt data. */
  function canonicalMemories(memories) {
    return (memories || []).map(function (m) {
      return { text: String(m.text || ""), tags: normalizeTags(m.tags),
        project: m.project || null, createdAt: m.createdAt || null };
    });
  }
  async function exportMemoryBackup(memories, opts) {
    opts = opts || {};
    var list = canonicalMemories(memories);
    var checksum = await sha256Hex(JSON.stringify(list));
    return { format: "hp-memory-backup", version: VERSION,
      exportedAt: opts.exportedAt || new Date().toISOString(),
      count: list.length, memories: list, checksum: checksum,
      checksumAlgorithm: "SHA-256 over canonical JSON memory list" };
  }
  async function restoreMemoryBackup(backup) {
    if (!backup || backup.format !== "hp-memory-backup" || !Array.isArray(backup.memories))
      throw new Error("Not an HP memory backup file.");
    var list = canonicalMemories(backup.memories);
    var checksum = await sha256Hex(JSON.stringify(list));
    if (!backup.checksum || checksum !== String(backup.checksum).toLowerCase())
      throw new Error("Memory backup checksum mismatch: file is corrupt or was edited. Restore rejected.");
    return { memories: list, count: list.length, version: backup.version || null, exportedAt: backup.exportedAt || null };
  }

  /* ---------- voice language auto-detect + TTS settings ----------
     Heuristic only (labelled as such): Tamil Unicode block U+0B80-U+0BFF,
     common Tanglish (Tamil written in Latin letters) keywords, else English.
     Mixed Tamil script + English words reports "mixed". */
  var TANGLISH_WORDS = {};
  ("vanakkam epdi eppadi iruka irukeenga irukinga sollu solu sollunga panu pannu panra panringa venu venum illa illai aama ama nalla romba konjam ipo ippo naalaiku nalaiku nethu saptiya saptacha poitu varen varuven theriyum theriyala puriyala puriyudhu enna enga eppo yaar yar seiyu sei po vaa vaanga ponga paarunga kelunga sapadu thanni veedu oor collegeku examku nallaiku buddyku enakku unakku avan aval avanga namma unga enoda unoda").split(" ")
    .forEach(function (w) { TANGLISH_WORDS[w] = 1; });
  function detectLanguageDetailed(text) {
    var src = String(text || "");
    var tamilChars = (src.match(/[\u0B80-\u0BFF]/g) || []).length;
    var words = src.toLowerCase().split(/[^a-z\u0B80-\u0BFF]+/).filter(Boolean);
    var latinWords = words.filter(function (w) { return /^[a-z]+$/.test(w); });
    var tanglishHits = latinWords.filter(function (w) { return TANGLISH_WORDS[w]; }).length;
    var language, confidence;
    if (tamilChars > 0 && latinWords.length >= 2 && tamilChars < latinWords.join("").length) {
      language = "mixed"; confidence = 0.7;
    } else if (tamilChars > 0) {
      language = "ta"; confidence = latinWords.length ? 0.8 : 0.95;
    } else if (tanglishHits >= 2 || (tanglishHits >= 1 && latinWords.length > 0 && tanglishHits / latinWords.length >= 0.34)) {
      language = "tanglish"; confidence = Math.min(0.9, 0.55 + tanglishHits * 0.12);
    } else {
      language = "en"; confidence = latinWords.length ? 0.9 : 0.3;
    }
    return { language: language, confidence: Math.round(confidence * 100) / 100,
      tamilChars: tamilChars, latinWords: latinWords.length, tanglishHits: tanglishHits,
      method: "heuristic (Tamil Unicode range + Tanglish keywords), not a language model" };
  }
  function clampNumber(value, min, max, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }
  /* TTS settings model: pitch/speed/volume always clamped to safe ranges
     the Web Speech API accepts; invalid input falls back to defaults. */
  function normalizeTtsSettings(input) {
    input = input || {};
    return {
      pitch: Math.round(clampNumber(input.pitch, 0.5, 2, 1) * 100) / 100,
      speed: Math.round(clampNumber(input.speed != null ? input.speed : input.rate, 0.5, 2, 1) * 100) / 100,
      volume: Math.round(clampNumber(input.volume, 0, 1, 1) * 100) / 100,
      lang: input.lang === "ta-IN" || input.lang === "ta" ? "ta-IN" : "en-IN"
    };
  }

  /* ---------- image intelligence (local, pure functions) ----------
     Local analysis only: dimensions, dominant colours, brightness, contrast
     from an RGBA pixel array. It does NOT describe image content; content
     description needs a configured cloud vision provider (backend returns
     NOT_CONFIGURED without one, never a fake description). */
  function analyzeImagePixels(input) {
    input = input || {};
    var width = Math.floor(Number(input.width) || 0);
    var height = Math.floor(Number(input.height) || 0);
    var data = input.data || input.pixels;
    if (!width || !height || !data || data.length < width * height * 4)
      throw new Error("analyzeImagePixels needs {width, height, data: RGBA array}.");
    var total = width * height;
    var stride = Math.max(1, Math.floor(total / 50000)); /* sample huge images */
    var buckets = {}, sampled = 0, transparent = 0;
    var lumSum = 0, lumSqSum = 0, rSum = 0, gSum = 0, bSum = 0;
    for (var i = 0; i < total; i += stride) {
      var o = i * 4, r = data[o], g = data[o + 1], b = data[o + 2], a = data[o + 3];
      if (a != null && a < 128) { transparent++; continue; }
      var key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5); /* 3 bits/channel */
      buckets[key] = (buckets[key] || 0) + 1;
      var lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumSum += lum; lumSqSum += lum * lum; rSum += r; gSum += g; bSum += b;
      sampled++;
    }
    if (!sampled) return { width: width, height: height, pixelCount: total, sampledPixels: 0,
      dominantColors: [], averageBrightness: null, contrast: null, averageColor: null,
      note: "All sampled pixels are transparent; no colour analysis possible." };
    var mean = lumSum / sampled;
    var variance = Math.max(0, lumSqSum / sampled - mean * mean);
    function hex(r, g, b) {
      return "#" + [r, g, b].map(function (v) { return ("0" + Math.round(v).toString(16)).slice(-2); }).join("");
    }
    var dominant = Object.keys(buckets).map(function (k) {
      var n = Number(k);
      var r = ((n >> 6) & 7) * 32 + 16, g = ((n >> 3) & 7) * 32 + 16, b = (n & 7) * 32 + 16;
      return { hex: hex(r, g, b), r: r, g: g, b: b, count: buckets[k],
        percent: Math.round(buckets[k] / sampled * 1000) / 10 };
    }).sort(function (x, y) { return y.count - x.count; }).slice(0, 5);
    return {
      width: width, height: height, pixelCount: total, sampledPixels: sampled,
      transparentSampled: transparent,
      dominantColors: dominant,
      averageBrightness: Math.round(mean * 10) / 10, /* 0-255 luminance */
      brightnessPercent: Math.round(mean / 255 * 1000) / 10,
      contrast: Math.round(Math.sqrt(variance) * 10) / 10, /* luminance std-dev */
      averageColor: { r: Math.round(rSum / sampled), g: Math.round(gSum / sampled),
        b: Math.round(bSum / sampled), hex: hex(rSum / sampled, gSum / sampled, bSum / sampled) },
      method: "local pixel statistics (quantized colour buckets); not content recognition"
    };
  }
  /* Strip EXIF/XMP metadata: remove every JPEG APP1 (0xFFE1) segment before
     the SOS scan data. Other segments and image data are copied byte-exact. */
  function stripJpegMetadata(input) {
    var bytes = toBytes(input);
    if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8)
      throw new Error("Not a JPEG file (missing FFD8 start marker).");
    var out = [0xFF, 0xD8], removed = 0, removedBytes = 0, i = 2;
    while (i < bytes.length) {
      if (bytes[i] !== 0xFF) { /* corrupt segment area: copy the rest verbatim */
        for (; i < bytes.length; i++) out.push(bytes[i]);
        break;
      }
      var marker = bytes[i + 1];
      if (marker === 0xDA) { /* SOS: scan data follows, copy verbatim to end */
        for (; i < bytes.length; i++) out.push(bytes[i]);
        break;
      }
      if (marker === 0xD9 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
        out.push(0xFF, marker); i += 2; continue; /* standalone markers, no length */
      }
      if (i + 4 > bytes.length) { for (; i < bytes.length; i++) out.push(bytes[i]); break; }
      var segLen = (bytes[i + 2] << 8) | bytes[i + 3]; /* includes its own 2 bytes */
      var segEnd = Math.min(bytes.length, i + 2 + segLen);
      if (marker === 0xE1) { removed++; removedBytes += segEnd - i; }
      else for (var j = i; j < segEnd; j++) out.push(bytes[j]);
      i = segEnd;
    }
    return { bytes: new Uint8Array(out), removedSegments: removed, removedBytes: removedBytes };
  }
  function stripExifFromJpeg(input) { return stripJpegMetadata(input).bytes; }

  /* ---------- device profile (LOW / HIGH / UNKNOWN) ----------
     Unknown hardware is reported UNKNOWN with conservative limits; it is
     never fake-passed as HIGH. */
  function deviceProfile(device) {
    device = device || {};
    var ramGB = device.ramGB != null ? Number(device.ramGB) : null;
    var cores = device.cores != null ? Number(device.cores) : null;
    var storageFreeGB = device.storageFreeGB != null ? Number(device.storageFreeGB)
      : device.freeGB != null ? Number(device.freeGB) : null;
    var reasons = [];
    if (ramGB == null || !isFinite(ramGB) || cores == null || !isFinite(cores)) {
      if (ramGB == null) reasons.push("RAM unknown on this device.");
      if (cores == null) reasons.push("CPU core count unknown on this device.");
      reasons.push("Unknown hardware gets conservative limits; it is not assumed to be a high-end phone.");
      return { level: "UNKNOWN", contextTokens: 2048, backgroundTasks: 1, backgroundAllowed: false,
        maxConcurrentAgents: 1, recommendedModelId: null, reasons: reasons };
    }
    var high = ramGB >= 6 && cores >= 4 && (storageFreeGB == null || storageFreeGB >= 2);
    reasons.push("RAM about " + ramGB + " GB, " + cores + " CPU cores" +
      (storageFreeGB != null ? ", " + storageFreeGB + " GB free storage" : ", free storage unknown") + ".");
    if (high) {
      reasons.push("Meets HIGH profile (6 GB+ RAM, 4+ cores).");
      return { level: "HIGH", contextTokens: 8192, backgroundTasks: 3, backgroundAllowed: true,
        maxConcurrentAgents: 3, recommendedModelId: "gemma4-e2b", reasons: reasons };
    }
    reasons.push("Below HIGH profile; using LOW limits to stay responsive" +
      (storageFreeGB != null && storageFreeGB < 2 ? " (very little free storage)" : "") + ".");
    return { level: "LOW", contextTokens: 2048, backgroundTasks: 1, backgroundAllowed: false,
      maxConcurrentAgents: 1, recommendedModelId: ramGB >= 3 ? "qwen3-0.6b" : null, reasons: reasons };
  }

  /* ---------- self-diagnostic system (pure evaluation) ----------
     runDiagnostics takes checks [{id,label,status|ok,detail,required}] and
     returns per-check pass/warn/fail/unknown + summary. Unknown is never
     counted as pass. buildDiagnosticChecks turns raw facts (module
     presence, API health, DB status, model status, permissions) into checks. */
  function buildDiagnosticChecks(facts) {
    facts = facts || {};
    var modules = facts.modules || {};
    var checks = [
      { id: "module-core", label: "Core engine module loaded",
        status: modules.core ? "pass" : "fail", required: true,
        detail: modules.core ? "HPCore present." : "HPCore missing; chat engine unavailable." },
      { id: "module-offline", label: "Offline engine module loaded",
        status: modules.offline ? "pass" : "fail", required: true,
        detail: modules.offline ? "HPOffline present (" + FALLBACK_LABEL + ")." : "HPOffline missing; offline tools unavailable." }
    ];
    if (facts.apiHealth != null) {
      var api = facts.apiHealth;
      checks.push({ id: "api-health", label: "Backend API health",
        status: api && api.ok ? "pass" : "fail", required: false,
        detail: api && api.ok ? "API ok, version " + (api.version || "?") + "."
          : "API health check failed or backend unreachable." });
    }
    if (facts.db != null) {
      checks.push({ id: "database", label: "Database readable/writable",
        status: facts.db && facts.db.ok ? "pass" : "fail", required: true,
        detail: facts.db && facts.db.ok ? "Database " + (facts.db.kind || "") + " read/write test passed."
          : "Database test failed: " + ((facts.db && facts.db.error) || "unknown error") });
    }
    if (facts.cloud != null) {
      var cloudStatus = facts.cloud.status || (facts.cloud.configured ? "CONFIGURED" : "NOT_CONFIGURED");
      checks.push({ id: "cloud-provider", label: "Cloud AI provider",
        status: cloudStatus === "HEALTHY" || cloudStatus === "CONFIGURED" ? "pass"
          : cloudStatus === "UNHEALTHY" ? "fail" : "warn", required: false,
        detail: cloudStatus === "NOT_CONFIGURED"
          ? "NOT_CONFIGURED: no provider key; offline engines still work."
          : "Provider status: " + cloudStatus + "." });
    }
    if (facts.model != null) {
      var modelStatus = facts.model.status || "not-downloaded";
      checks.push({ id: "ondevice-model", label: "On-device model",
        status: modelStatus === "ready" ? "pass" : modelStatus === "needs-redownload" ? "fail" : "warn",
        required: false,
        detail: modelStatus === "ready" ? "Downloaded model verified and ready."
          : modelStatus === "needs-redownload" ? "Model file is corrupt/partial and needs re-download."
          : "No model downloaded yet (NOT_RUN); " + FALLBACK_LABEL + " answers offline." });
    }
    if (facts.permissions != null) {
      var perms = facts.permissions;
      var denied = Object.keys(perms).filter(function (k) { return perms[k] === "denied" || perms[k] === false; });
      var unknownPerms = Object.keys(perms).filter(function (k) { return perms[k] == null || perms[k] === "unknown"; });
      checks.push({ id: "permissions", label: "Device permissions",
        status: denied.length ? "warn" : unknownPerms.length ? "unknown" : "pass", required: false,
        detail: denied.length ? "Denied: " + denied.join(", ") + " (related features limited)."
          : unknownPerms.length ? "Unknown: " + unknownPerms.join(", ") + "."
          : "All checked permissions granted." });
    }
    if (facts.privacyMode != null) {
      checks.push({ id: "privacy-mode", label: "Offline Privacy Mode",
        status: "pass", required: false,
        detail: facts.privacyMode ? "ON: hard local-only, cloud/research refused."
          : "OFF: cloud/research allowed when configured and online." });
    }
    if (facts.diskFreeGB != null) {
      checks.push({ id: "disk-space", label: "Free disk space",
        status: facts.diskFreeGB >= 1 ? "pass" : facts.diskFreeGB >= 0.2 ? "warn" : "fail",
        required: false, detail: "About " + facts.diskFreeGB + " GB free." });
    }
    return checks;
  }
  function runDiagnostics(checks) {
    var list = (checks || []).map(function (c) {
      var status = c.status || (c.ok === true ? "pass" : c.ok === false ? "fail" : "unknown");
      if (["pass", "warn", "fail", "unknown"].indexOf(status) === -1) status = "unknown";
      return { id: c.id || "check", label: c.label || c.id || "Check", status: status,
        required: !!c.required, detail: c.detail || "" };
    });
    var summary = { total: list.length, pass: 0, warn: 0, fail: 0, unknown: 0 };
    list.forEach(function (c) { summary[c.status]++; });
    var requiredFailed = list.some(function (c) { return c.required && c.status === "fail"; });
    summary.overall = requiredFailed || summary.fail > 0 ? "fail"
      : summary.warn > 0 || summary.unknown > 0 ? "warn" : "pass";
    summary.scorePercent = summary.total ? Math.round(summary.pass / summary.total * 100) : 0;
    return { checks: list, summary: summary, version: VERSION, at: new Date().toISOString() };
  }

  /* ---------- model recovery + crash state restore ---------- */
  /* Detect corrupt/partial model files and decide the recovery action. */
  function modelRecoveryCheck(model, info) {
    info = info || {};
    var bytes = info.bytes != null ? info.bytes : info.actualBytes;
    if (!bytes)
      return { status: "not-downloaded", state: "idle", action: "download",
        reason: "Model file is missing or empty; download it to enable on-device AI." };
    if (bytes < model.minBytes) {
      var plan = planResume(bytes, info.totalBytes || Math.round(model.sizeMB * 1048576));
      return { status: "partial-resumable", state: "paused", action: plan.action === "restart" ? "restart-download" : "resume-download",
        resumePlan: plan,
        reason: "Partial download (" + (bytes / 1048576).toFixed(0) + " MB of about " + model.sizeMB + " MB). " + plan.reason };
    }
    if (info.sha256) {
      var integrity = verifyModelIntegrity(model, info);
      if (!integrity.ok)
        return { status: "needs-redownload", state: "failed", action: "redownload",
          hashSource: integrity.hashSource, reason: integrity.reason };
      return { status: "ready", state: "ready", action: "use",
        hashSource: integrity.hashSource, recordedSha256: integrity.recordedSha256 || info.recordedSha256 || null,
        reason: integrity.reason };
    }
    return { status: "unverified", state: "verifying", action: "compute-hash",
      reason: "Size looks correct but no SHA-256 was computed; integrity is unverified until hashed." };
  }
  /* Crash/session state serialize+restore with SHA-256 checksum.
     Tampered or corrupt state is rejected, never partially restored. */
  async function serializeSessionState(state, opts) {
    opts = opts || {};
    var body = { format: "hp-session-state", version: VERSION,
      savedAt: opts.savedAt || new Date().toISOString(), state: state || {} };
    body.checksum = await sha256Hex(JSON.stringify(body.state));
    return body;
  }
  async function restoreSessionState(payload) {
    if (!payload || payload.format !== "hp-session-state" || payload.state == null)
      throw new Error("Not an HP session-state payload.");
    var checksum = await sha256Hex(JSON.stringify(payload.state));
    if (!payload.checksum || checksum !== String(payload.checksum).toLowerCase())
      throw new Error("Session state checksum mismatch: state is corrupt or was tampered with. Restore rejected.");
    return { state: payload.state, version: payload.version || null, savedAt: payload.savedAt || null };
  }

  /* v7.1: system prompt for on-device LLM. Pure + testable.
     Language rule + saved-memory context (capped, newest last). */
  function buildLocalPrompt(text, opts) {
    opts = opts || {};
    var det = opts.language || detectLanguageDetailed(text);
    var lang = (det && typeof det === "object") ? det.language : det;
    var langRule = lang === "ta"
      ? "Reply in Tamil (Tamil script), simple and clear."
      : lang === "tanglish" || lang === "mixed"
      ? "Reply in Tanglish (Tamil written in English letters mixed with English), matching the user's style."
      : "Reply in simple English.";
    var lines = [
      "You are HP, a helpful personal AI assistant running fully on the user's phone.",
      langRule,
      "Answer directly and honestly. If you do not know, say so. Never invent facts, prices, or live information - you have no internet in this mode.",
      "Keep answers short unless the user asks for detail."
    ];
    var mem = (opts.memories || []).slice(-8);
    if (mem.length) {
      lines.push("", "Saved memory about the user (use only if relevant):");
      mem.forEach(function (m) {
        var s = String((m && (m.text || m.title)) || m || "").slice(0, 200);
        if (s) lines.push("- " + s);
      });
    }
    var hist = (opts.history || []).slice(-6);
    if (hist.length) {
      lines.push("", "Recent conversation:");
      hist.forEach(function (h) {
        if (h && h.text) lines.push((h.role === "user" ? "User: " : "HP: ") + String(h.text).slice(0, 300));
      });
    }
    lines.push("", "User: " + String(text || "").slice(0, 2000), "HP:");
    return lines.join("\n").slice(0, 6000);
  }

  var api = {
    VERSION: VERSION, FALLBACK_LABEL: FALLBACK_LABEL,
    MODEL_CATALOG: MODEL_CATALOG, modelById: modelById,
    checkCompatibility: checkCompatibility, downloadProgress: downloadProgress,
    verifyModelFile: verifyModelFile, hybridDecision: hybridDecision,
    summarize: summarize, translate: translate, convertUnit: convertUnit,
    percentOf: percentOf, explainCode: explainCode, searchLocal: searchLocal,
    fallbackAnswer: fallbackAnswer, studyPlan: studyPlan, HELP_TOPICS: HELP_TOPICS,
    exportConversation: exportConversation, storageEstimate: storageEstimate,
    csvStats: csvStats, GLOSSARY_SIZE: GLOSSARY.length,
    ROUTER_SLOW_LATENCY_MS: ROUTER_SLOW_LATENCY_MS,
    DOWNLOAD_STATES: DOWNLOAD_STATES, createDownloadState: createDownloadState,
    transitionDownload: transitionDownload, rangeHeaderFor: rangeHeaderFor,
    planResume: planResume, sha256Hex: sha256Hex,
    verifyModelIntegrity: verifyModelIntegrity, verifyModelBytes: verifyModelBytes,
    selectModel: selectModel, switchModel: switchModel,
    encryptMemory: encryptMemory, decryptMemory: decryptMemory,
    normalizeTags: normalizeTags, tagMemory: tagMemory,
    normalizeMemoryText: normalizeMemoryText, memorySimilarity: memorySimilarity,
    findDuplicateMemory: findDuplicateMemory,
    exportMemoryBackup: exportMemoryBackup, restoreMemoryBackup: restoreMemoryBackup,
    detectLanguageDetailed: detectLanguageDetailed, normalizeTtsSettings: normalizeTtsSettings,
    analyzeImagePixels: analyzeImagePixels, stripJpegMetadata: stripJpegMetadata,
    stripExifFromJpeg: stripExifFromJpeg, deviceProfile: deviceProfile,
    buildDiagnosticChecks: buildDiagnosticChecks, runDiagnostics: runDiagnostics,
    modelRecoveryCheck: modelRecoveryCheck,
    serializeSessionState: serializeSessionState, restoreSessionState: restoreSessionState,
    buildLocalPrompt: buildLocalPrompt
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.HPOffline = api;
})(typeof window !== "undefined" ? window : globalThis);
