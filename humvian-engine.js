/**
 * humvian-engine.js
 * Lightweight client-side AI/Time-based Recommendation & Scoring Engine for Humvian Music.
 * Stores all user taste, time-of-day profiling, skip/completion feedback in IndexedDB + localStorage.
 * Completely independent from Search / Live feed arrays (Queue Isolation).
 */
(function (global) {
  const DB_NAME = "HumvianEngineDB";
  const DB_VERSION = 1;
  const HISTORY_STORE = "listeningHistory";
  const STATS_KEY = "humvian_engine_stats_v1";

  class HumvianEngine {
    constructor(config = {}) {
      this.apiBase = config.apiBase || "https://jiosaavn-api.leoweaveresolutionsinc.workers.dev";
      this.getLanguages = config.getLanguages || (() => ["Hindi", "Punjabi"]);
      this.getGeminiKey = config.getGeminiKey || (() => "");
      this.getActiveMood = config.getActiveMood || (() => "Auto");
      this.geminiModel = config.geminiModel || "gemini-flash-latest";
      this.db = null;
      this.stats = this._loadStats();
      this.currentSuggestionQueue = [];
      this.recentIds = [];
      this._initDB();
    }

    _initDB() {
      if (!("indexedDB" in window)) return;
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(HISTORY_STORE)) {
          const store = db.createObjectStore(HISTORY_STORE, { keyPath: "uid", autoIncrement: true });
          store.createIndex("byTimeSlot", "timeSlot", { unique: false });
          store.createIndex("bySongId", "songId", { unique: false });
        }
      };
      req.onsuccess = (e) => { this.db = e.target.result; };
      req.onerror = () => {};
    }

    _loadStats() {
      try {
        const saved = JSON.parse(localStorage.getItem(STATS_KEY) || "null");
        if (saved && typeof saved === "object") return saved;
      } catch (e) {}
      return {
        artistScores: {},     // { "arijit singh": 14 }
        songScores: {},       // { "live_xyz": { score: 8, skips: 0, completions: 1 } }
        timeSlotArtists: {    // Time-based profiling
          morning: {},
          afternoon: {},
          evening: {},
          late_night: {}
        },
        lastPlayedSong: null,
        lastPlayedTime: 0
      };
    }

    _saveStats() {
      try {
        localStorage.setItem(STATS_KEY, JSON.stringify(this.stats));
      } catch (e) {}
    }

    getTimeSlot(date = new Date()) {
      const h = date.getHours();
      if (h >= 6 && h < 12) return "morning";
      if (h >= 12 && h < 17) return "afternoon";
      if (h >= 17 && h < 21) return "evening";
      return "late_night";
    }

    getTimeSlotLabel() {
      const slot = this.getTimeSlot();
      const map = {
        morning: "Morning Vibe",
        afternoon: "Afternoon Flow",
        evening: "Evening Chill",
        late_night: "Late Night"
      };
      return map[slot] || "Smart Mix";
    }

    recordPlayStart(song) {
      if (!song || !song.id) return;
      this.stats.lastPlayedSong = song;
      this.stats.lastPlayedTime = 0;
      this._saveStats();

      if (!this.recentIds.includes(song.id)) {
        this.recentIds.push(song.id);
        if (this.recentIds.length > 25) this.recentIds.shift();
      }

      if (this.db) {
        try {
          const tx = this.db.transaction(HISTORY_STORE, "readwrite");
          tx.objectStore(HISTORY_STORE).add({
            songId: song.id,
            title: song.title || "",
            artist: song.artist || "",
            timeSlot: this.getTimeSlot(),
            ts: Date.now()
          });
        } catch (e) {}
      }
    }

    recordPlaybackProgress(song, currentTime, duration) {
      if (!song) return;
      this.stats.lastPlayedTime = Math.floor(currentTime || 0);
      this._saveStats();
    }

    recordFeedback(song, type /* 'complete' | 'skip_early' | 'like' | 'unlike' */) {
      if (!song || !song.id) return;
      const sId = song.id;
      const artistKey = String(song.artist || "").split(",")[0].trim().toLowerCase();
      const slot = this.getTimeSlot();

      if (!this.stats.songScores[sId]) {
        this.stats.songScores[sId] = { score: 0, skips: 0, completions: 0 };
      }
      if (!this.stats.timeSlotArtists[slot]) this.stats.timeSlotArtists[slot] = {};

      let delta = 0;
      if (type === "complete") { delta = 10; this.stats.songScores[sId].completions += 1; }
      else if (type === "skip_early") { delta = -8; this.stats.songScores[sId].skips += 1; }
      else if (type === "like") { delta = 15; }
      else if (type === "unlike") { delta = -5; }

      this.stats.songScores[sId].score += delta;
      if (artistKey) {
        this.stats.artistScores[artistKey] = (this.stats.artistScores[artistKey] || 0) + delta;
        this.stats.timeSlotArtists[slot][artistKey] = (this.stats.timeSlotArtists[slot][artistKey] || 0) + delta;
      }
      this._saveStats();
    }

    getLastPlayedSong() {
      return this.stats.lastPlayedSong || null;
    }

    scoreCandidate(candidate, seedSong, likedIds = []) {
      let score = 50;
      const cId = candidate.id;
      const cArtist = String(candidate.artist || "").toLowerCase();
      const primaryArtist = cArtist.split(",")[0].trim();
      const seedArtist = String(seedSong?.artist || "").split(",")[0].trim().toLowerCase();
      const slot = this.getTimeSlot();

      // 1. Avoid repeating current or recently played songs
      if (seedSong && cId === seedSong.id) return -999;
      if (this.recentIds.includes(cId)) score -= 120;

      // 2. Same artist / vibe boost
      if (seedArtist && cArtist.includes(seedArtist)) score += 22;

      // 3. User liked / completion / skip history
      if (likedIds.includes(cId)) score += 20;
      const sStat = this.stats.songScores[cId];
      if (sStat) {
        score += Math.max(-40, Math.min(35, sStat.score * 1.5));
        if (sStat.skips > 1) score -= 25;
      }

      // 4. Artist affinity overall + current time-of-day affinity
      if (primaryArtist) {
        const aScore = this.stats.artistScores[primaryArtist] || 0;
        const tScore = (this.stats.timeSlotArtists[slot] || {})[primaryArtist] || 0;
        score += Math.max(-20, Math.min(30, aScore * 0.8));
        score += Math.max(-15, Math.min(35, tScore * 1.4));
      }

      // 5. Small jitter so queue stays fresh
      score += Math.random() * 8;
      return score;
    }

    _decodeHtml(str) {
      if (!str) return "";
      const txt = document.createElement("textarea");
      txt.innerHTML = str;
      return txt.value;
    }

    _formatDuration(sec) {
      if (!Number.isFinite(Number(sec)) || sec <= 0) return "";
      const m = Math.floor(sec / 60);
      const s = Math.floor(sec % 60);
      return `${m}:${s < 10 ? "0" : ""}${s}`;
    }

    _mapApiSong(song) {
      const urls = song.downloadUrl || [];
      const bestAudio = urls[urls.length - 1]?.url || "";
      if (!bestAudio) return null;
      const imgs = song.image || [];
      const bestCover = imgs[imgs.length - 1]?.url || "";
      const artists = song.artists?.primary?.map((a) => a.name).join(", ") || "Unknown Artist";
      return {
        id: `live_${song.id}`,
        rawId: song.id,
        name: this._decodeHtml(song.name),
        title: this._decodeHtml(song.name),
        artist: this._decodeHtml(artists),
        cover: bestCover,
        size: song.duration ? this._formatDuration(song.duration) : "",
        source: "live",
        url: bestAudio
      };
    }

    async _fetchSuggestionsFromWorker(seedSong) {
      const candidates = [];
      const rawId = seedSong?.rawId || (String(seedSong?.id || "").startsWith("live_") ? String(seedSong.id).replace("live_", "") : "");

      // Try JioSaavn official suggestions endpoint first
      if (rawId) {
        try {
          const res = await fetch(`${this.apiBase}/api/songs/${encodeURIComponent(rawId)}/suggestions?limit=20`);
          if (res.ok) {
            const data = await res.json();
            const list = data?.data || [];
            list.forEach((item) => {
              const mapped = this._mapApiSong(item);
              if (mapped) candidates.push(mapped);
            });
          }
        } catch (e) {}
      }

      // Secondary fallback: mood + artist + time-of-day query
      if (candidates.length < 8) {
        const mood = this.getActiveMood();
        const langs = this.getLanguages();
        const artistPart = seedSong?.artist ? String(seedSong.artist).split(",")[0].trim() : "";
        const fallbackQuery = mood && mood !== "Auto"
          ? `${mood} ${langs[0] || "Hindi"} songs`
          : (artistPart ? `${artistPart} songs` : `${this.getTimeSlotLabel()} ${langs[0] || "Hindi"} songs`);
        try {
          const res = await fetch(`${this.apiBase}/api/search/songs?query=${encodeURIComponent(fallbackQuery)}&limit=18`);
          if (res.ok) {
            const data = await res.json();
            (data?.data?.results || []).forEach((item) => {
              const mapped = this._mapApiSong(item);
              if (mapped) candidates.push(mapped);
            });
          }
        } catch (e) {}
      }

      return candidates;
    }

    async _fetchGeminiBoost(seedSong) {
      const key = this.getGeminiKey();
      if (!key || !seedSong?.title) return [];
      const mood = this.getActiveMood();
      const langs = this.getLanguages().join(", ");
      const slotLabel = this.getTimeSlotLabel();

      const prompt = `You are a music recommendation engine.
Current song: "${seedSong.title}" ${seedSong.artist ? `by ${seedSong.artist}` : ""}.
User mood switch: ${mood}. Time of day: ${slotLabel}. Languages: ${langs}.
Suggest 6 REAL song titles + artist that flow seamlessly right after this song in vibe, tempo, and mood.
Reply ONLY valid JSON: {"songs": ["Song 1 Artist", "Song 2 Artist"]}`;

      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${this.geminiModel}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: "application/json" }
            })
          }
        );
        if (!res.ok) return [];
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        const parsed = JSON.parse(raw);
        const queries = Array.isArray(parsed.songs) ? parsed.songs.slice(0, 6) : [];
        if (!queries.length) return [];

        const fetched = await Promise.all(
          queries.map(async (q) => {
            try {
              const r = await fetch(`${this.apiBase}/api/search/songs?query=${encodeURIComponent(q)}&limit=1`);
              if (!r.ok) return null;
              const d = await r.json();
              const first = d?.data?.results?.[0];
              return first ? this._mapApiSong(first) : null;
            } catch (e) { return null; }
          })
        );
        return fetched.filter(Boolean);
      } catch (e) {
        return [];
      }
    }

    /**
     * Builds the isolated Up Next suggestion queue for the current song.
     * Search / Live lists are NEVER used for Next/Ended playback.
     */
    async buildQueueForSong(seedSong, likedIds = []) {
      const [workerSongs, aiSongs] = await Promise.all([
        this._fetchSuggestionsFromWorker(seedSong),
        this._fetchGeminiBoost(seedSong)
      ]);

      const merged = [...aiSongs, ...workerSongs];
      const seen = new Set();
      const unique = [];
      for (const s of merged) {
        if (!s || !s.id || seen.has(s.id) || (seedSong && s.id === seedSong.id)) continue;
        seen.add(s.id);
        unique.push(s);
      }

      unique.sort((a, b) => this.scoreCandidate(b, seedSong, likedIds) - this.scoreCandidate(a, seedSong, likedIds));
      this.currentSuggestionQueue = unique.slice(0, 15);
      return this.currentSuggestionQueue;
    }

    getQueue() {
      return this.currentSuggestionQueue;
    }

    shiftNext() {
      return this.currentSuggestionQueue.shift() || null;
    }

    clearHistory() {
      this.stats = {
        artistScores: {},
        songScores: {},
        timeSlotArtists: { morning: {}, afternoon: {}, evening: {}, late_night: {} },
        lastPlayedSong: null,
        lastPlayedTime: 0
      };
      this.recentIds = [];
      this._saveStats();
      if (this.db) {
        try {
          const tx = this.db.transaction(HISTORY_STORE, "readwrite");
          tx.objectStore(HISTORY_STORE).clear();
        } catch (e) {}
      }
    }
  }

  global.HumvianEngine = HumvianEngine;
})(window);
