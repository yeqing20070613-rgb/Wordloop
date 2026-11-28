(() => {
  'use strict';

  const DB_NAME = 'wordloop_db_v1';
  const DB_STORE = 'state';
  const LS_KEY = 'wordloop_state_v1';
  const TAB_ID = 'tab_' + Math.random().toString(36).slice(2, 10);
  const TAB_LOCK_KEY = 'wordloop_active_tab_lock';
  const EBBINGHAUS_MS = [
    20 * 60 * 1000,       // 0 -> 20 分钟
    1 * 86400 * 1000,     // 1 -> 1 天
    3 * 86400 * 1000,     // 2 -> 3 天
    7 * 86400 * 1000,     // 3 -> 7 天
    15 * 86400 * 1000,    // 4 -> 15 天
    30 * 86400 * 1000,    // 5 -> 30 天（通过此阶段标记为熟练掌握）
    60 * 86400 * 1000     // 6 -> 60 天
  ];

  // Global State
  let LEXICON = [];
  let LEX_MAP = new Map();
  let STATE = {
    version: 2,
    lexiconVersion: '1.0.2-2026.11',
    settings: {
      theme: 'light',
      soundEnabled: true,
      soundVolume: 0.6,
      dailyGoal: 20,
      accent: 'us'
    },
    progress: {},       // wordId -> { level, nextReviewAt, lastStudiedAt, lastReviewedAt, errors, forgets, independentCorrect, unfamiliarFlag, learned }
    dailyStats: {},     // 'YYYY-MM-DD' -> { seconds, newWords, reviewedWords, firstTryAttempts, firstTryCorrect }
    reinforceQueue: [], // [{ id, streak, errorCount, gapLeft }]
    chapterSession: null, // { chapter, mode, queue: [id], cursor: 0, completedIds: [] }
    currentChapter: 1,
    customWords: []
  };

  let UI = {
    page: 'home', // home | chapters | trainer | wrongbook | stats | settings | mastery | detail
    detailWordId: null,
    masteryFilter: 'all',
    searchQuery: '',
    chapterFilter: 'all',
    heatmapMode: 'words', // words | minutes
    toastMsg: null,
    toastTimer: null,
    modal: null,
    importPreview: null,
    // Trainer ephemeral state
    trainer: {
      mode: 'chapter', // chapter | review | reinforce | unfamiliar
      queue: [],
      cursor: 0,
      typed: '',
      showingAnswer: false,
      fullError: false,
      assisted: false,
      feedback: null, // { type: 'ok'|'err', text: '' }
      inputLocked: false,
      shiftOn: false,
      expandedInfo: false,
      firstAttemptedToday: new Set()
    }
  };

  // AudioContext for crisp iPhone-like key click
  let audioCtx = null;
  function initAudio() {
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
    } catch (_) {}
  }

  function playKeyClick() {
    if (!STATE.settings.soundEnabled || STATE.settings.soundVolume <= 0) return;
    try {
      initAudio();
      if (!audioCtx) return;
      const now = audioCtx.currentTime;
      const vol = Math.max(0, Math.min(1, STATE.settings.soundVolume)) * 0.25;

      // Crisp short percussive click (bandpass noise + short sine pop)
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(1650, now);
      osc.frequency.exponentialRampToValueAtTime(520, now + 0.014);
      gain.gain.setValueAtTime(vol, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.016);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.018);
    } catch (_) {}
  }

  // Date & Format Helpers
  function todayStr(ts = Date.now()) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function ensureDaily(dateStr) {
    if (!STATE.dailyStats[dateStr]) {
      STATE.dailyStats[dateStr] = {
        seconds: 0,
        newWords: 0,
        reviewedWords: 0,
        firstTryAttempts: 0,
        firstTryCorrect: 0
      };
    }
    return STATE.dailyStats[dateStr];
  }

  function formatDurationShort(sec) {
    const mins = Math.floor(sec / 60);
    return `${mins} 分钟`;
  }

  function formatDurationTotal(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return `${h} 小时 ${m} 分钟`;
  }

  function formatDateTime(ts) {
    if (!ts) return '暂无';
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Persistence: IndexedDB + localStorage mirror
  function openIDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('No IndexedDB'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadState() {
    let loaded = null;
    try {
      const db = await openIDB();
      loaded = await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).get('main');
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {}

    if (!loaded) {
      try {
        const raw = localStorage.getItem(LS_KEY);
        if (raw) loaded = JSON.parse(raw);
      } catch (_) {}
    }

    if (loaded && typeof loaded === 'object') {
      STATE = migrateState(loaded);
    }
    applyTheme();
  }

  function migrateState(loaded) {
    const next = {
      ...STATE,
      ...loaded,
      version: 2,
      lexiconVersion: '1.0.2-2026.11',
      settings: { ...STATE.settings, ...(loaded.settings || {}) },
      progress: loaded.progress && typeof loaded.progress === 'object' ? { ...loaded.progress } : {},
      dailyStats: loaded.dailyStats && typeof loaded.dailyStats === 'object' ? { ...loaded.dailyStats } : {},
      reinforceQueue: Array.isArray(loaded.reinforceQueue) ? loaded.reinforceQueue : [],
      customWords: Array.isArray(loaded.customWords) ? loaded.customWords : []
    };
    for (const [wid, prog] of Object.entries(next.progress)) {
      if (prog && typeof prog === 'object' && typeof prog.ease !== 'number') {
        prog.ease = 2.5;
      }
    }
    return next;
  }

  const syncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('wordloop_sync') : null;
  if (syncChannel) {
    syncChannel.onmessage = (ev) => {
      if (ev.data && ev.data.tabId !== TAB_ID && ev.data.type === 'state_updated') {
        try {
          const raw = localStorage.getItem(LS_KEY);
          if (raw) { STATE = migrateState(JSON.parse(raw)); render(); }
        } catch (_) {}
      }
    };
  }
  window.addEventListener('storage', (ev) => {
    if (ev.key === LS_KEY && ev.newValue) {
      try { STATE = migrateState(JSON.parse(ev.newValue)); render(); } catch (_) {}
    }
  });

  let saveTimer = null;
  function saveState(immediate = false) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(STATE));
      if (syncChannel) syncChannel.postMessage({ type: 'state_updated', tabId: TAB_ID });
    } catch (_) {}
    const writeIDB = async () => {
      try {
        const db = await openIDB();
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).put(STATE, 'main');
      } catch (_) {}
    };
    if (immediate) {
      writeIDB();
    } else {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(writeIDB, 250);
    }
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', STATE.settings.theme === 'dark' ? 'dark' : 'light');
  }

  function showToast(msg) {
    UI.toastMsg = msg;
    clearTimeout(UI.toastTimer);
    UI.toastTimer = setTimeout(() => {
      UI.toastMsg = null;
      renderToastOnly();
    }, 2600);
    renderToastOnly();
  }

  function renderToastOnly() {
    const existing = document.getElementById('wl-toast');
    if (existing) existing.remove();
    if (UI.toastMsg) {
      const div = document.createElement('div');
      div.id = 'wl-toast';
      div.className = 'toast';
      div.textContent = UI.toastMsg;
      document.body.appendChild(div);
    }
  }

  // Lexicon Helpers
  function allWords() {
    return LEXICON.concat(STATE.customWords || []);
  }

  function getWord(id) {
    return LEX_MAP.get(id) || (STATE.customWords || []).find((w) => w.id === id) || null;
  }

  function getProgress(id) {
    const p = STATE.progress[id];
    if (p) {
      if (typeof p.ease !== 'number') p.ease = 2.5;
      return p;
    }
    return {
      level: 0,
      ease: 2.5,
      nextReviewAt: 0,
      lastStudiedAt: 0,
      lastReviewedAt: 0,
      errors: 0,
      forgets: 0,
      independentCorrect: 0,
      unfamiliarFlag: false,
      learned: false
    };
  }

  function computeAdaptiveIntervalMs(level, ease) {
    const base = EBBINGHAUS_MS[Math.min(EBBINGHAUS_MS.length - 1, Math.max(0, level))];
    const factor = Math.max(0.55, Math.min(1.25, (ease || 2.5) / 2.5));
    return Math.round(base * factor);
  }

  function getFutureReviewPlan(now = Date.now()) {
    const endToday = new Date(now);
    endToday.setHours(23, 59, 59, 999);
    const endTomorrow = endToday.getTime() + 86400 * 1000;
    const end7Days = endToday.getTime() + 7 * 86400 * 1000;
    let tomorrowDue = 0;
    let weekDue = 0;
    for (const w of allWords()) {
      const p = STATE.progress[w.id];
      if (!p || !p.learned || !p.nextReviewAt) continue;
      if (p.nextReviewAt > endToday.getTime() && p.nextReviewAt <= endTomorrow) tomorrowDue++;
      if (p.nextReviewAt > endToday.getTime() && p.nextReviewAt <= end7Days) weekDue++;
    }
    return { tomorrowDue, weekDue };
  }

  // Mutually exclusive 4 mastery states
  function getWordStatus(id) {
    const p = STATE.progress[id];
    const inReinforce = STATE.reinforceQueue.some((r) => r.id === id);
    if (!p || !p.learned) {
      if (p && (p.errors > 0 || p.forgets > 0 || p.unfamiliarFlag || inReinforce)) {
        return 'unfamiliar';
      }
      return 'unlearned';
    }
    if (p.unfamiliarFlag || inReinforce) return 'unfamiliar';
    // 熟练掌握：至少通过 30 天阶段 (level >= 6) 的到期独立复习且独立正确次数 >= 2
    if (p.level >= 6 && p.independentCorrect >= 2) return 'mastered';
    return 'familiar';
  }

  function computeMasteryCounts() {
    const words = allWords();
    let mastered = 0, familiar = 0, unfamiliar = 0, unlearned = 0;
    for (const w of words) {
      const st = getWordStatus(w.id);
      if (st === 'mastered') mastered++;
      else if (st === 'familiar') familiar++;
      else if (st === 'unfamiliar') unfamiliar++;
      else unlearned++;
    }
    return { total: words.length, mastered, familiar, unfamiliar, unlearned };
  }

  function getDueReviewWords(now = Date.now()) {
    const words = allWords();
    const due = [];
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const startTs = todayStart.getTime();

    for (const w of words) {
      const p = STATE.progress[w.id];
      if (!p) continue;
      const inReinforce = STATE.reinforceQueue.some((r) => r.id === w.id);
      if (inReinforce || p.unfamiliarFlag || (p.learned && p.nextReviewAt && p.nextReviewAt <= now)) {
        const overdue = p.nextReviewAt && p.nextReviewAt < startTs;
        const priority = (inReinforce ? 100 : 0) + (p.unfamiliarFlag ? 50 : 0) + (overdue ? 30 : 10) + (p.errors || 0);
        due.push({ word: w, p, overdue, priority });
      }
    }
    due.sort((a, b) => b.priority - a.priority);
    return due;
  }

  // Speech Synthesis (Offline device TTS with honest fallback)
  function speakText(text, rate = 1.0) {
    try {
      if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
        showToast('当前浏览器或离线环境不支持本地语音合成');
        return;
      }
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      utt.lang = STATE.settings.accent === 'uk' ? 'en-GB' : 'en-US';
      utt.rate = rate;
      utt.onerror = () => showToast('当前设备离线语音包不可用，请检查系统语音设置');
      window.speechSynthesis.speak(utt);
    } catch (_) {
      showToast('语音朗读暂不可用');
    }
  }

  // Spelling Core Logic
  function getSpellTarget(wordStr) {
    return wordStr.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z]/g, '');
  }

  function longestCorrectPrefix(typed, target) {
    let i = 0;
    const tLow = typed.toLowerCase();
    const gLow = target.toLowerCase();
    while (i < tLow.length && i < gLow.length && tLow[i] === gLow[i]) {
      i++;
    }
    return i;
  }

  function enqueueReinforce(wordId, isRepeatedError = false) {
    const existing = STATE.reinforceQueue.find((r) => r.id === wordId);
    if (existing) {
      existing.streak = 0;
      existing.errorCount = (existing.errorCount || 0) + 1;
      existing.gapLeft = isRepeatedError ? 2 : 4;
    } else {
      STATE.reinforceQueue.push({
        id: wordId,
        streak: 0,
        errorCount: 1,
        gapLeft: 3
      });
    }
  }

  function handleKeyInput(ch) {
    initAudio();
    playKeyClick();
    markActivity();
    const t = UI.trainer;
    if (t.inputLocked || !t.queue.length) return;
    const wordObj = getWord(t.queue[t.cursor]);
    if (!wordObj) return;
    const target = getSpellTarget(wordObj.word);

    if (t.showingAnswer) {
      // Section 10.3: Direct letter tap while red answer is shown
      t.showingAnswer = false;
      if (t.fullError) {
        t.typed = '';
        t.fullError = false;
      } else {
        const prefixLen = longestCorrectPrefix(t.typed, target);
        const keepLen = Math.max(0, prefixLen - 1);
        t.typed = target.slice(0, keepLen);
      }
      t.feedback = null;
    } else if (t.fullError) {
      // Section 8.2: Full-length error forces restart from 1st letter
      t.typed = '';
      t.fullError = false;
      t.feedback = null;
    }

    if (t.typed.length >= target.length) return;
    const letter = t.shiftOn ? ch.toUpperCase() : ch.toLowerCase();
    t.typed += letter;
    if (t.shiftOn) t.shiftOn = false;

    if (t.typed.length === target.length) {
      validateFullSpelling(wordObj, target);
    } else {
      render();
    }
  }

  function handleBackspace() {
    initAudio();
    playKeyClick();
    markActivity();
    const t = UI.trainer;
    if (t.inputLocked || t.showingAnswer || t.fullError) return;
    if (t.typed.length > 0) {
      t.typed = t.typed.slice(0, -1);
      render();
    }
  }

  function handleForget() {
    initAudio();
    playKeyClick();
    markActivity();
    const t = UI.trainer;
    if (t.inputLocked || !t.queue.length) return;
    const wordObj = getWord(t.queue[t.cursor]);
    if (!wordObj) return;
    const target = getSpellTarget(wordObj.word);

    if (!t.showingAnswer) {
      // Section 10.1: First click "忘记了"
      t.showingAnswer = true;
      t.assisted = true;
      const p = getProgress(wordObj.id);
      p.forgets = (p.forgets || 0) + 1;
      p.ease = Math.max(1.3, Number(((p.ease || 2.5) - 0.2).toFixed(2)));
      p.lastStudiedAt = Date.now();
      if (p.level > 0) p.level = Math.max(0, p.level - 1);
      STATE.progress[wordObj.id] = p;
      enqueueReinforce(wordObj.id, p.errors > 1);
      saveState();
      render();
    } else {
      // Section 10.2: Second click "忘记了" -> hide answer, keep max(0, prefix - 1)
      t.showingAnswer = false;
      if (t.fullError) {
        t.typed = '';
        t.fullError = false;
      } else {
        const prefixLen = longestCorrectPrefix(t.typed, target);
        const keepLen = Math.max(0, prefixLen - 1);
        t.typed = target.slice(0, keepLen);
      }
      t.feedback = null;
      render();
    }
  }

  function validateFullSpelling(wordObj, target) {
    const t = UI.trainer;
    const now = Date.now();
    const dStr = todayStr(now);
    const ds = ensureDaily(dStr);
    const p = getProgress(wordObj.id);
    const isCorrect = t.typed.toLowerCase() === target.toLowerCase();

    ds.attemptedIds = ds.attemptedIds || [];
    if (!ds.attemptedIds.includes(wordObj.id)) {
      ds.attemptedIds.push(wordObj.id);
      ds.firstTryAttempts++;
      if (isCorrect && !t.assisted) ds.firstTryCorrect++;
    }

    if (isCorrect) {
      p.lastStudiedAt = now;
      if (!t.assisted) {
        // Independent full spelling pass
        const wasLearned = p.learned;
        p.learned = true;
        p.independentCorrect = (p.independentCorrect || 0) + 1;
        if (!wasLearned) ds.newWords++;
        else ds.reviewedWords++;

        // Reinforcement queue handling (must pass 2 consecutive independent spellings)
        const rIdx = STATE.reinforceQueue.findIndex((r) => r.id === wordObj.id);
        if (rIdx >= 0) {
          STATE.reinforceQueue[rIdx].streak += 1;
          if (STATE.reinforceQueue[rIdx].streak >= 2) {
            STATE.reinforceQueue.splice(rIdx, 1);
            p.unfamiliarFlag = false;
            p.level = 0;
            p.nextReviewAt = now + EBBINGHAUS_MS[0]; // 20分钟后复习
          } else {
            STATE.reinforceQueue[rIdx].gapLeft = 3;
          }
        } else {
          // Ebbinghaus level progression (anti-cheat: only advance if due or first learn)
          p.ease = Math.min(3.0, Number(((p.ease || 2.5) + 0.1).toFixed(2)));
          if (!wasLearned) {
            p.level = 0;
            p.nextReviewAt = now + computeAdaptiveIntervalMs(0, p.ease);
          } else if (!p.nextReviewAt || now >= p.nextReviewAt) {
            p.level = Math.min(EBBINGHAUS_MS.length - 1, (p.level || 0) + 1);
            p.lastReviewedAt = now;
            p.nextReviewAt = now + computeAdaptiveIntervalMs(p.level, p.ease);
          }
          p.unfamiliarFlag = false;
        }
        t.feedback = { type: 'ok', text: '拼写正确 ✓' };
      } else {
        // Assisted re-spelling: does not count as independent correct, stays in reinforcement
        enqueueReinforce(wordObj.id, false);
        t.feedback = { type: 'ok', text: '辅助重拼完成（需独立拼写巩固）' };
      }

      STATE.progress[wordObj.id] = p;
      saveState();
      t.inputLocked = true;
      render();
      setTimeout(() => {
        if (UI.page === 'trainer' && UI.trainer === t) advanceTrainer();
      }, 300);
    } else {
      // Section 8.2 & 10.5: Any letter wrong at full length -> show red answer, force restart from 1st letter
      t.fullError = true;
      t.showingAnswer = true;
      t.assisted = true;
      p.errors = (p.errors || 0) + 1;
      p.ease = Math.max(1.3, Number(((p.ease || 2.5) - 0.25).toFixed(2)));
      p.lastStudiedAt = now;
      if (p.level > 0) p.level = Math.max(0, p.level - 1);
      STATE.progress[wordObj.id] = p;
      enqueueReinforce(wordObj.id, p.errors > 1);
      t.feedback = { type: 'err', text: '拼写有误，请重新从头拼写' };
      saveState();
      render();
    }
  }

  function advanceTrainer() {
    const t = UI.trainer;
    t.inputLocked = false;
    t.typed = '';
    t.showingAnswer = false;
    t.fullError = false;
    t.assisted = false;
    t.feedback = null;
    t.expandedInfo = false;

    // Decrement gapLeft for active reinforcement items & interleave due reinforcement word
    for (const r of STATE.reinforceQueue) {
      if (r.gapLeft > 0) r.gapLeft--;
    }

    if (t.mode === 'chapter' && STATE.chapterSession) {
      STATE.chapterSession.cursor = t.cursor + 1;
    }

    const readyReinforce = STATE.reinforceQueue.find(
      (r) => r.gapLeft <= 0 && r.id !== t.queue[t.cursor]
    );
    if (readyReinforce && t.mode === 'chapter' && t.cursor + 1 < t.queue.length) {
      // Insert reinforcement word right at next slot if not already next
      if (t.queue[t.cursor + 1] !== readyReinforce.id) {
        t.queue.splice(t.cursor + 1, 0, readyReinforce.id);
      }
      readyReinforce.gapLeft = 4;
    }

    if (t.cursor + 1 < t.queue.length) {
      t.cursor += 1;
      if (t.mode === 'chapter' && STATE.chapterSession) {
        STATE.chapterSession.queue = t.queue;
        STATE.chapterSession.cursor = t.cursor;
      }
      saveState();
      render();
    } else {
      // Session finished
      if (t.mode === 'chapter' && STATE.chapterSession) {
        STATE.chapterSession = null;
      }
      saveState();
      showToast('本组训练已完成！');
      UI.page = 'home';
      render();
    }
  }

  // Start Training Modes
  function startChapterTraining(chapterNum, mode = 'all') {
    const chWords = allWords().filter((w) => w.chapter === chapterNum);
    let pool = chWords;
    if (mode === 'unlearned') {
      pool = chWords.filter((w) => getWordStatus(w.id) === 'unlearned');
    } else if (mode === 'unfamiliar') {
      pool = chWords.filter((w) => getWordStatus(w.id) === 'unfamiliar');
    }
    if (!pool.length) {
      showToast('该筛选条件下暂无需要学习的单词');
      return;
    }
    const goal = STATE.settings.dailyGoal;
    let ids = pool.map((w) => w.id);
    // Shuffle
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    if (goal > 0 && ids.length > goal) {
      ids = ids.slice(0, goal);
    }
    STATE.currentChapter = chapterNum;
    STATE.chapterSession = { chapter: chapterNum, mode, queue: ids, cursor: 0 };
    saveState();
    launchTrainer('chapter', ids, 0);
  }

  function resumeChapterSession() {
    if (STATE.chapterSession && STATE.chapterSession.queue && STATE.chapterSession.queue.length) {
      const { queue, cursor } = STATE.chapterSession;
      if (cursor < queue.length) {
        launchTrainer('chapter', [...queue], cursor);
        return;
      }
    }
    startChapterTraining(STATE.currentChapter || 1, 'all');
  }

  function startTodayReview() {
    const due = getDueReviewWords();
    if (!due.length) {
      showToast('今日暂无待复习单词');
      return;
    }
    const ids = due.map((d) => d.word.id);
    launchTrainer('review', ids, 0);
  }

  function startReinforceAll() {
    const wrongIds = allWords()
      .filter((w) => {
        const p = STATE.progress[w.id];
        return p && (p.errors > 0 || p.forgets > 0 || p.unfamiliarFlag);
      })
      .map((w) => w.id);
    if (!wrongIds.length) {
      showToast('暂无错词或不熟悉单词');
      return;
    }
    launchTrainer('reinforce', wrongIds, 0);
  }

  function launchTrainer(mode, queue, cursor) {
    UI.trainer = {
      mode,
      queue,
      cursor,
      typed: '',
      showingAnswer: false,
      fullError: false,
      assisted: false,
      feedback: null,
      inputLocked: false,
      shiftOn: false,
      expandedInfo: false,
      firstAttemptedToday: new Set()
    };
    UI.page = 'trainer';
    markActivity();
    render();
  }

  // Study Timer (1s tick with visibility, 60s idle, multi-tab lock, midnight split)
  let lastActivityAt = Date.now();
  let lastTickAt = Date.now();

  function markActivity() {
    lastActivityAt = Date.now();
  }

  function acquireTabLock() {
    try {
      const now = Date.now();
      const raw = localStorage.getItem(TAB_LOCK_KEY);
      if (raw) {
        const lock = JSON.parse(raw);
        if (lock.id !== TAB_ID && now - lock.ts < 3000) {
          return false;
        }
      }
      localStorage.setItem(TAB_LOCK_KEY, JSON.stringify({ id: TAB_ID, ts: now }));
      return true;
    } catch (_) {
      return true;
    }
  }

  setInterval(() => {
    const now = Date.now();
    const dt = Math.min(5, Math.max(0, Math.round((now - lastTickAt) / 1000)));
    lastTickAt = now;

    const learningPages = ['trainer', 'detail', 'wrongbook'];
    const isLearningPage = learningPages.includes(UI.page);
    const isIdle = now - lastActivityAt >= 60000;

    if (!document.hidden && isLearningPage && !isIdle && acquireTabLock() && dt > 0) {
      const ds = ensureDaily(todayStr(now));
      ds.seconds += dt;
      saveState();
      const el = document.getElementById('trainer-timer-badge');
      if (el) el.textContent = formatDurationShort(ds.seconds);
    }
  }, 1000);

  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => {
    window.addEventListener(ev, markActivity, { passive: true });
  });

  // Physical keyboard support for desktop
  window.addEventListener('keydown', (e) => {
    if (UI.page !== 'trainer') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^[a-zA-Z]$/.test(e.key)) {
      e.preventDefault();
      handleKeyInput(e.key);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      handleBackspace();
    } else if (e.key === 'Shift') {
      UI.trainer.shiftOn = !UI.trainer.shiftOn;
      render();
    }
  });

  // Online/Offline badge updates
  window.addEventListener('online', () => render());
  window.addEventListener('offline', () => render());

  // Backup & Restore
  function exportBackup() {
    const payload = {
      app: 'WordLoop',
      backupVersion: 1,
      exportedAt: new Date().toISOString(),
      state: STATE
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wordloop-backup-${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('已导出完整学习数据备份');
  }

  function validateBackupPayload(parsed) {
    if (!parsed || typeof parsed !== 'object') return '无效的 JSON 对象';
    if (parsed.app !== 'WordLoop') return '非 WordLoop 备份文件';
    if (typeof parsed.backupVersion !== 'number' || parsed.backupVersion < 1) return '不支持的备份版本号';
    const st = parsed.state;
    if (!st || typeof st !== 'object') return '缺少 state 字段';
    if (!st.progress || typeof st.progress !== 'object' || Array.isArray(st.progress)) return 'progress 数据结构损坏';
    for (const [k, v] of Object.entries(st.progress)) {
      if (!v || typeof v !== 'object' || typeof v.learned !== 'boolean') return `progress[${k}] 字段异常`;
    }
    if (st.dailyStats && typeof st.dailyStats === 'object') {
      for (const [dk, dv] of Object.entries(st.dailyStats)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !dv || typeof dv.seconds !== 'number' || dv.seconds < 0) {
          return `dailyStats[${dk}] 日期或时长异常`;
        }
      }
    }
    if (st.reinforceQueue !== undefined && !Array.isArray(st.reinforceQueue)) return 'reinforceQueue 格式错误';
    if (st.customWords !== undefined && !Array.isArray(st.customWords)) return 'customWords 格式错误';
    return null;
  }

  function handleRestoreFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        const errMsg = validateBackupPayload(parsed);
        if (errMsg) {
          showToast(`备份校验失败：${errMsg}（原数据未受影响）`);
          return;
        }
        STATE = migrateState(parsed.state);
        saveState(true);
        applyTheme();
        showToast('学习数据校验通过并恢复成功！');
        render();
      } catch (_) {
        showToast('解析备份文件失败，文件可能已损坏（原数据未受影响）');
      }
    };
    reader.readAsText(file);
  }

  function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
        else { inQuotes = !inQuotes; }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  // Custom Lexicon Import (TXT / CSV / JSON)
  function parseCustomImport(filename, text) {
    const ext = filename.split('.').pop().toLowerCase();
    const parsed = [];
    const errors = [];
    try {
      if (ext === 'json') {
        const arr = JSON.parse(text);
        if (!Array.isArray(arr)) throw new Error('JSON 须为数组');
        arr.forEach((item, idx) => {
          const w = String(item.word || '').trim();
          const zh = item.core_zh || item.zh || item.meaning;
          if (!getSpellTarget(w) || !zh) errors.push(`第 ${idx + 1} 条缺少 word 或释义`);
          else parsed.push({
            id: 'custom_' + w.toLowerCase().replace(/\s+/g, '_') + '_' + idx,
            word: w,
            variants: item.variants || [],
            chapter: 0,
            pos: Array.isArray(item.pos) ? item.pos : [item.pos || 'n.'],
            uk_ipa: item.uk_ipa || '',
            us_ipa: item.us_ipa || '',
            core_zh: Array.isArray(zh) ? zh : [String(zh)],
            full_zh: item.full_zh || { '释义': Array.isArray(zh) ? zh : [String(zh)] },
            cet4_notes: item.cet4_notes || '自定义导入词条',
            collocations: item.collocations || [],
            examples: item.examples || [],
            tags: ['自定义词库'],
            source: '用户自定义导入',
            verification_status: 'user_imported'
          });
        });
      } else {
        const lines = text.split(/\r?\n/).filter((l) => l.trim());
        lines.forEach((line, idx) => {
          const parts = ext === 'csv'
            ? parseCsvLine(line)
            : (line.includes('\t') ? line.split('\t') : parseCsvLine(line)).map((s) => s.trim().replace(/^"|"$/g, ''));
          if (idx === 0 && (parts[0].toLowerCase() === 'word' || parts[0] === '单词')) return;
          if (parts.length < 2 || !getSpellTarget(parts[0]) || !parts[1]) {
            errors.push(`第 ${idx + 1} 行格式不完整`);
          } else {
            parsed.push({
              id: 'custom_' + parts[0].toLowerCase().replace(/\s+/g, '_') + '_' + idx,
              word: parts[0],
              variants: [],
              chapter: 0,
              pos: [parts[2] || 'n.'],
              uk_ipa: parts[3] || '',
              us_ipa: parts[4] || '',
              core_zh: [parts[1]],
              full_zh: { [parts[2] || '释义']: [parts[1]] },
              cet4_notes: '自定义导入词条',
              collocations: [],
              examples: [],
              tags: ['自定义词库'],
              source: '用户自定义导入',
              verification_status: 'user_imported'
            });
          }
        });
      }
    } catch (err) {
      errors.push(err.message);
    }
    UI.importPreview = { filename, parsed, errors };
    render();
  }

  // Rendering Helpers
  function highlightTargetWord(sentence, word) {
    const safe = escapeHtml(sentence);
    const stem = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b(${stem}[a-zA-Z]*)\\b`, 'gi');
    return safe.replace(re, '<span class="hl-word">$1</span>');
  }

  function maskTargetWord(sentence, word) {
    const safe = escapeHtml(sentence);
    const stem = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b(${stem}[a-zA-Z]*)\\b`, 'gi');
    return safe.replace(re, '____');
  }

  function renderTopBar(title, rightHtml = '') {
    const offline = !navigator.onLine;
    return `
      <header class="top-bar">
        <div class="top-bar-title">
          <span class="brand-dot"></span>
          <span>${escapeHtml(title)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="offline-pill ${offline ? 'is-offline' : ''}">${offline ? '离线运行中' : '已离线就绪'}</span>
          ${rightHtml}
        </div>
      </header>
    `;
  }

  function renderTabBar() {
    const tabs = [
      { id: 'home', label: '首页', icon: 'M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z' },
      { id: 'chapters', label: '章节', icon: 'M4 6h16M4 12h16M4 18h10' },
      { id: 'wrongbook', label: '错词本', icon: 'M12 8v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' },
      { id: 'stats', label: '统计', icon: 'M18 20V10M12 20V4M6 20v-6' },
      { id: 'settings', label: '设置', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }
    ];
    return `
      <nav class="tab-bar">
        ${tabs.map((tb) => `
          <button class="tab-item ${UI.page === tb.id ? 'active' : ''}" data-nav="${tb.id}">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${tb.icon}"/></svg>
            <span>${tb.label}</span>
          </button>
        `).join('')}
      </nav>
    `;
  }

  function computeExtendedStats() {
    const words = allWords();
    let total = words.length, learned = 0, unlearned = 0, mastered = 0, familiar = 0, unfamiliar = 0, wrongCount = 0;
    let coreTotal = 0, coreLearned = 0, coreMastered = 0;
    for (const w of words) {
      const st = getWordStatus(w.id);
      const p = STATE.progress[w.id];
      if (st === 'mastered') { mastered++; learned++; }
      else if (st === 'familiar') { familiar++; learned++; }
      else if (st === 'unfamiliar') { unfamiliar++; }
      else { unlearned++; }
      if (p && (p.errors > 0 || p.forgets > 0)) wrongCount++;
      if (w.tier === '四级核心词') {
        coreTotal++;
        if (st === 'mastered' || st === 'familiar') coreLearned++;
        if (st === 'mastered') coreMastered++;
      }
    }
    let totalAttempts = 0, totalCorrect = 0, totalSeconds = 0;
    for (const d of Object.values(STATE.dailyStats)) {
      totalAttempts += d.firstTryAttempts || 0;
      totalCorrect += d.firstTryCorrect || 0;
      totalSeconds += d.seconds || 0;
    }
    // Consecutive study streak (ending today or yesterday)
    let streakDays = 0;
    const cur = new Date();
    const todayHas = (STATE.dailyStats[todayStr(cur.getTime())] || {}).seconds > 0;
    if (!todayHas) cur.setDate(cur.getDate() - 1);
    while (true) {
      const k = todayStr(cur.getTime());
      const st = STATE.dailyStats[k];
      if (st && st.seconds > 0) {
        streakDays++;
        cur.setDate(cur.getDate() - 1);
      } else {
        break;
      }
    }
    return {
      total, learned, unlearned, mastered, familiar, unfamiliar, wrongCount,
      coreTotal, coreLearned, coreMastered,
      historicalAcc: totalAttempts > 0 ? Math.round((totalCorrect / totalAttempts) * 100) + '%' : '—',
      totalSeconds,
      streakDays
    };
  }

  function renderHome() {
    const tStr = todayStr();
    const ds = STATE.dailyStats[tStr] || { seconds: 0, newWords: 0, reviewedWords: 0, firstTryAttempts: 0, firstTryCorrect: 0 };
    const ext = computeExtendedStats();
    const totalSec = ext.totalSeconds;
    const acc = ds.firstTryAttempts > 0 ? Math.round((ds.firstTryCorrect / ds.firstTryAttempts) * 100) + '%' : '—';

    const mc = computeMasteryCounts();
    const learnedCount = mc.mastered + mc.familiar;
    const pctLearned = mc.total ? Math.round((learnedCount / mc.total) * 100) : 0;
    const pctCore = ext.coreTotal ? Math.round((ext.coreLearned / ext.coreTotal) * 100) : 0;
    const futurePlan = getFutureReviewPlan();

    // Donut Ring SVG circumferences (r=38, C=238.76)
    const C = 238.76;
    const lenM = mc.total ? (mc.mastered / mc.total) * C : 0;
    const lenF = mc.total ? (mc.familiar / mc.total) * C : 0;
    const lenU = mc.total ? (mc.unfamiliar / mc.total) * C : 0;

    const dueList = getDueReviewWords();
    const overdueCount = dueList.filter((d) => d.overdue).length;
    const curCh = STATE.currentChapter || 1;
    const hasActiveSession = STATE.chapterSession && STATE.chapterSession.cursor < STATE.chapterSession.queue.length;

    // 28-day heatmap
    const hmCells = [];
    for (let i = 27; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const k = todayStr(d.getTime());
      const st = STATE.dailyStats[k] || { seconds: 0, newWords: 0, reviewedWords: 0 };
      const val = UI.heatmapMode === 'words' ? (st.newWords + st.reviewedWords) : Math.floor(st.seconds / 60);
      let cls = '';
      if (val > 0) cls = val >= 30 ? 'hm-4' : val >= 15 ? 'hm-3' : val >= 5 ? 'hm-2' : 'hm-1';
      hmCells.push(`<div class="hm-cell ${cls}" title="${k}: ${st.newWords + st.reviewedWords} 词 / ${Math.floor(st.seconds / 60)} 分钟"></div>`);
    }

    return `
      ${renderTopBar('WordLoop 单词循环')}
      <main class="page-content">
        <!-- 1. 学习时长 -->
        <section class="card">
          <div class="card-header">
            <span class="card-title">学习时长统计</span>
            <span class="card-sub">连续 ${ext.streakDays} 天 · 累计 ${Object.keys(STATE.dailyStats).filter(k => STATE.dailyStats[k].seconds > 0).length} 天</span>
          </div>
          <div class="time-hero">
            <div class="time-box">
              <div class="time-label">今日学习时长</div>
              <div class="time-value" id="home-today-time">${formatDurationShort(ds.seconds)}</div>
            </div>
            <div class="time-box">
              <div class="time-label">全部累计时长</div>
              <div class="time-value">${formatDurationTotal(totalSec)}</div>
            </div>
          </div>
          <div class="mini-metrics">
            <div class="mini-metric"><div class="val">${ds.newWords}</div><div class="lbl">今日新学</div></div>
            <div class="mini-metric"><div class="val">${ds.reviewedWords}</div><div class="lbl">今日复习</div></div>
            <div class="mini-metric"><div class="val">${acc}</div><div class="lbl">首次正确率</div></div>
          </div>
        </section>

        <!-- 2. 完整四级词库进度 -->
        <section class="card">
          <div class="card-header">
            <span class="card-title">四级词库掌握进度</span>
            <span class="card-sub">共 ${mc.total} 词（点击状态查词）</span>
          </div>
          <div class="mastery-overview">
            <div class="ring-wrap">
              <svg width="96" height="96" viewBox="0 0 96 96">
                <circle cx="48" cy="48" r="38" fill="none" stroke="var(--gray-unlearned)" stroke-width="9" />
                <circle cx="48" cy="48" r="38" fill="none" stroke="var(--sage-dark)" stroke-width="9"
                  stroke-dasharray="${lenM} ${C}" stroke-dashoffset="0" transform="rotate(-90 48 48)" />
                <circle cx="48" cy="48" r="38" fill="none" stroke="var(--sage-light)" stroke-width="9"
                  stroke-dasharray="${lenF} ${C}" stroke-dashoffset="${-lenM}" transform="rotate(-90 48 48)" />
                <circle cx="48" cy="48" r="38" fill="none" stroke="var(--orange)" stroke-width="9"
                  stroke-dasharray="${lenU} ${C}" stroke-dashoffset="${-(lenM + lenF)}" transform="rotate(-90 48 48)" />
              </svg>
              <div class="ring-center">
                <span class="pct">${pctLearned}%</span>
                <span class="lbl">已掌握</span>
              </div>
            </div>
            <div class="mastery-legend">
              <button class="legend-item" data-mastery="mastered"><span class="legend-left"><span class="dot mastered"></span>熟练掌握</span><b>${mc.mastered}</b></button>
              <button class="legend-item" data-mastery="familiar"><span class="legend-left"><span class="dot familiar"></span>基本熟悉</span><b>${mc.familiar}</b></button>
              <button class="legend-item" data-mastery="unfamiliar"><span class="legend-left"><span class="dot unfamiliar"></span>尚不熟悉</span><b>${mc.unfamiliar}</b></button>
              <button class="legend-item" data-mastery="unlearned"><span class="legend-left"><span class="dot unlearned"></span>尚未学习</span><b>${mc.unlearned}</b></button>
            </div>
          </div>
          <div class="seg-bar">
            <div class="seg-mastered" style="width:${mc.total ? (mc.mastered / mc.total) * 100 : 0}%"></div>
            <div class="seg-familiar" style="width:${mc.total ? (mc.familiar / mc.total) * 100 : 0}%"></div>
            <div class="seg-unfamiliar" style="width:${mc.total ? (mc.unfamiliar / mc.total) * 100 : 0}%"></div>
          </div>
          <div style="margin-top:10px;display:flex;justify-content:space-between;font-size:12px;color:var(--text-2);">
            <span>四级核心词进度：<b>${ext.coreLearned}/${ext.coreTotal}</b> (${pctCore}%)</span>
            <span>错词：<b>${ext.wrongCount}</b> · 历史正确率：<b>${ext.historicalAcc}</b></span>
          </div>
        </section>

        <!-- 3. 今日待复习任务 -->
        <section class="card">
          <div class="card-header">
            <span class="card-title">今日艾宾浩斯复习</span>
            <span class="card-sub">明日预计 ${futurePlan.tomorrowDue} · 7日内 ${futurePlan.weekDue} 词</span>
          </div>
          <div class="review-stats">
            <div class="rev-stat"><div class="num">${dueList.length}</div><div class="lbl">待复习</div></div>
            <div class="rev-stat"><div class="num">${ds.reviewedWords}</div><div class="lbl">已完成</div></div>
            <div class="rev-stat"><div class="num">${dueList.length}</div><div class="lbl">今日剩余</div></div>
            <div class="rev-stat"><div class="num" style="color:var(--orange)">${overdueCount}</div><div class="lbl">历史逾期</div></div>
          </div>
          <button class="btn-primary" id="btn-start-review" ${dueList.length === 0 ? 'disabled' : ''}>
            ${dueList.length > 0 ? `一键开始今日复习 (${dueList.length} 词)` : '今日复习已全部完成'}
          </button>
        </section>

        <!-- 4. 继续学习当前章节 -->
        <section class="card">
          <div class="card-header">
            <span class="card-title">第 ${String(curCh).padStart(2, '0')} 章 · 拼写训练</span>
            <span class="card-sub">${hasActiveSession ? `进行中 ${STATE.chapterSession.cursor}/${STATE.chapterSession.queue.length}` : '每章 100 词'}</span>
          </div>
          <div class="btn-row">
            <button class="btn-primary" id="btn-resume-chapter">${hasActiveSession ? '继续当前进度' : '开始本章拼写'}</button>
            <button class="btn-secondary" data-nav="chapters">切换章节</button>
          </div>
        </section>

        <!-- 5. 每日学习热力图 -->
        <section class="card">
          <div class="card-header">
            <span class="card-title">近 28 天学习热力图</span>
            <button class="icon-btn" id="btn-toggle-hm" style="height:28px;font-size:11px;">
              ${UI.heatmapMode === 'words' ? '按词数' : '按时长'}
            </button>
          </div>
          <div class="heatmap-grid">${hmCells.join('')}</div>
        </section>
      </main>
      ${renderTabBar()}
    `;
  }

  function renderChapters() {
    const words = allWords();
    const maxCh = Math.max(...words.map((w) => w.chapter || 1));
    const cards = [];
    for (let ch = 1; ch <= maxCh; ch++) {
      const chWords = words.filter((w) => w.chapter === ch);
      if (!chWords.length) continue;
      let m = 0, f = 0, u = 0, nl = 0;
      for (const w of chWords) {
        const st = getWordStatus(w.id);
        if (st === 'mastered') m++;
        else if (st === 'familiar') f++;
        else if (st === 'unfamiliar') u++;
        else nl++;
      }
      const total = chWords.length;
      cards.push(`
        <div class="chapter-card">
          <div class="chapter-top">
            <span class="chapter-name">第 ${String(ch).padStart(2, '0')} 章</span>
            <span class="card-sub">已学 ${m + f}/${total} · 熟练 ${m}</span>
          </div>
          <div class="chapter-meta">
            <span>熟练 ${m}</span>
            <span>熟悉 ${f}</span>
            <span style="color:var(--orange)">不熟 ${u}</span>
            <span>未学 ${nl}</span>
          </div>
          <div class="seg-bar" style="margin: 8px 0 10px;">
            <div class="seg-mastered" style="width:${(m / total) * 100}%"></div>
            <div class="seg-familiar" style="width:${(f / total) * 100}%"></div>
            <div class="seg-unfamiliar" style="width:${(u / total) * 100}%"></div>
          </div>
          <div class="btn-row">
            <button class="btn-primary" style="padding:8px;font-size:13px;" data-start-ch="${ch}" data-ch-mode="all">学习本章</button>
            <button class="btn-secondary" style="padding:8px;font-size:13px;" data-start-ch="${ch}" data-ch-mode="unlearned">只学未学 (${nl})</button>
          </div>
        </div>
      `);
    }

    return `
      ${renderTopBar('四级章节学习 (共' + maxCh + '章)', `<button class="icon-btn" data-mastery="all">全部词表</button>`)}
      <main class="page-content">
        <div class="card" style="padding:12px 14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="card-sub">单次训练目标</span>
            <div style="display:flex;gap:6px;">
              ${[10, 20, 50, 100, 0].map((g) => `
                <button class="pill ${STATE.settings.dailyGoal === g ? 'active' : ''}" data-goal="${g}">${g === 0 ? '不限' : g + '词'}</button>
              `).join('')}
            </div>
          </div>
        </div>
        <div class="chapter-grid">${cards.join('')}</div>
      </main>
      ${renderTabBar()}
    `;
  }

  function renderTrainer() {
    const t = UI.trainer;
    const wordObj = getWord(t.queue[t.cursor]);
    if (!wordObj) return renderHome();
    const target = getSpellTarget(wordObj.word);
    const todaySec = (STATE.dailyStats[todayStr()] || {}).seconds || 0;

    // Build letter boxes including fixed punctuation
    let spellIdx = 0;
    const boxesHtml = wordObj.word.split('').map((ch) => {
      if (!getSpellTarget(ch)) {
        return `<div class="letter-box punct">${escapeHtml(ch)}</div>`;
      }
      const typedChar = t.typed[spellIdx] || '';
      const isActive = spellIdx === t.typed.length && !t.showingAnswer;
      let cls = 'letter-box';
      if (t.feedback && t.feedback.type === 'ok') cls += ' correct';
      else if (t.fullError) cls += ' wrong';
      else if (isActive) cls += ' active';
      else if (typedChar) cls += ' filled';
      spellIdx++;
      return `<div class="${cls}">${escapeHtml(typedChar)}</div>`;
    }).join('');

    const ipaText = STATE.settings.accent === 'uk'
      ? `英 ${wordObj.uk_ipa}`
      : `美 ${wordObj.us_ipa}`;

    const fullMeaningLines = Object.entries(wordObj.full_zh || {}).map(
      ([pos, list]) => `<div><b>${escapeHtml(pos)}</b> ${escapeHtml(Array.isArray(list) ? list.join('；') : list)}</div>`
    ).join('');

    const exampleLines = (wordObj.examples || []).map((ex) => {
      const enHtml = t.showingAnswer
        ? highlightTargetWord(ex.en, wordObj.word)
        : maskTargetWord(ex.en, wordObj.word);
      return `<div style="margin-top:6px;">
        <div>${enHtml} <button class="speak-chip" data-speak="${escapeHtml(ex.en)}" data-rate="1">朗读</button> <button class="speak-chip" data-speak="${escapeHtml(ex.en)}" data-rate="0.75">0.75x</button></div>
        <div class="card-sub">${escapeHtml(ex.zh)}</div>
      </div>`;
    }).join('');

    const row1 = ['q','w','e','r','t','y','u','i','o','p'];
    const row2 = ['a','s','d','f','g','h','j','k','l'];
    const row3 = ['z','x','c','v','b','n','m'];

    return `
      <div class="trainer-wrap">
        <div>
          <header class="trainer-header">
            <button class="icon-btn" id="btn-exit-trainer">← 返回</button>
            <span style="font-size:13px;font-weight:600;">第 ${String(wordObj.chapter || 1).padStart(2, '0')} 章 · ${t.cursor + 1}/${t.queue.length}</span>
            <span class="offline-pill" id="trainer-timer-badge">${formatDurationShort(todaySec)}</span>
          </header>
          <div class="trainer-progress-line">
            <div class="trainer-progress-fill" style="width:${((t.cursor + 1) / t.queue.length) * 100}%"></div>
          </div>
        </div>

        <div class="trainer-stage">
          <div class="word-meaning-card">
            <div class="core-meaning-list">
              ${(wordObj.core_zh || []).map((m) => `<div class="core-meaning-item">${escapeHtml(m)}</div>`).join('')}
            </div>
            <div class="ipa-row">
              <span>${escapeHtml((wordObj.pos || []).join(' / '))}</span>
              <span>${escapeHtml(ipaText)}</span>
              <button class="speak-chip" data-speak="${escapeHtml(wordObj.word)}" data-rate="1">🔊 发音</button>
              <button class="speak-chip" data-speak="${escapeHtml(wordObj.word)}" data-rate="0.75">0.75x</button>
            </div>
          </div>

          <div class="spelling-zone">
            ${t.showingAnswer ? `<div class="answer-reveal" id="red-answer">${escapeHtml(wordObj.word)}</div>` : ''}
            <div class="letter-boxes" id="letter-boxes">${boxesHtml}</div>
            <div class="card-sub">字母长度：${target.length} 个${wordObj.word.length !== target.length ? '（标点自动跳过，重音字母按基础字母输入）' : ''}</div>
            ${t.feedback ? `<div class="feedback-banner ${t.feedback.type}">${escapeHtml(t.feedback.text)}</div>` : ''}
          </div>

          <button class="collapse-toggle" id="btn-toggle-expand">
            ${t.expandedInfo ? '收起完整释义与例句 ▲' : '查看完整释义与例句 ▼'}
          </button>

          ${t.expandedInfo ? `
            <div class="expanded-info">
              <div class="core-section-box">
                <span class="core-section-label">四级核心释义${wordObj.tier ? ' · ' + escapeHtml(wordObj.tier) : ''}</span>
                ${(wordObj.core_zh || []).map((m) => `<div style="font-weight:600;">${escapeHtml(m)}</div>`).join('')}
                ${wordObj.cet4_notes ? `<div style="margin-top:4px;font-size:12px;color:var(--sage-dark);">${escapeHtml(wordObj.cet4_notes)}</div>` : ''}
              </div>
              <div class="extended-section-box">
                <span class="extended-section-label">完整扩展释义（按词性）</span>
                ${fullMeaningLines}
              </div>
              ${wordObj.confusable_words ? `<div class="confusable-box" style="margin-top:8px;"><b>易混淆辨析：</b>${escapeHtml(wordObj.confusable_words.note)}</div>` : ''}
              ${exampleLines}
              <div style="margin-top:8px;">
                <button class="btn-secondary" style="padding:6px;font-size:12px;" data-detail="${wordObj.id}">打开单词详情页</button>
              </div>
            </div>
          ` : ''}
        </div>

        <div class="kbd-dock" id="builtin-keyboard">
          <div class="kbd-row">
            ${row1.map((k) => `<button class="kbd-key" data-key="${k}">${t.shiftOn ? k.toUpperCase() : k}</button>`).join('')}
          </div>
          <div class="kbd-row" style="padding:0 16px;">
            ${row2.map((k) => `<button class="kbd-key" data-key="${k}">${t.shiftOn ? k.toUpperCase() : k}</button>`).join('')}
          </div>
          <div class="kbd-row">
            <button class="kbd-key fn-key ${t.shiftOn ? 'shift-on' : ''}" id="kbd-shift">⇧</button>
            ${row3.map((k) => `<button class="kbd-key" data-key="${k}">${t.shiftOn ? k.toUpperCase() : k}</button>`).join('')}
            <button class="kbd-key fn-key" id="kbd-backspace">⌫</button>
          </div>
          <div class="kbd-forget-row">
            <button class="kbd-forget-btn" id="btn-forget">
              <span>？</span>
              <span>${t.showingAnswer ? '再次点击“忘记了”开始重拼' : '忘记了'}</span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function renderWrongBook() {
    const words = allWords().filter((w) => {
      const p = STATE.progress[w.id];
      const st = getWordStatus(w.id);
      return st === 'unfamiliar' || (p && (p.errors > 0 || p.forgets > 0));
    });
    words.sort((a, b) => (getProgress(b.id).errors + getProgress(b.id).forgets) - (getProgress(a.id).errors + getProgress(a.id).forgets));

    const filtered = UI.chapterFilter === 'all'
      ? words
      : words.filter((w) => String(w.chapter) === String(UI.chapterFilter));

    return `
      ${renderTopBar('错词本与强化', `<button class="icon-btn" id="btn-reinforce-all">一键强化 (${filtered.length})</button>`)}
      <main class="page-content">
        <div class="card" style="padding:12px;">
          <select class="search-input" id="wrong-ch-filter">
            <option value="all">全部章节 (${words.length} 词)</option>
            ${Array.from(new Set(words.map((w) => w.chapter))).sort((a,b)=>a-b).map((ch) =>
              `<option value="${ch}" ${String(UI.chapterFilter) === String(ch) ? 'selected' : ''}>第 ${String(ch).padStart(2,'0')} 章</option>`
            ).join('')}
          </select>
        </div>
        ${filtered.length === 0 ? `<div class="card" style="text-align:center;color:var(--text-2);">暂无错词或不熟悉单词，继续保持！</div>` : ''}
        ${filtered.slice(0, 120).map((w) => {
          const p = getProgress(w.id);
          const st = getWordStatus(w.id);
          const stLabel = st === 'mastered' ? '熟练掌握' : st === 'familiar' ? '基本熟悉' : '尚不熟悉';
          return `
            <div class="word-row" data-detail="${w.id}">
              <div>
                <div style="font-weight:700;font-size:15px;">${escapeHtml(w.word)}</div>
                <div class="card-sub">${escapeHtml((w.core_zh || [])[0] || '')}</div>
                <div class="card-sub">错误 ${p.errors || 0} 次 · 遗忘 ${p.forgets || 0} 次 · ${formatDateTime(p.lastStudiedAt)}</div>
              </div>
              <span class="badge ${st}">${stLabel}</span>
            </div>
          `;
        }).join('')}
      </main>
      ${renderTabBar()}
    `;
  }

  function renderMasteryList() {
    const q = UI.searchQuery.trim().toLowerCase();
    const words = allWords().filter((w) => {
      if (UI.masteryFilter !== 'all' && getWordStatus(w.id) !== UI.masteryFilter) return false;
      if (q && !w.word.toLowerCase().includes(q) && !(w.core_zh || []).join('').includes(q)) return false;
      return true;
    });

    return `
      ${renderTopBar('四级词库与掌握清单', `<button class="icon-btn" data-nav="home">返回</button>`)}
      <main class="page-content">
        <input class="search-input" id="mastery-search" placeholder="搜索英文单词或中文释义…" value="${escapeHtml(UI.searchQuery)}" />
        <div class="filter-pills">
          ${[
            ['all', '全部'],
            ['mastered', '熟练掌握'],
            ['familiar', '基本熟悉'],
            ['unfamiliar', '尚不熟悉'],
            ['unlearned', '尚未学习']
          ].map(([k, lbl]) => `<button class="pill ${UI.masteryFilter === k ? 'active' : ''}" data-mastery="${k}">${lbl}</button>`).join('')}
        </div>
        <div class="card-sub">匹配 ${words.length} 个单词（展示前 100 条）</div>
        ${words.slice(0, 100).map((w) => {
          const st = getWordStatus(w.id);
          const lbl = st === 'mastered' ? '熟练掌握' : st === 'familiar' ? '基本熟悉' : st === 'unfamiliar' ? '尚不熟悉' : '尚未学习';
          return `
            <div class="word-row" data-detail="${w.id}">
              <div>
                <div style="font-weight:700;font-size:15px;">${escapeHtml(w.word)} <span class="card-sub">${escapeHtml(w.us_ipa)}</span></div>
                <div class="card-sub">${escapeHtml((w.core_zh || [])[0] || '')}</div>
              </div>
              <span class="badge ${st}">${lbl}</span>
            </div>
          `;
        }).join('')}
      </main>
      ${renderTabBar()}
    `;
  }

  function renderWordDetail() {
    const w = getWord(UI.detailWordId);
    if (!w) return renderHome();
    const p = getProgress(w.id);
    const st = getWordStatus(w.id);
    const lbl = st === 'mastered' ? '熟练掌握' : st === 'familiar' ? '基本熟悉' : st === 'unfamiliar' ? '尚不熟悉' : '尚未学习';

    return `
      ${renderTopBar('单词详情', `<button class="icon-btn" data-nav="chapters">返回</button>`)}
      <main class="page-content">
        <section class="card">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;">
            <div>
              <h2 style="margin:0 0 6px;font-size:26px;">${escapeHtml(w.word)}</h2>
              <div class="card-sub">英 ${escapeHtml(w.uk_ipa)} · 美 ${escapeHtml(w.us_ipa)}</div>
            </div>
            <span class="badge ${st}">${lbl}</span>
          </div>
          <div style="display:flex;gap:8px;margin-top:12px;">
            <button class="speak-chip" data-speak="${escapeHtml(w.word)}" data-rate="1">🔊 正常朗读</button>
            <button class="speak-chip" data-speak="${escapeHtml(w.word)}" data-rate="0.75">🐢 0.75x 慢速</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">
            ${(w.tags || []).map((tg) => `<span class="badge unlearned">${escapeHtml(tg)}</span>`).join('')}
          </div>
        </section>

        <section class="card">
          <div class="core-section-box" style="margin-bottom:0;">
            <span class="core-section-label">四级核心释义（优先记忆）${w.tier ? ' · ' + escapeHtml(w.tier) : ''}</span>
            ${(w.core_zh || []).map((m) => `<div style="margin-bottom:4px;font-weight:600;font-size:15px;">${escapeHtml(m)}</div>`).join('')}
            ${w.cet4_notes ? `<div style="margin-top:6px;font-size:13px;color:var(--sage-dark);">${escapeHtml(w.cet4_notes)}</div>` : ''}
          </div>
        </section>

        <section class="card">
          <div class="extended-section-box">
            <span class="extended-section-label">完整扩展释义（按词性分类）</span>
            ${Object.entries(w.full_zh || {}).map(([pos, defs]) => `
              <div style="margin-bottom:6px;font-size:14px;"><b>${escapeHtml(pos)}</b> ${escapeHtml(Array.isArray(defs) ? defs.join('；') : defs)}</div>
            `).join('')}
          </div>
        </section>

        ${w.inflections && Object.keys(w.inflections).length ? `
          <section class="card">
            <div class="card-title" style="margin-bottom:8px;">词形变化</div>
            <div class="inflection-chips">
              ${Object.entries(w.inflections).map(([k, v]) => `<span class="inflection-chip"><b>${escapeHtml(k)}：</b>${escapeHtml(v)}</span>`).join('')}
            </div>
          </section>
        ` : ''}

        ${w.confusable_words ? `
          <section class="card">
            <div class="card-title" style="margin-bottom:8px;">常见易混淆词辨析</div>
            <div class="confusable-box">${escapeHtml(w.confusable_words.note)}</div>
          </section>
        ` : ''}

        <section class="card">
          <div class="card-title" style="margin-bottom:8px;">常用搭配</div>
          ${(w.collocations || []).map((c) => `
            <div style="display:flex;justify-content:space-between;font-size:13px;padding:4px 0;border-bottom:1px solid var(--border);">
              <b>${escapeHtml(c.en)}</b>
              <span class="card-sub">${escapeHtml(c.zh)}</span>
            </div>
          `).join('')}
        </section>

        <section class="card">
          <div class="card-title" style="margin-bottom:8px;">英文例句</div>
          ${(w.examples || []).map((ex) => `
            <div style="margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--border);">
              <div style="font-size:14px;line-height:1.5;">${highlightTargetWord(ex.en, w.word)}</div>
              <div class="card-sub" style="margin:4px 0;">${escapeHtml(ex.zh)}</div>
              <button class="speak-chip" data-speak="${escapeHtml(ex.en)}" data-rate="1">🔊 朗读例句</button>
              <button class="speak-chip" data-speak="${escapeHtml(ex.en)}" data-rate="0.75">0.75x</button>
            </div>
          `).join('')}
        </section>

        <section class="card">
          <div class="card-title" style="margin-bottom:8px;">学习与复习记录</div>
          <div class="card-sub" style="line-height:1.7;">
            复习等级：Lv.${p.level || 0}<br/>
            独立拼对：${p.independentCorrect || 0} 次 · 错误：${p.errors || 0} 次 · 遗忘：${p.forgets || 0} 次<br/>
            上次学习：${formatDateTime(p.lastStudiedAt)}<br/>
            下次复习：${formatDateTime(p.nextReviewAt)}<br/>
            数据来源：${escapeHtml(w.source)} (${escapeHtml(w.verification_status)})
          </div>
          <div class="btn-row" style="margin-top:12px;">
            <button class="btn-secondary" id="btn-toggle-unfamiliar">${p.unfamiliarFlag ? '取消不熟悉标记' : '标记为不熟悉'}</button>
            <button class="btn-primary" id="btn-train-single">加入强化训练</button>
          </div>
        </section>
      </main>
      ${renderTabBar()}
    `;
  }

  function renderStats() {
    const entries = Object.entries(STATE.dailyStats).sort((a, b) => a[0].localeCompare(b[0]));
    const totalSec = entries.reduce((s, [, v]) => s + (v.seconds || 0), 0);
    const activeDays = entries.filter(([, v]) => v.seconds > 0).length;
    const avgSec = activeDays ? Math.round(totalSec / activeDays) : 0;

    // Last 7 days bar chart
    const bars = [];
    let maxMins = 1;
    const days7 = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const k = todayStr(d.getTime());
      const mins = Math.round(((STATE.dailyStats[k] || {}).seconds || 0) / 60);
      if (mins > maxMins) maxMins = mins;
      days7.push({ label: k.slice(5), mins });
    }
    days7.forEach((b) => {
      const h = Math.round((b.mins / maxMins) * 80);
      bars.push(`
        <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:4px;">
          <span class="card-sub" style="font-size:10px;">${b.mins}m</span>
          <div style="width:100%;max-width:24px;height:80px;display:flex;align-items:flex-end;background:var(--surface-2);border-radius:4px;overflow:hidden;">
            <div style="width:100%;height:${h}px;background:var(--sage);border-radius:4px;"></div>
          </div>
          <span class="card-sub" style="font-size:10px;">${b.label}</span>
        </div>
      `);
    });

    const ext = computeExtendedStats();
    const fp = getFutureReviewPlan();
    const days30 = [];
    let max30 = 1;
    for (let i = 29; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const k = todayStr(d.getTime());
      const st = STATE.dailyStats[k] || { seconds: 0, newWords: 0, reviewedWords: 0 };
      const cnt = st.newWords + st.reviewedWords;
      if (cnt > max30) max30 = cnt;
      days30.push({ k, cnt, mins: Math.round((st.seconds || 0) / 60) });
    }
    const bars30 = days30.map((b) => {
      const h = b.cnt > 0 ? Math.max(6, Math.round((b.cnt / max30) * 56)) : 2;
      return `<div class="trend-30-bar" style="height:${h}px;opacity:${b.cnt > 0 ? 0.9 : 0.25}" title="${b.k}: ${b.cnt}词 / ${b.mins}分钟"></div>`;
    }).join('');

    return `
      ${renderTopBar('学习数据统计')}
      <main class="page-content">
        <section class="card">
          <div class="time-hero">
            <div class="time-box">
              <div class="time-label">累计学习时长</div>
              <div class="time-value">${formatDurationTotal(totalSec)}</div>
            </div>
            <div class="time-box">
              <div class="time-label">连续学习 / 日均</div>
              <div class="time-value">${ext.streakDays} 天 · ${formatDurationShort(avgSec)}</div>
            </div>
          </div>
          <div class="mini-metrics">
            <div class="mini-metric"><div class="val">${ext.historicalAcc}</div><div class="lbl">历史正确率</div></div>
            <div class="mini-metric"><div class="val">${ext.coreLearned}/${ext.coreTotal}</div><div class="lbl">核心词已学</div></div>
            <div class="mini-metric"><div class="val">${fp.tomorrowDue} / ${fp.weekDue}</div><div class="lbl">明日/7日待复</div></div>
          </div>
        </section>
        <section class="card">
          <div class="card-header"><span class="card-title">近 7 天每日学习时长</span></div>
          <div style="display:flex;gap:8px;align-items:flex-end;padding-top:8px;">${bars.join('')}</div>
        </section>
        <section class="card">
          <div class="card-header"><span class="card-title">近 30 天学习词数趋势</span><span class="card-sub">每日新学+复习</span></div>
          <div class="trend-30-bars">${bars30}</div>
        </section>
      </main>
      ${renderTabBar()}
    `;
  }

  function renderSettings() {
    const s = STATE.settings;
    return `
      ${renderTopBar('设置与数据管理')}
      <main class="page-content">
        <section class="card">
          <div class="card-title" style="margin-bottom:12px;">外观与发音设置</div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
            <span>深色模式</span>
            <button class="icon-btn" id="btn-toggle-theme">${s.theme === 'dark' ? '已开启深色' : '浅色模式'}</button>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
            <span>发音口音</span>
            <button class="icon-btn" id="btn-toggle-accent">${s.accent === 'uk' ? '英式 (UK)' : '美式 (US)'}</button>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <span>键盘按键音效</span>
            <button class="icon-btn" id="btn-toggle-sound">${s.soundEnabled ? '已开启' : '已静音'}</button>
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="card-sub">音效音量 (${Math.round(s.soundVolume * 100)}%)</span>
            <input type="range" id="range-volume" min="0" max="1" step="0.05" value="${s.soundVolume}" style="flex:1;" />
          </div>
        </section>

        <section class="card">
          <div class="card-title" style="margin-bottom:8px;">数据备份与恢复（本地持久化）</div>
          <p class="card-sub" style="margin:0 0 12px;line-height:1.5;">
            所有学习记录、错词本与时长默认保存在本地 IndexedDB。请注意：清除浏览器网站数据或卸载主屏幕 PWA 可能导致记录丢失，建议定期导出备份。
          </p>
          <div class="btn-row">
            <button class="btn-primary" id="btn-export-backup">导出完整备份</button>
            <label class="btn-secondary" style="cursor:pointer;">
              导入备份恢复
              <input type="file" id="input-restore-backup" accept=".json" style="display:none;" />
            </label>
          </div>
        </section>

        <section class="card">
          <div class="card-title" style="margin-bottom:8px;">自定义词库导入 (TXT / CSV / JSON)</div>
          <label class="btn-secondary" style="cursor:pointer;">
            选择自定义词库文件
            <input type="file" id="input-custom-lexicon" accept=".txt,.csv,.json" style="display:none;" />
          </label>
          ${UI.importPreview ? `
            <div style="margin-top:10px;padding:10px;background:var(--surface-2);border-radius:8px;font-size:12px;">
              <div>文件：${escapeHtml(UI.importPreview.filename)} · 有效 ${UI.importPreview.parsed.length} 词 · 错误 ${UI.importPreview.errors.length} 处</div>
              ${UI.importPreview.errors.slice(0,3).map(e => `<div style="color:var(--red);">${escapeHtml(e)}</div>`).join('')}
              <button class="btn-primary" style="margin-top:8px;padding:8px;" id="btn-confirm-import">确认导入词库</button>
            </div>
          ` : ''}
        </section>

        <section class="card">
          <div class="card-title" style="margin-bottom:6px;">词库版本与关于</div>
          <div class="card-sub" style="line-height:1.6;">
            预装词库：《全国大学英语四、六级考试大纲（2016年修订版）》完整四级词表（${LEXICON.length} 词，自动划分 65 章）<br/>
            词库版本：${escapeHtml(STATE.lexiconVersion)} · 完全离线可用
          </div>
        </section>
      </main>
      ${renderTabBar()}
    `;
  }

  function render() {
    const root = document.getElementById('app');
    if (!root) return;
    root.className = UI.page === 'trainer' ? 'app-shell in-trainer' : 'app-shell';

    if (UI.page === 'home') root.innerHTML = renderHome();
    else if (UI.page === 'chapters') root.innerHTML = renderChapters();
    else if (UI.page === 'trainer') root.innerHTML = renderTrainer();
    else if (UI.page === 'wrongbook') root.innerHTML = renderWrongBook();
    else if (UI.page === 'stats') root.innerHTML = renderStats();
    else if (UI.page === 'settings') root.innerHTML = renderSettings();
    else if (UI.page === 'mastery') root.innerHTML = renderMasteryList();
    else if (UI.page === 'detail') root.innerHTML = renderWordDetail();

    bindEvents();
    renderToastOnly();
  }

  function bindEvents() {
    document.querySelectorAll('[data-nav]').forEach((el) => {
      el.addEventListener('click', () => {
        UI.page = el.getAttribute('data-nav');
        render();
      });
    });

    document.querySelectorAll('[data-mastery]').forEach((el) => {
      el.addEventListener('click', () => {
        UI.masteryFilter = el.getAttribute('data-mastery');
        UI.page = 'mastery';
        render();
      });
    });

    document.querySelectorAll('[data-detail]').forEach((el) => {
      el.addEventListener('click', () => {
        UI.detailWordId = el.getAttribute('data-detail');
        UI.page = 'detail';
        render();
      });
    });

    document.querySelectorAll('[data-speak]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        speakText(el.getAttribute('data-speak'), parseFloat(el.getAttribute('data-rate') || '1'));
      });
    });

    const btnReview = document.getElementById('btn-start-review');
    if (btnReview) btnReview.addEventListener('click', startTodayReview);

    const btnResume = document.getElementById('btn-resume-chapter');
    if (btnResume) btnResume.addEventListener('click', resumeChapterSession);

    const btnHm = document.getElementById('btn-toggle-hm');
    if (btnHm) btnHm.addEventListener('click', () => {
      UI.heatmapMode = UI.heatmapMode === 'words' ? 'minutes' : 'words';
      render();
    });

    document.querySelectorAll('[data-start-ch]').forEach((el) => {
      el.addEventListener('click', () => {
        startChapterTraining(parseInt(el.getAttribute('data-start-ch'), 10), el.getAttribute('data-ch-mode'));
      });
    });

    document.querySelectorAll('[data-goal]').forEach((el) => {
      el.addEventListener('click', () => {
        STATE.settings.dailyGoal = parseInt(el.getAttribute('data-goal'), 10);
        saveState();
        render();
      });
    });

    // Trainer controls
    const btnExit = document.getElementById('btn-exit-trainer');
    if (btnExit) btnExit.addEventListener('click', () => { UI.page = 'home'; render(); });

    const btnExpand = document.getElementById('btn-toggle-expand');
    if (btnExpand) btnExpand.addEventListener('click', () => {
      UI.trainer.expandedInfo = !UI.trainer.expandedInfo;
      render();
    });

    document.querySelectorAll('[data-key]').forEach((el) => {
      el.addEventListener('click', () => handleKeyInput(el.getAttribute('data-key')));
    });

    const kShift = document.getElementById('kbd-shift');
    if (kShift) kShift.addEventListener('click', () => {
      initAudio();
      playKeyClick();
      UI.trainer.shiftOn = !UI.trainer.shiftOn;
      render();
    });

    const kBack = document.getElementById('kbd-backspace');
    if (kBack) kBack.addEventListener('click', handleBackspace);

    const btnForget = document.getElementById('btn-forget');
    if (btnForget) btnForget.addEventListener('click', handleForget);

    // Wrongbook
    const wFilter = document.getElementById('wrong-ch-filter');
    if (wFilter) wFilter.addEventListener('change', (e) => { UI.chapterFilter = e.target.value; render(); });

    const btnReinforceAll = document.getElementById('btn-reinforce-all');
    if (btnReinforceAll) btnReinforceAll.addEventListener('click', startReinforceAll);

    // Mastery search
    const mSearch = document.getElementById('mastery-search');
    if (mSearch) {
      mSearch.addEventListener('input', (e) => {
        UI.searchQuery = e.target.value;
        render();
        const inp = document.getElementById('mastery-search');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      });
    }

    // Detail page actions
    const btnUnf = document.getElementById('btn-toggle-unfamiliar');
    if (btnUnf) btnUnf.addEventListener('click', () => {
      const p = getProgress(UI.detailWordId);
      p.unfamiliarFlag = !p.unfamiliarFlag;
      if (p.unfamiliarFlag) enqueueReinforce(UI.detailWordId, false);
      STATE.progress[UI.detailWordId] = p;
      saveState();
      render();
    });

    const btnTrainSingle = document.getElementById('btn-train-single');
    if (btnTrainSingle) btnTrainSingle.addEventListener('click', () => {
      enqueueReinforce(UI.detailWordId, false);
      saveState();
      launchTrainer('reinforce', [UI.detailWordId], 0);
    });

    // Settings
    const btnTheme = document.getElementById('btn-toggle-theme');
    if (btnTheme) btnTheme.addEventListener('click', () => {
      STATE.settings.theme = STATE.settings.theme === 'dark' ? 'light' : 'dark';
      applyTheme();
      saveState();
      render();
    });

    const btnAccent = document.getElementById('btn-toggle-accent');
    if (btnAccent) btnAccent.addEventListener('click', () => {
      STATE.settings.accent = STATE.settings.accent === 'uk' ? 'us' : 'uk';
      saveState();
      render();
    });

    const btnSound = document.getElementById('btn-toggle-sound');
    if (btnSound) btnSound.addEventListener('click', () => {
      STATE.settings.soundEnabled = !STATE.settings.soundEnabled;
      if (STATE.settings.soundEnabled) playKeyClick();
      saveState();
      render();
    });

    const rngVol = document.getElementById('range-volume');
    if (rngVol) rngVol.addEventListener('input', (e) => {
      STATE.settings.soundVolume = parseFloat(e.target.value);
      saveState();
    });

    const btnExport = document.getElementById('btn-export-backup');
    if (btnExport) btnExport.addEventListener('click', exportBackup);

    const inpRestore = document.getElementById('input-restore-backup');
    if (inpRestore) inpRestore.addEventListener('change', (e) => {
      if (e.target.files[0]) handleRestoreFile(e.target.files[0]);
    });

    const inpImport = document.getElementById('input-custom-lexicon');
    if (inpImport) inpImport.addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => parseCustomImport(f.name, r.result);
      r.readAsText(f);
    });

    const btnConfirmImp = document.getElementById('btn-confirm-import');
    if (btnConfirmImp && UI.importPreview) btnConfirmImp.addEventListener('click', () => {
      const existing = new Set(allWords().map(w => w.word.toLowerCase()));
      const fresh = UI.importPreview.parsed.filter(w => { const k = w.word.toLowerCase(); if (existing.has(k)) return false; existing.add(k); return true; });
      STATE.customWords = (STATE.customWords || []).concat(fresh);
      const cnt = fresh.length;
      UI.importPreview = null;
      saveState(true);
      showToast(`已导入 ${cnt} 个自定义词条`);
      render();
    });
  }

  // Bootstrap
  async function boot() {
    try {
      if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }
      await loadState();
      if (window.__EMBEDDED_LEXICON__) {
        LEXICON = window.__EMBEDDED_LEXICON__;
      } else {
        const res = await fetch('./data/cet4_lexicon.json');
        LEXICON = await res.json();
      }
      LEXICON.forEach((w) => LEX_MAP.set(w.id, w));
      render();
    } catch (err) {
      const root = document.getElementById('app');
      if (root) root.innerHTML = `<div style="padding:32px;color:#C84B4B;">词库加载失败：${escapeHtml(err.message)}</div>`;
    }
  }

  // Expose minimal test hooks on window for automated E2E verification
  window.__WORDLOOP__ = {
    getState: () => STATE,
    getUI: () => UI,
    getWordStatus,
    computeMasteryCounts,
    computeExtendedStats,
    getDueReviewWords,
    getFutureReviewPlan,
    longestCorrectPrefix,
    validateBackupPayload,
    parseCsvLine,
    migrateState,
    saveState
  };

  boot();
})();
