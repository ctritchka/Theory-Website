const stageContent = document.querySelector("#stage-content");
const progress = document.querySelector("#progress");
const status = document.querySelector("#status");
const pieceTitle = document.querySelector("#piece-title");
const pieceComposer = document.querySelector("#piece-composer");
const phaseProgress = document.querySelector("#phase-progress");
const homeButton = document.querySelector("#home-button");
const wordmarkHome = document.querySelector("#wordmark-home");

const MAX_WRONG_BEFORE_REVEAL = 3;
const HINT_LEVELS = 2;
const CHORD_MAX_MS = 3200;
const ADVANCE_PAUSE_MS = 250;
const SESSION_STATE_KEY = "harmony-practice-progress";
const participantId = new URLSearchParams(window.location.search).get("p") || "anon";

let sectionIndex = 0;
let pieceIndex = 0;
let stage = "introduction";
let introIndex = 0;
let introRevealed = false;
let eventIndex = 0;
let wrongAnswers = 0;
let usedHint = false;
let activeHintLevel = 0;
let answers = [];
let firstTryCorrect = [];
let masteryStates = [];
let wrongSelections = [];
let answerRevealed = false;
let activeAudio;
let listenAudio;
let listenPosition = 0;
let listenDuration = 0;
let listenPlaybackRate = 1;
let savedProgress;
let autoplayReview = false;
let answerAdvanceTimer;
let completionVisible = false;
let audioVolume = 0.75;
let curriculumComplete = false;
let replays = 0;
let audioUnavailable = false;
let audioUnavailableLogged = false;
let pendingChordAdvance;
let pendingAudioRetry;
let audioUnlocked = false;
const preloadedAudio = new Map();
const boundListenAudio = new WeakSet();
const interactionLog = [];

function assetUrl(path) {
  return `assets/${path.split("/").map(encodeURIComponent).join("/")}`;
}

function createBreadcrumbSeparator() {
  const separator = document.createElement("span");
  separator.className = "breadcrumb-separator";
  separator.setAttribute("aria-hidden", "true");
  separator.textContent = "/";
  return separator;
}

function goToSectionIntroduction() {
  if (stage === "introduction") return;
  stopActiveAudio();
  introIndex = 0;
  introRevealed = false;
  resetPiece();
  setStage("introduction");
}

function goToPiecePreview() {
  if (stage === "piece-preview") return;
  stopActiveAudio();
  resetPiece();
  setStage("piece-preview");
}

function stopActiveAudio() {
  if (!activeAudio) return;
  activeAudio.pause();
  activeAudio.currentTime = 0;
  activeAudio = undefined;
}

function currentSection() {
  return SECTIONS[sectionIndex];
}

function currentPiece() {
  return currentSection().pieces[pieceIndex];
}

function logInteraction(eventName, details = {}) {
  const piece = currentPiece();
  const event = piece.events[Math.min(eventIndex, piece.events.length - 1)];
  interactionLog.push({
    timestamp: new Date().toISOString(),
    participant: participantId,
    piece: piece.title,
    measure: event?.measure ?? null,
    event: eventName,
    chosen: details.chosen ?? null,
    correct: details.correct ?? null,
    wrongCount: wrongAnswers,
    hintLevel: activeHintLevel,
    hintSource: details.hintSource ?? null,
    replays,
    lang: getLanguage()
  });
}

function translatedError(key, vars) {
  const error = new Error(t(key, vars));
  error.translationKey = key;
  error.translationVars = vars;
  return error;
}

function downloadInteractionLog() {
  const date = new Date().toISOString().slice(0, 10);
  const safeParticipant = participantId.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "anon";
  const blob = new Blob([JSON.stringify(interactionLog, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeParticipant}-${date}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function setStatus(key, vars = {}) {
  if (audioUnavailable) localize(status, "audio.notice");
  else if (key) localize(status, key, vars);
  else {
    status.textContent = "";
    delete status.dataset.i18n;
    delete status.dataset.i18nTextVars;
  }
  status.classList.toggle("audio-unavailable-notice", audioUnavailable);
}

function setAudioUnavailable() {
  audioUnavailable = true;
  if (!audioUnavailableLogged) {
    audioUnavailableLogged = true;
    logInteraction("audio_unavailable");
  }
  setStatus("audio.unavailable");
  const event = stage === "measures" ? currentPiece().events[eventIndex] : undefined;
  if (event && !isInteractive(event)) render();
  else syncAudioUnavailableUI();
  if (pendingChordAdvance) finishChordAnswerAdvance(1200);
}

function clearAudioUnavailable() {
  const wasUnavailable = audioUnavailable;
  audioUnavailable = false;
  setStatus("");
  if (wasUnavailable) render();
}

function handleAudioPlaybackError(error, retryPlayback) {
  if (error.name === "NotAllowedError") {
    pendingAudioRetry = retryPlayback;
    localize(status, "audio.enable");
    status.classList.toggle("audio-unavailable-notice", audioUnavailable);
  } else {
    setAudioUnavailable();
  }
}

function unlockAudioOnGesture() {
  if (!audioUnlocked) {
    audioUnlocked = true;
    preloadedAudio.forEach((audio) => audio.load());
  }
  if (pendingAudioRetry) {
    const retryPlayback = pendingAudioRetry;
    pendingAudioRetry = undefined;
    retryPlayback();
  }
}

function cancelPendingChordAdvance() {
  if (!pendingChordAdvance) return;
  window.clearTimeout(pendingChordAdvance.maxTimer);
  window.clearInterval(pendingChordAdvance.fadeTimer);
  pendingChordAdvance.audio.volume = pendingChordAdvance.originalVolume;
  pendingChordAdvance = undefined;
}

function finishChordAnswerAdvance(delay) {
  if (!pendingChordAdvance) return;
  cancelPendingChordAdvance();
  window.clearTimeout(answerAdvanceTimer);
  answerAdvanceTimer = window.setTimeout(() => {
    if (stage === "measures") advanceMeasure();
  }, delay);
}

function scheduleChordAnswerAdvance(audio) {
  if (!audio || audioUnavailable) {
    answerAdvanceTimer = window.setTimeout(() => {
      if (stage === "measures") advanceMeasure();
    }, 1200);
    return;
  }
  pendingChordAdvance = { audio, originalVolume: audio.volume, maxTimer: undefined, fadeTimer: undefined, triggered: false };
  audio.addEventListener("ended", () => finishChordAnswerAdvance(ADVANCE_PAUSE_MS), { once: true });
  const startMaximumDuration = () => {
    if (pendingChordAdvance?.audio !== audio || pendingChordAdvance.maxTimer !== undefined) return;
    pendingChordAdvance.maxTimer = window.setTimeout(() => {
      const advance = pendingChordAdvance;
      if (advance?.audio !== audio || advance.triggered) return;
      advance.triggered = true;
      if (audio.ended || audio.paused) {
        finishChordAnswerAdvance(ADVANCE_PAUSE_MS);
        return;
      }
      const startedAt = performance.now();
      advance.fadeTimer = window.setInterval(() => {
        if (pendingChordAdvance !== advance) return;
        const elapsed = performance.now() - startedAt;
        audio.volume = advance.originalVolume * Math.max(0, 1 - elapsed / 150);
        if (elapsed >= 150) {
          window.clearInterval(advance.fadeTimer);
          audio.pause();
          audio.volume = advance.originalVolume;
          finishChordAnswerAdvance(ADVANCE_PAUSE_MS);
        }
      }, 15);
    }, CHORD_MAX_MS);
  };
  audio.addEventListener("playing", startMaximumDuration, { once: true });
  if (!audio.paused && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) startMaximumDuration();
}

function playAudio(path, label, onEnded, startAt = 0, playbackRate = 1, onTimeUpdate) {
  setStatus("");
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.currentTime = 0;
  }

  let audio = preloadedAudio.get(path);
  if (!audio) {
    audio = new Audio();
    audio.preload = "auto";
    audio.src = assetUrl(path);
    audio.load();
  }
  preloadedAudio.delete(path);
  audio.currentTime = startAt;
  audio.volume = audioVolume;
  audio.playbackRate = playbackRate;
  activeAudio = audio;
  audio.addEventListener("error", () => {
    if (activeAudio === audio) setAudioUnavailable();
  }, { once: true });
  if (onTimeUpdate) audio.addEventListener("timeupdate", onTimeUpdate);
  audio.addEventListener("ended", () => {
    if (activeAudio === audio) {
      if (path === currentPiece().fullAudio) preloadAudio(path);
      if (onEnded) onEnded();
    }
  }, { once: true });
  const attemptPlayback = () => {
    audio.play().then(() => {
      if (pendingAudioRetry === attemptPlayback) pendingAudioRetry = undefined;
      clearAudioUnavailable();
    }).catch((error) => handleAudioPlaybackError(error, attemptPlayback));
  };
  attemptPlayback();
  return audio;
}

function syncAudioUnavailableUI() {
  if (!audioUnavailable) return;
  if (stage === "piece-preview") {
    const note = stageContent.querySelector(".listening-mode p");
    if (note) localize(note, "listen.noteUnavailable");
  }
  if (stage === "measures") {
    const prompt = stageContent.querySelector(".question-prompt");
    if (prompt) localize(prompt, "practice.prompt.fit");
    stageContent.querySelectorAll(".piece-controls .icon-button, .hear-chosen-button").forEach((button) => {
      button.disabled = true;
      localize(button, "audio.unavailable", {}, "aria");
      if (button.classList.contains("hear-chosen-button")) localize(button, "audio.unavailable");
      const label = button.querySelector(".button-label");
      if (label) localize(label, "audio.unavailable");
      const hintLabel = button.querySelector(".hint-label");
      if (hintLabel) localize(hintLabel, "audio.unavailable");
    });
    const hintMessage = stageContent.querySelector(".hint-message");
    if (hintMessage && activeHintLevel > 0) {
      const chord = currentPiece().events[eventIndex];
      localize(hintMessage, activeHintLevel === 1 ? "hint.rootShown" : "hint.chordShown",
        activeHintLevel === 1 ? { note: CHORDS[chord.chord].note } : {});
    }
    const feedback = stageContent.querySelector("#answer-feedback");
    if (feedback && (wrongAnswers > 0 || answerRevealed)) {
      localize(feedback, wrongAnswerFeedbackKey());
    }
  }
  const listenButton = stageContent.querySelector(".listen-player .icon-button");
  if (listenButton) {
    listenButton.disabled = true;
    localize(listenButton, "audio.unavailable", {}, "aria");
    listenButton.querySelector(".playback-icon").textContent = "";
    localize(listenButton.querySelector(".listen-play-label"), "audio.unavailable");
  }
}

function createProgressSnapshot() {
  return {
    sectionIndex,
    pieceIndex,
    stage,
    introIndex,
    introRevealed,
    eventIndex,
    wrongAnswers,
    usedHint,
    activeHintLevel,
    answers,
    firstTryCorrect,
    masteryStates,
    wrongSelections,
    answerRevealed,
    audioVolume,
    curriculumComplete,
    completionVisible,
    listenPosition: listenAudio?.currentTime ?? listenPosition,
    listenDuration: listenAudio && Number.isFinite(listenAudio.duration) ? listenAudio.duration : listenDuration
  };
}

function saveProgress() {
  if (stage === "home") return;
  savedProgress = createProgressSnapshot();
  try {
    sessionStorage.setItem(SESSION_STATE_KEY, JSON.stringify(savedProgress));
  } catch (error) {
    setStatus("error.save", { message: error.message });
  }
}

function restoreProgress(snapshot) {
  sectionIndex = snapshot.sectionIndex;
  pieceIndex = snapshot.pieceIndex;
  stage = snapshot.stage;
  introIndex = snapshot.introIndex;
  introRevealed = snapshot.introRevealed;
  eventIndex = snapshot.eventIndex;
  wrongAnswers = snapshot.wrongAnswers;
  usedHint = snapshot.usedHint;
  activeHintLevel = snapshot.activeHintLevel;
  answers = snapshot.answers;
  firstTryCorrect = snapshot.firstTryCorrect;
  masteryStates = snapshot.masteryStates;
  wrongSelections = snapshot.wrongSelections;
  answerRevealed = snapshot.answerRevealed;
  audioVolume = snapshot.audioVolume;
  curriculumComplete = snapshot.curriculumComplete;
  completionVisible = snapshot.completionVisible;
  listenPosition = snapshot.listenPosition;
  if (listenAudio) listenAudio.currentTime = listenPosition;
  listenDuration = snapshot.listenDuration;
  activeAudio = undefined;
}

function loadSavedProgress() {
  let serialized;
  try {
    serialized = sessionStorage.getItem(SESSION_STATE_KEY);
  } catch (error) {
    setStatus("error.read", { message: error.message });
    return;
  }
  if (!serialized) return;
  try {
    const snapshot = JSON.parse(serialized);
    const valid = snapshot
      && Number.isInteger(snapshot.sectionIndex)
      && snapshot.sectionIndex >= 0
      && snapshot.sectionIndex < SECTIONS.length
      && Number.isInteger(snapshot.pieceIndex)
      && snapshot.pieceIndex >= 0
      && snapshot.pieceIndex < SECTIONS[snapshot.sectionIndex].pieces.length
      && ["introduction", "piece-preview", "measures", "piece-review"].includes(snapshot.stage)
      && Array.isArray(snapshot.answers)
      && Array.isArray(snapshot.firstTryCorrect)
      && Array.isArray(snapshot.masteryStates)
      && Array.isArray(snapshot.wrongSelections)
      && Number.isFinite(snapshot.listenPosition)
      && Number.isFinite(snapshot.listenDuration)
      && Number.isFinite(snapshot.audioVolume);
    if (!valid) throw new Error(t("error.unsupportedProgress"));
    savedProgress = snapshot;
    restoreProgress(snapshot);
  } catch (error) {
    setStatus("error.restore", { message: error.message });
  }
}

function clearSavedProgress() {
  savedProgress = undefined;
  try {
    sessionStorage.removeItem(SESSION_STATE_KEY);
  } catch (error) {
    setStatus("error.clear", { message: error.message });
  }
}

function bindListenAudio(audio) {
  if (boundListenAudio.has(audio)) return;
  boundListenAudio.add(audio);
  ["loadedmetadata", "durationchange", "timeupdate", "play", "pause", "ended"].forEach((eventName) => {
    audio.addEventListener(eventName, refreshListenPlayer);
  });
  audio.addEventListener("timeupdate", () => {
    const second = Math.floor(audio.currentTime);
    if (second === Number(audio.dataset.savedSecond)) return;
    audio.dataset.savedSecond = String(second);
    listenPosition = audio.currentTime;
    saveProgress();
  });
}

function preloadAudio(path) {
  if (window.location.protocol === "file:" || preloadedAudio.has(path)) return;
  const audio = new Audio();
  audio.preload = "auto";
  audio.src = assetUrl(path);
  audio.load();
  preloadedAudio.set(path, audio);
}

function image(path, altKey, className = "score", vars = {}) {
  const element = document.createElement("img");
  element.className = className;
  element.src = assetUrl(path);
  if (altKey) localize(element, altKey, vars, "alt");
  else element.alt = "";
  element.addEventListener("error", () => {
    setStatus("error.image", { path });
  }, { once: true });
  return element;
}

function resetPiece() {
  window.clearTimeout(answerAdvanceTimer);
  cancelPendingChordAdvance();
  if (listenAudio) {
    listenAudio.pause();
    if (activeAudio === listenAudio) activeAudio = undefined;
    listenAudio = undefined;
  }
  listenPosition = 0;
  listenDuration = 0;
  eventIndex = 0;
  wrongAnswers = 0;
  usedHint = false;
  activeHintLevel = 0;
  replays = 0;
  answers = [];
  firstTryCorrect = [];
  masteryStates = [];
  wrongSelections = [];
  answerRevealed = false;
  completionVisible = false;
}

function setStage(nextStage) {
  window.clearTimeout(answerAdvanceTimer);
  if (stage !== nextStage) cancelPendingChordAdvance();
  stage = nextStage;
  setStatus("");
  render();
}

function renderProgress() {
  const piece = currentPiece();
  const atPiece = !["home", "introduction"].includes(stage);
  stageContent.classList.toggle("is-practice", stage === "measures");
  if (stage === "home") localize(pieceTitle, "app.title");
  else {
    pieceTitle.textContent = stage === "introduction" ? "" : piece.workTitle;
    delete pieceTitle.dataset.i18n;
  }
  pieceTitle.hidden = stage === "introduction";
  pieceComposer.textContent = stage === "home" || stage === "introduction" ? "" : piece.composer;
  progress.replaceChildren();
  if (stage !== "home") {
    const sectionButton = makeButton("", goToSectionIntroduction, "breadcrumb-button");
    localize(sectionButton, `breadcrumb.section${sectionIndex + 1}`);
    progress.append(sectionButton);
    if (stage === "introduction") {
      progress.append(createBreadcrumbSeparator());
      const introduction = document.createElement("span");
      localize(introduction, "breadcrumb.introduction");
      progress.append(introduction);
    } else {
      progress.append(createBreadcrumbSeparator());
      const pieceButton = makeButton("", goToPiecePreview, "breadcrumb-button");
      localize(pieceButton, pieceIndex === 0 ? "breadcrumb.pieceOneOfTwo" : "breadcrumb.pieceTwoOfTwo");
      progress.append(pieceButton);
      progress.append(createBreadcrumbSeparator());
      const current = document.createElement("span");
      localize(current, stage === "piece-preview"
        ? "breadcrumb.listen"
        : stage === "measures" ? "breadcrumb.practice" : "breadcrumb.review");
      progress.append(current);
    }
  }
  homeButton.hidden = stage === "home";
  homeButton.classList.add("quiet-button");
  phaseProgress.replaceChildren();
  phaseProgress.hidden = !atPiece;
  if (atPiece) {
    const currentStep = stage === "piece-preview" ? 0 : stage === "measures" ? 1 : 2;
    const steps = document.createElement("ol");
    steps.className = "lesson-steps";
    ["step.listen", "step.practice", "step.review"].forEach((key, index) => {
      const step = document.createElement("li");
      step.className = `lesson-step${index === currentStep ? " is-current" : ""}${index < currentStep ? " is-complete" : ""}${index > currentStep ? " is-upcoming" : ""}`;
      if (index === currentStep) step.setAttribute("aria-current", "step");
      const number = document.createElement("span");
      number.className = "lesson-step-number";
      number.setAttribute("aria-hidden", "true");
      number.textContent = index < currentStep ? "✓" : String(index + 1);
      const name = document.createElement("span");
      name.className = "lesson-step-label";
      localize(name, key);
      step.append(number, name);
      steps.append(step);
    });
    phaseProgress.append(steps);
  }
}

function renderHome() {
  const heading = document.createElement("h2");
  localize(heading, curriculumComplete ? "home.heading.complete" : "home.heading.choose");
  const choices = document.createElement("div");
  choices.className = "section-choices";
  SECTIONS.forEach((_, index) => {
    const choice = document.createElement("div");
    choice.className = "section-choice";
    choice.append(makeButton("home.section", () => {
      curriculumComplete = false;
      clearSavedProgress();
      sectionIndex = index;
      pieceIndex = 0;
      introIndex = 0;
      introRevealed = false;
      resetPiece();
      setStage("introduction");
    }, "", {
      n: index + 1,
      title: {
        key: `section.${index + 1}.title`,
        vars: {
          tonic: { key: "music.tonic" },
          dominant: { key: "music.dominant" },
          subdominant: { key: "music.subdominant" },
          supertonic: { key: "music.supertonic" },
          mediant: { key: "music.mediant" },
          submediant: { key: "music.submediant" },
          leadingTone: { key: "music.leadingTone" }
        }
      }
    }));
    if (index === 0) {
      const marker = document.createElement("span");
      marker.className = "start-here-marker";
      localize(marker, "home.startHere");
      choice.append(marker);
    }
    choices.append(choice);
  });
  const guidance = document.createElement("p");
  guidance.className = "home-guidance";
  localize(guidance, "home.guidance");
  if (savedProgress) {
    const resume = makeButton("home.resume", () => {
      const snapshot = savedProgress;
      if (!snapshot) return;
      restoreProgress(snapshot);
      render();
    }, "resume-progress");
    stageContent.replaceChildren(heading, guidance, resume, choices);
    return;
  }
  if (curriculumComplete) {
    const message = document.createElement("p");
    localize(message, "home.completed");
    const restart = makeButton("home.restart", () => {
      curriculumComplete = false;
      clearSavedProgress();
      sectionIndex = 0;
      pieceIndex = 0;
      introIndex = 0;
      introRevealed = false;
      resetPiece();
      setStage("introduction");
    }, "primary-action");
    stageContent.replaceChildren(heading, guidance, message, restart, choices);
    return;
  }
  stageContent.replaceChildren(heading, guidance, choices);
}

function makeButton(key, onClick, className = "", vars = {}) {
  const button = document.createElement("button");
  button.type = "button";
  if (key) localize(button, key, vars);
  if (className) button.className = className;
  button.addEventListener("click", onClick);
  return button;
}

function createKeyHint(key) {
  const hint = document.createElement("kbd");
  hint.className = "key-hint";
  hint.setAttribute("aria-hidden", "true");
  hint.textContent = key;
  return hint;
}

function handleKeyboardShortcuts(event) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
  if (event.shiftKey && event.key.toLowerCase() === "l") {
    event.preventDefault();
    downloadInteractionLog();
    return;
  }
  if (event.target instanceof HTMLElement
    && event.target.closest("input, textarea, select, [contenteditable='true']")) return;

  if (stage !== "measures") return;
  if (/^[1-9]$/.test(event.key)) {
    const answerButton = stageContent.querySelector(`[data-key-number="${event.key}"]:not(:disabled)`);
    if (answerButton) {
      event.preventDefault();
      answerButton.click();
    }
    return;
  }
  if (event.key.toLowerCase() === "h") {
    const hintButton = stageContent.querySelector(".hint-button:not(:disabled)");
    if (hintButton) {
      event.preventDefault();
      hintButton.click();
    }
    return;
  }
  if (event.key.toLowerCase() === "r") {
    const replayButton = stageContent.querySelector('[data-key-shortcut="r"]:not(:disabled)');
    if (replayButton) {
      event.preventDefault();
      replayButton.click();
    }
  }
}

function renderChordIntroduction() {
  const section = currentSection();
  const numeral = section.newChords[introIndex];
  const chord = CHORDS[numeral];
  const intro = document.createElement("section");
  intro.className = `chord-intro${introRevealed ? " is-revealed" : ""}`;
  const words = document.createElement("div");
  words.className = "intro-atmosphere";
  words.setAttribute("aria-hidden", "true");
  const concepts = {
    I: ["home", "base", "stable", "resolution"],
    V: ["tension", "pull", "expectation", "return"],
    IV: ["movement", "support", "preparation", "away"],
    ii: ["preparation", "movement", "direction", "support"],
    iii: ["color", "connection", "warmth", "movement"],
    vi: ["reflection", "warmth", "contrast", "color"],
    "vii°": ["tension", "instability", "pull", "resolution"]
  };
  concepts[numeral].forEach((word, index) => {
    const concept = document.createElement("span");
    concept.className = `atmosphere-word word-${index + 1}`;
    localize(concept, `concept.${word}`);
    words.append(concept);
  });

  const shapeButton = makeButton("", () => {
    if (introRevealed) return;
    introRevealed = true;
    intro.classList.add("is-revealed");
    renderChordVisual(chord, intro.querySelector(".intro-chord-visual"));
    intro.querySelector(".intro-next").hidden = false;
    playAudio(chord.audio, `${chord.label} chord`);
    saveProgress();
  }, "intro-shape-button");
  localize(shapeButton, "intro.reveal", { chord: { key: chordFunctionKey(chord) } }, "aria");
  shapeButton.append(image(`shapes/${chord.shape}`, "intro.shapeAlt", "intro-shape", {
    chord: { key: chordFunctionKey(chord) }
  }));
  const clickCue = document.createElement("span");
  clickCue.className = "intro-click-cue";
  localize(clickCue, "intro.clickExplore");
  shapeButton.append(clickCue);

  const visual = document.createElement("div");
  visual.className = "intro-chord-visual";
  const label = document.createElement("p");
  label.className = "intro-chord-label";
  label.textContent = chord.label;
  const reveal = document.createElement("div");
  reveal.className = "intro-reveal";
  reveal.append(visual, label);
  const layout = document.createElement("div");
  layout.className = "intro-layout";
  layout.append(shapeButton, reveal);

  const next = makeButton("intro.next", () => {
    if (!introRevealed) return;
    if (introIndex + 1 < section.newChords.length) {
      introIndex += 1;
      introRevealed = false;
      renderChordIntroduction();
      return;
    }
    resetPiece();
    setStage("piece-preview");
  }, "intro-next primary-action");
  next.hidden = !introRevealed;
  intro.append(words, layout, next);
  stageContent.replaceChildren(intro);
  preloadAudio(currentPiece().fullAudio);
  playAudio(`audio/notes/${chord.note}.mp3`, `${chord.note} root note`);
  saveProgress();
}

function returnToHome() {
  logInteraction("exit");
  if (activeAudio && activeAudio === listenAudio) listenPosition = activeAudio.currentTime;
  stopActiveAudio();
  saveProgress();
  setStage("home");
}

function shapeImage(numeral, altKey = "", vars = {}) {
  return image(`shapes/${CHORDS[numeral].shape}`, altKey, "shape-image", vars);
}

function appendChordOverlays(tileScore, answers) {
  tileScore.querySelectorAll(".chord-overlay").forEach((overlay) => overlay.remove());
  answers.forEach((answer) => {
    const overlay = document.createElement("span");
    overlay.className = "chord-overlay";
    overlay.setAttribute("aria-hidden", "true");
    overlay.append(shapeImage(answer));
    tileScore.append(overlay);
  });
}

function chordFunctionKey(chord) {
  const functionName = chord.function === "Subtonic" ? "Leading-tone" : chord.function;
  const keys = {
    Tonic: "music.tonic",
    Dominant: "music.dominant",
    Subdominant: "music.subdominant",
    Supertonic: "music.supertonic",
    Mediant: "music.mediant",
    Submediant: "music.submediant",
    "Leading-tone": "music.leadingTone"
  };
  return keys[functionName];
}

function renderChoiceButtons(chords) {
  const choices = document.createElement("div");
  choices.className = "choice-grid";
  const numeralOrder = ["I", "ii", "iii", "IV", "V", "vi", "vii°"];
  numeralOrder.filter((numeral) => chords.includes(numeral)).forEach((numeral, index) => {
    const chord = CHORDS[numeral];
    const button = makeButton("", () => {}, "choice-button");
    button.dataset.answer = numeral;
    button.dataset.keyNumber = String(index + 1);
    button.setAttribute("aria-keyshortcuts", String(index + 1));
    localize(button, "practice.chooseChord", { chord: chord.label }, "aria");
    if (wrongSelections[eventIndex]?.includes(numeral)) {
      button.disabled = true;
      button.classList.add("is-wrong");
      localize(button, "practice.notThisOne", {}, "title");
    }
    const art = document.createElement("span");
    art.className = "choice-art";
    art.append(shapeImage(numeral, "intro.shapeAlt", {
      chord: { key: chordFunctionKey(chord) }
    }));
    const label = document.createElement("span");
    label.className = "choice-function";
    localize(label, chordFunctionKey(chord));
    const numeralLabel = document.createElement("span");
    numeralLabel.className = "choice-numeral";
    numeralLabel.textContent = chord.label;
    button.append(art, numeralLabel, label);
    button.append(createKeyHint(String(index + 1)));
    if (wrongSelections[eventIndex]?.includes(numeral)) {
      const wrongLabel = document.createElement("span");
      wrongLabel.className = "wrong-choice-label";
      localize(wrongLabel, "practice.notThisOne");
      button.append(wrongLabel);
      localize(button, "practice.chordAria", { chord: chord.label }, "aria");
    }
    choices.append(button);
  });
  return choices;
}

function renderPiecePreview() {
  const piece = currentPiece();
  const listeningMode = document.createElement("section");
  listeningMode.className = "listening-mode";
  const heading = document.createElement("h2");
  localize(heading, "listen.heading");
  const note = document.createElement("p");
  localize(note, audioUnavailable ? "listen.noteUnavailable" : "listen.note");
  listeningMode.append(heading, note);
  const score = image(piece.fullScore, "score.fullAlt", "score full-score", { piece: piece.title });
  const controls = document.createElement("div");
  controls.className = "piece-controls listening-controls";
  controls.append(renderListenPlayer(piece), renderSpeedControl(), renderVolumeControl());
  const continueButton = makeButton("listen.continue", beginMeasures, "primary-action continue-practice");
  stageContent.replaceChildren(listeningMode, controls, score);
  stageContent.append(continueButton);
}

function renderListenPlayer(piece) {
  const player = document.createElement("div");
  player.className = "listen-player";
  const playButton = makeIconButton("▶", "audio.playExcerpt", toggleListenPlayback);
  const playLabel = document.createElement("span");
  playLabel.className = "listen-play-label";
  localize(playLabel, "audio.playExcerpt");
  playButton.lastChild.replaceWith(playLabel);
  const progress = document.createElement("progress");
  progress.className = "listen-progress";
  progress.max = String(listenDuration || 1);
  progress.value = String(listenPosition);
  localize(progress, "audio.progress", {}, "aria");
  const time = document.createElement("span");
  time.className = "listen-time";
  const update = () => updateListenPlayer(playButton, progress, time);
  player.append(playButton, progress, time);
  player.dataset.audioPath = piece.fullAudio;
  if (listenAudio) {
    bindListenAudio(listenAudio);
  }
  if (audioUnavailable) playButton.disabled = true;
  update();
  return player;
}

function renderSpeedControl() {
  const container = document.createElement("label");
  container.className = "speed-control";
  const label = document.createElement("span");
  localize(label, "audio.speed");
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "0.5";
  slider.max = "1.5";
  slider.step = "0.05";
  slider.value = String(listenPlaybackRate);
  localize(slider, "audio.speedLabel", {}, "aria");
  slider.addEventListener("input", () => {
    listenPlaybackRate = Number(slider.value);
    if (listenAudio) listenAudio.playbackRate = listenPlaybackRate;
  });
  container.append(label, slider);
  return container;
}

function toggleListenPlayback() {
  if (audioUnavailable) return;
  const player = stageContent.querySelector(".listen-player");
  if (!player) return;
  let audio = listenAudio;
  if (!audio) {
    audio = playAudio(player.dataset.audioPath, `${currentPiece().title} full piece`, undefined, listenPosition, listenPlaybackRate);
    if (!audio) return;
    listenAudio = audio;
    bindListenAudio(audio);
  } else if (!audio.paused && !audio.ended) {
    audio.pause();
    listenPosition = audio.currentTime;
    saveProgress();
    refreshListenPlayer();
    return;
  } else {
    if (audio.ended) audio.currentTime = 0;
    if (activeAudio && activeAudio !== audio) activeAudio.pause();
    activeAudio = audio;
    const attemptPlayback = () => audio.play()
      .then(clearAudioUnavailable)
      .catch((error) => handleAudioPlaybackError(error, attemptPlayback));
    attemptPlayback();
  }
  refreshListenPlayer();
}

function updateListenPlayer(button, progress, time) {
  const audio = listenAudio;
  if (audio && Number.isFinite(audio.duration)) listenDuration = audio.duration;
  const duration = listenDuration;
  const position = audio ? audio.currentTime : listenPosition;
  progress.max = String(duration || 1);
  progress.value = String(Math.min(position, duration || position));
  const playing = Boolean(audio && !audio.paused && !audio.ended);
  const labelKey = audioUnavailable
    ? "audio.unavailable"
    : playing ? "audio.pauseExcerpt" : audio?.ended ? "audio.replayExcerpt" : "audio.playExcerpt";
  button.disabled = audioUnavailable;
  localize(button, labelKey, {}, "aria");
  button.querySelector(".playback-icon").textContent = audioUnavailable ? "" : playing ? "Ⅱ" : "▶";
  localize(button.querySelector(".listen-play-label"), labelKey);
  time.textContent = `${formatPlaybackTime(position)} / ${duration ? formatPlaybackTime(duration) : "--:--"}`;
}

function refreshListenPlayer() {
  const player = stageContent.querySelector(".listen-player");
  if (!player) return;
  updateListenPlayer(
    player.querySelector(".icon-button"),
    player.querySelector(".listen-progress"),
    player.querySelector(".listen-time")
  );
}

function formatPlaybackTime(seconds) {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

function renderPieceControls() {
  const controls = document.createElement("div");
  controls.className = "piece-controls";
  if (stage === "measures") {
    const replayButton = makeIconButton("▶", "audio.playMeasure", replayCurrentMeasure);
    replayButton.dataset.keyShortcut = "r";
    replayButton.setAttribute("aria-keyshortcuts", "R");
    replayButton.append(createKeyHint("R"));
    controls.append(replayButton);
    controls.append(makeIconButton("♪", "audio.playTonic", () => {
      playAudio(CHORDS.I.audio, "Tonic chord");
    }));
    controls.lastElementChild.classList.add("secondary-control");
  } else if (stage === "piece-review") {
    controls.append(makeIconButton("↻", "audio.replay", () => {
      replays += 1;
      logInteraction("replay");
      completionVisible = false;
      renderPieceReview();
      playAudio(currentPiece().fullAudio, `${currentPiece().title} with answers`, finishPiece, 0, 1, updateReviewScroll);
    }));
  }
  controls.append(renderVolumeControl());
  if (audioUnavailable && stage !== "piece-preview") {
    controls.querySelectorAll(".icon-button").forEach((button) => {
      button.disabled = true;
      localize(button, "audio.unavailable", {}, "aria");
      localize(button.querySelector(".button-label"), "audio.unavailable");
    });
  }
  return controls;
}

function updateReviewScroll() {
  const sequence = stageContent.querySelector(".review-sequence");
  const audio = activeAudio;
  if (!sequence || !audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  const availableScroll = sequence.scrollWidth - sequence.clientWidth;
  if (availableScroll <= 0) return;
  sequence.scrollLeft = Math.min(availableScroll, Math.max(0,
    (audio.currentTime / audio.duration) * availableScroll));
}

function makeIconButton(icon, key, onClick) {
  const button = makeButton("", onClick, "icon-button");
  if (key === "audio.playMeasure") button.classList.add("play-measure-button");
  if (key === "audio.replay") button.classList.add("replay-excerpt-button");
  const iconElement = document.createElement("span");
  iconElement.className = "playback-icon";
  iconElement.setAttribute("aria-hidden", "true");
  iconElement.textContent = icon;
  const label = document.createElement("span");
  label.className = "button-label";
  localize(label, key);
  button.prepend(iconElement, label);
  localize(button, key, {}, "aria");
  return button;
}

function renderVolumeControl() {
  const container = document.createElement("label");
  container.className = "volume-control";
  const label = document.createElement("span");
  localize(label, "audio.volume");
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "0";
  slider.max = "1";
  slider.step = "0.05";
  slider.value = String(audioVolume);
  localize(slider, "audio.volumeLabel", {}, "aria");
  slider.addEventListener("input", () => {
    audioVolume = Number(slider.value);
    if (activeAudio) activeAudio.volume = audioVolume;
  });
  container.append(label, slider);
  return container;
}

function beginMeasures() {
  if (stage !== "piece-preview") return;
  if (listenAudio) {
    listenAudio.pause();
    listenAudio = undefined;
  }
  listenPosition = 0;
  resetPiece();
  setStage("measures");
  playCurrentMeasure();
}

function replayCurrentMeasure() {
  replays += 1;
  logInteraction("replay");
  playCurrentMeasure();
}

function playCurrentMeasure() {
  const event = currentPiece().events[eventIndex];
  const onEnded = isInteractive(event) ? undefined : advanceMeasure;
  playAudio(`${currentPiece().audioFolder}${event.audio}`, `${currentPiece().title}, ${event.measure}`, onEnded);
}

function isInteractive(event) {
  return currentPiece().interactiveChords.includes(event.chord);
}

function measureScorePath(event) {
  const piece = currentPiece();
  return `${piece.scoreFolder}${event.measure}.svg`;
}

function renderScoreSequence() {
  const piece = currentPiece();
  const sequence = document.createElement("div");
  sequence.className = "score-sequence";
  const groupedEvents = [];
  piece.events.forEach((event, index) => {
    let group = groupedEvents.find((candidate) => candidate.measure === event.measure);
    if (!group) {
      group = { measure: event.measure, indices: [], event };
      groupedEvents.push(group);
    }
    group.indices.push(index);
  });
  groupedEvents.forEach((group, groupIndex) => {
    const { event, indices } = group;
    const item = document.createElement("div");
    const isCurrent = indices.includes(eventIndex);
    if (isCurrent) item.tabIndex = -1;
    const answered = indices.map((answerIndex) => {
      const groupedEvent = piece.events[answerIndex];
      return answers[answerIndex] || (!isInteractive(groupedEvent) ? groupedEvent.chord : "");
    }).filter(Boolean);
    const isComplete = answered.length === indices.length;
    item.className = `measure-tile${isCurrent ? " is-active" : " is-muted"}${isComplete ? " is-complete is-done" : ""}`;
    item.dataset.measureId = event.measure;
    item.dataset.measureIndex = String(groupIndex + 1);
    item.setAttribute("role", "group");
    const measureState = isCurrent ? "measure.yourTurn" : isComplete ? "measure.complete" : "measure.upNext";
    localize(item, "measure.aria", {
      n: groupIndex + 1,
      total: groupedEvents.length,
      state: { key: measureState }
    }, "aria");
    const label = document.createElement("span");
    label.className = "measure-label";
    localize(label, "measure.label", { n: groupIndex + 1, total: groupedEvents.length });
    const tileScore = document.createElement("div");
    tileScore.className = "tile-score";
    let scorePath = measureScorePath(event);
    if (isCurrent && activeHintLevel > 0) {
      const hintType = activeHintLevel === 1 ? "root note" : "chord note";
      scorePath = `scores/${hintType} highlight/Section ${sectionIndex + 1}/${piece.title}/${event.measure}.svg`;
    }
    const score = image(
      scorePath,
      isCurrent && activeHintLevel ? "measure.scoreHintAlt" : "measure.scoreAlt",
      "score",
      { piece: piece.title, measure: event.measure, n: activeHintLevel }
    );
    if (isCurrent && activeHintLevel === HINT_LEVELS) score.classList.add("has-chord-note-halos");
    if (isCurrent && activeHintLevel > 0) {
      score.addEventListener("error", () => {
        score.src = assetUrl(measureScorePath(event));
        localize(score, "measure.scoreHintWarningAlt", { piece: piece.title, measure: event.measure }, "alt");
        const tile = score.closest(".measure-tile");
        if (!tile.querySelector(".hint-warning")) {
          const warning = document.createElement("span");
          warning.className = "hint-warning";
          localize(warning, "measure.hintWarning");
          tile.append(warning);
        }
        setStatus("feedback.hintUnavailable", { measure: event.measure });
      }, { once: true });
    }
    tileScore.append(score);
    appendChordOverlays(tileScore, answered);
    item.append(label, tileScore);
    const tileStatus = document.createElement("span");
    tileStatus.className = `tile-result${isCurrent ? " is-live" : ""}`;
    if (isComplete) {
      const measureMastery = [...new Set(indices.map((answerIndex) => masteryStates[answerIndex]).filter(Boolean))];
      if (measureMastery.length) {
        measureMastery.forEach((mastery) => tileStatus.append(createMasteryBadge(mastery)));
      } else {
        localize(tileStatus, "measure.given");
      }
    } else {
      localize(tileStatus, isCurrent ? "measure.yourTurnLabel" : "measure.upNextLabel");
    }
    item.append(tileStatus);
    sequence.append(item);
  });
  return sequence;
}

function renderMeasures() {
  const piece = currentPiece();
  const event = piece.events[eventIndex];
  const sequence = renderScoreSequence();
  const controls = renderPieceControls();
  const current = document.createElement("section");
  current.className = "current-measure";
  let popupPanel;

  if (!isInteractive(event)) {
    const given = document.createElement("p");
    given.className = "given-answer";
    localize(given, "intro.chordLabel", {
      chord: { key: chordFunctionKey(CHORDS[event.chord]) },
      numeral: CHORDS[event.chord].label
    });
    current.append(given);
    if (audioUnavailable) current.append(makeButton("practice.givenContinue", advanceMeasure, "primary-action"));
  } else {
    const prompt = document.createElement("p");
    prompt.className = "question-prompt";
    prompt.tabIndex = -1;
    localize(prompt, audioUnavailable ? "practice.prompt.fit" : "practice.prompt.hear");
    const introducedChords = new Set(SECTIONS.slice(0, sectionIndex + 1).flatMap((section) => section.numerals));
    const choices = renderChoiceButtons([...introducedChords]);
    const hintControls = document.createElement("div");
    hintControls.className = "hint-controls";
    const hintButton = makeButton("", () => {
      if (activeHintLevel < HINT_LEVELS) showHint(activeHintLevel + 1, "user");
    }, "hint-button");
    hintButton.dataset.keyShortcut = "h";
    hintButton.setAttribute("aria-keyshortcuts", "H");
    hintButton.append(createKeyHint("H"));
    const hintIcon = document.createElement("span");
    hintIcon.className = "hint-icon";
    hintIcon.setAttribute("aria-hidden", "true");
    hintIcon.textContent = "?";
    const hintLabel = document.createElement("span");
    hintLabel.className = "hint-label";
    const hintDots = document.createElement("span");
    hintDots.className = "hint-dots";
    hintDots.setAttribute("aria-hidden", "true");
    for (let level = 1; level <= HINT_LEVELS; level += 1) {
      const dot = document.createElement("span");
      dot.className = "hint-dot";
      dot.dataset.level = String(level);
      hintDots.append(dot);
    }
    hintButton.append(hintIcon, hintLabel, hintDots);
    hintControls.append(hintButton);
    const hintMessage = document.createElement("p");
    hintMessage.className = "hint-message";
    hintMessage.setAttribute("aria-live", "polite");
    hintControls.append(hintMessage);
    updateHintControl(hintButton);
    current.append(prompt, choices, hintControls);
    const feedback = document.createElement("p");
    feedback.id = "answer-feedback";
    feedback.className = "answer-feedback";
    feedback.setAttribute("aria-live", "polite");
    const hearChosenButton = makeButton("practice.hearChosen", () => {
      const selectedChord = CHORDS[stageContent.dataset.lastWrongChoice];
      if (selectedChord?.audio) playAudio(selectedChord.audio, `${selectedChord.label} chord`);
    }, "text-action hear-chosen-button");
    hearChosenButton.hidden = true;
    const revealFeedback = document.createElement("p");
    revealFeedback.className = "reveal-feedback";
    revealFeedback.setAttribute("aria-live", "polite");
    const continueButton = makeButton("practice.continue", advanceMeasure, "primary-action reveal-continue");
    continueButton.hidden = true;
    const feedbackRow = document.createElement("div");
    feedbackRow.className = "feedback-row";
    const feedbackActions = document.createElement("div");
    feedbackActions.className = "feedback-actions";
    feedbackActions.append(hearChosenButton, continueButton);
    feedbackRow.append(feedback, revealFeedback, feedbackActions);
    current.append(feedbackRow);
    popupPanel = document.createElement("div");
    popupPanel.className = "chord-popup-panel";
    popupPanel.hidden = true;
    current.append(popupPanel);
    current.querySelectorAll("[data-answer]").forEach((button) => {
      button.addEventListener("click", () => checkAnswer(button.dataset.answer, event, stageContent));
    });
  }

  stageContent.replaceChildren(controls, current, sequence);
  if (isInteractive(event)) {
    const activeTile = sequence.querySelector(".measure-tile.is-active");
    const prompt = current.querySelector(".question-prompt");
    const choices = current.querySelector(".choice-grid");
    const hintControls = current.querySelector(".hint-controls");
    if (activeTile) activeTile.append(prompt, choices, hintControls, popupPanel);
    restoreMeasureFeedback(current, event);
  }
  updateHintControl(stageContent.querySelector(".hint-button"));
  centerActiveMeasure(sequence);
}

function restoreMeasureFeedback(current, event) {
  const hintMessage = stageContent.querySelector(".hint-message");
  const popupPanel = stageContent.querySelector(".chord-popup-panel");
  if (activeHintLevel > 0) {
    const message = hintInstruction(event);
    localize(hintMessage, message.key, message.vars);
    if (activeHintLevel >= 2) showChordPopup(CHORDS[event.chord], popupPanel);
  }

  const wrongChoices = wrongSelections[eventIndex] || [];
  const lastWrongChoice = wrongChoices[wrongChoices.length - 1];
  const feedback = current.querySelector("#answer-feedback");
  const hearButton = current.querySelector(".hear-chosen-button");
  const continueButton = current.querySelector(".reveal-continue");
  const revealFeedback = current.querySelector(".reveal-feedback");

  if (lastWrongChoice) {
    stageContent.dataset.lastWrongChoice = lastWrongChoice;
    localize(feedback, wrongAnswerFeedbackKey());
    if (CHORDS[lastWrongChoice]?.audio) {
      hearButton.hidden = false;
      localize(hearButton, "practice.hearChosenAria", {
        chord: CHORDS[lastWrongChoice].label
      }, "aria");
    }
  }

  if (answerRevealed) {
    localize(feedback, wrongAnswerFeedbackKey());
    localize(revealFeedback, "feedback.revealed", { chord: CHORDS[event.chord].label });
    continueButton.hidden = false;
    stageContent.querySelectorAll("[data-answer], .hint-button, .hear-chosen-button").forEach((button) => {
      button.disabled = true;
    });
  } else if (answers[eventIndex]) {
    localize(feedback, "feedback.correct", { chord: CHORDS[event.chord].label });
    continueButton.hidden = false;
    stageContent.querySelectorAll("[data-answer], .hint-button").forEach((button) => {
      button.disabled = true;
    });
  }
}

function updateHintControl(button) {
  if (!button) return;
  const label = button.querySelector(".hint-label");
  const noMoreHints = activeHintLevel >= HINT_LEVELS || answerRevealed || Boolean(answers[eventIndex]);
  const nextLabel = noMoreHints
    ? "hint.noMore"
    : activeHintLevel === 0 ? "hint.showRoot" : "hint.showChordNotes";
  localize(label, nextLabel);
  button.disabled = noMoreHints;
  localize(button, nextLabel, {}, "aria");
  button.querySelectorAll(".hint-dot").forEach((dot) => {
    dot.classList.toggle("is-used", Number(dot.dataset.level) <= activeHintLevel);
  });
}

function showHint(hintLevel, source) {
  const piece = currentPiece();
  const event = piece.events[eventIndex];
  usedHint = true;
  activeHintLevel = Math.max(activeHintLevel, Math.min(hintLevel, HINT_LEVELS));
  logInteraction("hint", { hintSource: source });
  console.info("Practice hint shown", { source, level: activeHintLevel, measure: event.measure });
  renderScoreSequenceForCurrent();
  const hintButton = stageContent.querySelector(".hint-button");
  updateHintControl(hintButton);
  const hintControls = stageContent.querySelector(".hint-controls");
  const hintMessage = stageContent.querySelector(".hint-message");
  const message = hintInstruction(event);
  localize(hintMessage, message.key, message.vars);
  if (source === "auto") {
    hintControls.classList.remove("is-pulsing");
    void hintControls.offsetWidth;
    hintControls.classList.add("is-pulsing");
    window.setTimeout(() => hintControls.classList.remove("is-pulsing"), 700);
  }

  if (activeHintLevel >= 2) {
    showChordPopup(CHORDS[event.chord], stageContent.querySelector(".chord-popup-panel"));
    if (!audioUnavailable) playAudio(CHORDS[event.chord].audio, `${CHORDS[event.chord].label} chord`);
  } else {
    const popupPanel = stageContent.querySelector(".chord-popup-panel");
    popupPanel.replaceChildren();
    popupPanel.hidden = true;
    if (!audioUnavailable) playAudio(`audio/notes/${CHORDS[event.chord].note}.mp3`, `${CHORDS[event.chord].note} root note`);
  }
  if (wrongAnswers > 0 && activeHintLevel >= HINT_LEVELS && !hasRemainingWrongChoices()) {
    revealAnswer(event, stageContent.querySelector(".current-measure"), false);
  }
}

function hintInstruction(event) {
  if (activeHintLevel === 1) {
    return audioUnavailable
      ? { key: "hint.rootShown", vars: { note: CHORDS[event.chord].note } }
      : { key: "hint.rootListen" };
  }
  return audioUnavailable ? { key: "hint.chordShown" } : { key: "hint.chordListen" };
}

function wrongAnswerFeedbackKey() {
  return audioUnavailable ? "feedback.wrong" : "feedback.wrongListen";
}

function showChordPopup(chord, panel) {
  panel.replaceChildren();
  panel.hidden = false;
  const heading = document.createElement("p");
  localize(heading, "hint.popupHeading");
  const frame = document.createElement("div");
  frame.className = "hint-popup-frame";
  const popup = image(chord.popup, "hint.popupAlt", "hint-popup", { chord: chord.label });
  frame.append(popup);
  panel.append(heading, frame);
}

function createMasteryBadge(mastery) {
  const badge = document.createElement("span");
  badge.className = `mastery-badge is-${mastery}`;
  const label = document.createElement("span");
  label.className = "mastery-label";
  localize(label, `mastery.${mastery}`);
  localize(badge, "mastery.aria", { level: { key: `mastery.${mastery}` } }, "aria");
  const icon = document.createElement("span");
  icon.className = "mastery-icon";
  icon.setAttribute("aria-hidden", "true");
  badge.append(icon, label);
  return badge;
}

function masteryBadgesFor(indices, className = "tile-result") {
  const status = document.createElement("span");
  status.className = className;
  const levels = [...new Set(indices.map((index) => masteryStates[index]).filter(Boolean))];
  if (!levels.length) {
    localize(status, "measure.given");
    return status;
  }
  levels.forEach((level) => status.append(createMasteryBadge(level)));
  return status;
}

function hasRemainingWrongChoices() {
  const event = currentPiece().events[eventIndex];
  return [...stageContent.querySelectorAll("[data-answer]")].some((button) =>
    button.dataset.answer !== event.chord && !button.disabled
  );
}

function renderChordVisual(chord, container) {
  container.replaceChildren(image(chord.popup, "hint.popupAlt", "intro-chord-image", {
    chord: chord.label
  }));
}

function checkAnswer(selected, event, container) {
  const feedback = container.querySelector("#answer-feedback");
  if (selected === event.chord) {
    logInteraction("answer", { chosen: selected, correct: true });
    answers[eventIndex] = event.chord;
    firstTryCorrect[eventIndex] = wrongAnswers === 0 && !usedHint;
    masteryStates[eventIndex] = activeHintLevel >= HINT_LEVELS
      ? "supported"
      : usedHint
        ? "guided"
        : "solid";
    localize(feedback, "feedback.correct", { chord: CHORDS[event.chord].label });
    const answerButtons = container.querySelectorAll("[data-answer]");
    answerButtons.forEach((button) => {
      button.disabled = true;
    });
    container.querySelectorAll(".piece-controls .icon-button").forEach((button) => {
      button.disabled = true;
    });
    container.querySelectorAll(".hint-button").forEach((button) => {
      button.disabled = true;
      updateHintControl(button);
    });
    container.querySelector(".hear-chosen-button").hidden = true;
    container.querySelector(".hint-message").textContent = "";
    delete container.querySelector(".hint-message").dataset.i18n;
    delete container.querySelector(".hint-message").dataset.i18nTextVars;
    const hintPanel = stageContent.querySelector(".chord-popup-panel");
    if (hintPanel) hintPanel.hidden = true;
    setStatus("");
    renderScoreSequenceForCurrent();
    stopActiveAudio();
    window.clearTimeout(answerAdvanceTimer);
    scheduleChordAnswerAdvance();
    return;
  }

  wrongAnswers += 1;
  logInteraction("answer", { chosen: selected, correct: false });
  if (!wrongSelections[eventIndex]) wrongSelections[eventIndex] = [];
  wrongSelections[eventIndex].push(selected);
  const selectedButton = [...container.querySelectorAll("[data-answer]")].find((button) => button.dataset.answer === selected);
  if (selectedButton) {
    selectedButton.disabled = true;
    selectedButton.classList.add("is-wrong");
    localize(selectedButton, "practice.chordAria", { chord: CHORDS[selected].label }, "aria");
    localize(selectedButton, "practice.notThisOne", {}, "title");
    const wrongLabel = document.createElement("span");
    wrongLabel.className = "wrong-choice-label";
    localize(wrongLabel, "practice.notThisOne");
    selectedButton.append(wrongLabel);
  }
  localize(feedback, wrongAnswerFeedbackKey());
  container.dataset.lastWrongChoice = selected;
  const hearButton = container.querySelector(".hear-chosen-button");
  if (CHORDS[selected]?.audio) {
    hearButton.hidden = false;
    localize(hearButton, "practice.hearChosenAria", { chord: CHORDS[selected].label }, "aria");
  }
  showHint(Math.min(HINT_LEVELS, Math.max(wrongAnswers, activeHintLevel + 1)), "auto");
  if (wrongAnswers >= MAX_WRONG_BEFORE_REVEAL
    || (activeHintLevel >= HINT_LEVELS && !hasRemainingWrongChoices())) {
    revealAnswer(event, container, activeHintLevel < HINT_LEVELS);
  }
}

function revealAnswer(event, container, playCorrectChord = true) {
  if (answerRevealed) return;
  logInteraction("reveal");
  answerRevealed = true;
  answers[eventIndex] = event.chord;
  masteryStates[eventIndex] = "supported";
  const feedback = container.querySelector("#answer-feedback");
  const revealFeedback = container.querySelector(".reveal-feedback");
  localize(revealFeedback, "feedback.revealed", { chord: CHORDS[event.chord].label });
  localize(feedback, wrongAnswerFeedbackKey());
  container.querySelectorAll("[data-answer], .hint-button, .hear-chosen-button").forEach((button) => {
    button.disabled = true;
  });
  container.querySelector(".reveal-continue").hidden = false;
  updateCurrentMeasureVisual();
  if (playCorrectChord) playAudio(CHORDS[event.chord].audio, `${CHORDS[event.chord].label} chord`);
}

function animateMasteryShape() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const shape = stageContent.querySelector(".measure-tile.is-active .completion-mark img.shape-image");
  if (!shape) return;
  shape.animate([
    { transform: "scale(0.65)", opacity: 0.6 },
    { transform: "scale(1.08)", opacity: 1, offset: 0.78 },
    { transform: "scale(1)", opacity: 1 }
  ], { duration: 400, easing: "ease-out" });
}

async function animateShapeToChordNotes(answerButton, numeral, event) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const shape = answerButton.querySelector(".choice-art img");
  const score = stageContent.querySelector(".measure-tile.is-active .tile-score > img.score");
  if (!shape || !score) return;

  answerButton.classList.add("is-answer-glowing");
  window.setTimeout(() => answerButton.classList.remove("is-answer-glowing"), 500);

  try {
    await score.decode();
    const highlightPath = `scores/chord note highlight/Section ${sectionIndex + 1}/${currentPiece().title}/${event.measure}.svg`;
    const response = await fetch(assetUrl(highlightPath));
    if (!response.ok) throw translatedError("error.svgHttp", { status: response.status, path: highlightPath });
    const svgText = await response.text();
    const svg = new DOMParser().parseFromString(svgText, "image/svg+xml").documentElement;
    if (svg.localName !== "svg" || svg.querySelector("parsererror")) {
      throw translatedError("error.invalidSvg", { path: highlightPath });
    }
    const viewBox = (svg.getAttribute("viewBox") || "").trim().split(/[ ,]+/).map(Number);
    if (viewBox.length !== 4 || viewBox.some((value) => !Number.isFinite(value)) || !viewBox[2] || !viewBox[3]) {
      throw translatedError("error.viewBox", { path: highlightPath });
    }
    const seen = new Set();
    const targets = [...svg.querySelectorAll('circle[fill="#D9D9D9"]')]
      .map((circle) => ({ x: Number(circle.getAttribute("cx")), y: Number(circle.getAttribute("cy")) }))
      .filter(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))
      .filter(({ x, y }) => {
        const key = `${x},${y}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    if (!targets.length) throw translatedError("error.highlightCoordinates", { path: highlightPath });
    while (targets.length < 3) {
      const first = targets[0];
      const last = targets[targets.length - 1];
      targets.push({ x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 });
    }

    const scoreRect = score.getBoundingClientRect();
    const shapeRect = shape.getBoundingClientRect();
    const originX = shapeRect.left + shapeRect.width / 2;
    const originY = shapeRect.top + shapeRect.height / 2;
    const overlay = document.createElement("div");
    overlay.className = "shape-flight-overlay";
    overlay.setAttribute("aria-hidden", "true");
    document.body.append(overlay);
    targets.slice(0, 3).forEach(({ x, y }, index) => {
      const piece = document.createElement("img");
      piece.className = `shape-flight-piece shape-flight-piece-${index + 1}`;
      piece.src = shape.src;
      const targetX = scoreRect.left + ((x - viewBox[0]) / viewBox[2]) * scoreRect.width;
      const targetY = scoreRect.top + ((y - viewBox[1]) / viewBox[3]) * scoreRect.height;
      piece.style.left = `${originX - 18}px`;
      piece.style.top = `${originY - 18}px`;
      overlay.append(piece);
      const splitX = (index - 1) * 12;
      const flight = piece.animate([
        { transform: "translate(0, 0) scale(1)", opacity: 1 },
        { transform: `translate(${splitX}px, -30px) scale(0.8)`, opacity: 1, offset: 0.2 },
        { transform: `translate(${targetX - originX}px, ${targetY - originY}px) scale(0.22)`, opacity: 0.9, offset: 0.82 },
        { transform: `translate(${targetX - originX}px, ${targetY - originY}px) scale(0.08)`, opacity: 0 }
      ], { duration: 1050, delay: index * 70, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" });
      flight.onfinish = () => piece.remove();
    });
    window.setTimeout(() => overlay.remove(), 1450);
  } catch (error) {
    const message = error.translationKey
      ? { key: error.translationKey, vars: error.translationVars }
      : error.message;
    setStatus("error.animate", { message });
  }
}

function renderScoreSequenceForCurrent() {
  updateCurrentMeasureVisual();
  saveProgress();
}

function updateCurrentMeasureVisual() {
  const tile = stageContent.querySelector(".measure-tile.is-active");
  const event = currentPiece().events[eventIndex];
  if (!tile || !event) return;

  const indices = currentPiece().events.flatMap((candidate, index) =>
    candidate.measure === event.measure ? [index] : []);
  const answersForMeasure = indices.map((index) =>
    answers[index] || (!isInteractive(currentPiece().events[index]) ? currentPiece().events[index].chord : "")
  ).filter(Boolean);
  const isComplete = answersForMeasure.length === indices.length;
  tile.classList.toggle("is-complete", isComplete);
  tile.classList.toggle("is-done", isComplete);
  const score = tile.querySelector(".tile-score > img.score");
  if (score) {
    let path = measureScorePath(event);
    if (activeHintLevel > 0) {
      const hintType = activeHintLevel === 1 ? "root note" : "chord note";
      path = `scores/${hintType} highlight/Section ${sectionIndex + 1}/${currentPiece().title}/${event.measure}.svg`;
    }
    score.src = assetUrl(path);
    localize(score, activeHintLevel ? "measure.scoreHintAlt" : "measure.scoreAlt", {
      piece: currentPiece().title,
      measure: event.measure,
      n: activeHintLevel
    }, "alt");
    score.classList.toggle("has-chord-note-halos", activeHintLevel === HINT_LEVELS);
  }

  appendChordOverlays(tile.querySelector(".tile-score"), answersForMeasure);

  const tileStatus = tile.querySelector(".tile-result");
  if (tileStatus) {
    tileStatus.replaceChildren();
    if (isComplete) {
      const levels = [...new Set(indices.map((index) => masteryStates[index]).filter(Boolean))];
      if (levels.length) levels.forEach((level) => tileStatus.append(createMasteryBadge(level)));
      else localize(tileStatus, "measure.given");
    } else {
      localize(tileStatus, "measure.yourTurnLabel");
    }
  }
}

function centerActiveMeasure(sequence) {
  const center = () => {
    const activeTile = sequence.querySelector(".measure-tile.is-active");
    if (!activeTile) return;
    const measureId = activeTile.dataset.measureId;
    if (sequence.dataset.centeredMeasure === measureId) return;
    const score = activeTile.querySelector("img.score");
    if (score && !score.complete) {
      const originalSource = score.src;
      const centerAfterLoad = () => {
        if (score.src === originalSource
          && sequence.isConnected
          && activeTile.classList.contains("is-active")
          && sequence.dataset.centeredMeasure !== measureId) {
          center();
        }
      };
      score.addEventListener("load", centerAfterLoad, { once: true });
      score.addEventListener("error", centerAfterLoad, { once: true });
      return;
    }
    activeTile.style.width = `${activeTile.getBoundingClientRect().width}px`;
    sequence.dataset.centeredMeasure = measureId;
    const centeredLeft = activeTile.offsetLeft - (sequence.clientWidth - activeTile.clientWidth) / 2;
    sequence.scrollTo({
      left: Math.max(0, Math.min(centeredLeft, sequence.scrollWidth - sequence.clientWidth)),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"
    });
  };
  center();
}

function advanceMeasure() {
  window.clearTimeout(answerAdvanceTimer);
  eventIndex += 1;
  wrongAnswers = 0;
  replays = 0;
  usedHint = false;
  activeHintLevel = 0;
  answerRevealed = false;
  if (eventIndex >= currentPiece().events.length) {
    enterPieceReview();
    stageContent.querySelector(".review-sequence")?.focus({ preventScroll: true });
    return;
  }
  render();
  const focusTarget = stageContent.querySelector(".question-prompt")
    || stageContent.querySelector(".measure-tile.is-active");
  focusTarget?.focus({ preventScroll: true });
  playCurrentMeasure();
}

function enterPieceReview() {
  autoplayReview = true;
  setStage("piece-review");
}

function renderPieceReview() {
  const piece = currentPiece();
  const sequence = document.createElement("div");
  sequence.className = "score-sequence review-sequence";
  sequence.tabIndex = -1;
  const groupedEvents = [];
  piece.events.forEach((event, index) => {
    let group = groupedEvents.find((candidate) => candidate.measure === event.measure);
    if (!group) {
      group = { measure: event.measure, indices: [], event };
      groupedEvents.push(group);
    }
    group.indices.push(index);
  });
  groupedEvents.forEach((group, groupIndex) => {
    const { event, indices } = group;
    const item = document.createElement("div");
    item.className = "measure-tile review-measure is-complete";
    item.dataset.measureId = event.measure;
    item.dataset.measureIndex = String(groupIndex + 1);
    item.setAttribute("role", "group");
    localize(item, "measure.aria", {
      n: groupIndex + 1,
      total: groupedEvents.length,
      state: { key: "measure.complete" }
    }, "aria");
    const label = document.createElement("span");
    label.className = "measure-label";
    localize(label, "measure.label", { n: groupIndex + 1, total: groupedEvents.length });
    const tileScore = document.createElement("div");
    tileScore.className = "tile-score";
    tileScore.append(image(measureScorePath(event), "measure.scoreAlt", "score", {
      piece: piece.title,
      measure: event.measure
    }));
    appendChordOverlays(tileScore, indices.map((answerIndex) =>
      answers[answerIndex] || piece.events[answerIndex].chord
    ));
    item.append(label, tileScore);
    item.append(masteryBadgesFor(indices));
    sequence.append(item);
  });
  const controls = renderPieceControls();
  stageContent.replaceChildren(controls, sequence);
  if (completionVisible) stageContent.append(renderCompletionResults());
  if (autoplayReview) {
    autoplayReview = false;
    playAudio(piece.fullAudio, `${piece.title} with answers`, finishPiece);
  }
  saveProgress();
}

function continueAfterReview() {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = undefined;
  }
  continueCurriculum();
}

function finishPiece() {
  if (stage !== "piece-review") return;
  completionVisible = true;
  renderPieceReview();
}

function renderCompletionResults() {
  const piece = currentPiece();
  const heading = document.createElement("h2");
  localize(heading, "results.congratulations");
  const questionCount = piece.events.filter(isInteractive).length;
  const correctFirstTry = firstTryCorrect.filter(Boolean).length;
  const accuracy = Math.round((correctFirstTry / Math.max(questionCount, 1)) * 100);
  const hintsUsed = masteryStates.filter((mastery) => mastery === "guided" || mastery === "supported").length;
  const actions = document.createElement("div");
  actions.className = "completion-actions";
  const reviewButton = makeButton("results.reviewScore", () => {
    const overlay = stageContent.querySelector(".completion-overlay");
    if (overlay) overlay.hidden = true;
    const score = stageContent.querySelector(".review-sequence");
    score?.focus({ preventScroll: true });
    score?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
  }, "text-action");
  const continueButton = makeButton("results.continue", continueAfterReview, "primary-action");
  actions.append(
    reviewButton,
    continueButton
  );
  const results = document.createElement("section");
  results.className = "completion-results";
  results.setAttribute("aria-labelledby", "completion-heading");
  results.setAttribute("aria-live", "polite");
  results.setAttribute("role", "dialog");
  results.setAttribute("aria-modal", "true");
  heading.id = "completion-heading";
  const subtitle = document.createElement("p");
  subtitle.className = "completion-subtitle";
  localize(subtitle, "results.complete");
  const score = document.createElement("p");
  score.className = "completion-score";
  localize(score, "results.score", { accuracy: new Intl.NumberFormat(getLanguage()).format(accuracy) });
  const hints = document.createElement("p");
  hints.className = "completion-hints";
  localize(hints, "results.hintsUsed", { count: new Intl.NumberFormat(getLanguage()).format(hintsUsed) });
  const confusedPair = mostConfusedChordPair(piece);
  results.append(heading, subtitle, score, hints);
  if (confusedPair) {
    const confusion = document.createElement("p");
    confusion.className = "completion-confusion";
    const category = new Intl.PluralRules(getLanguage()).select(confusedPair.count);
    const variant = confusedPair.count === 2 ? "two" : category;
    localize(confusion, `results.confusion.${variant}`, {
      selected: confusedPair.selected,
      correct: confusedPair.correct,
      count: new Intl.NumberFormat(getLanguage()).format(confusedPair.count)
    });
    results.append(confusion);
  }
  results.append(actions);
  const overlay = document.createElement("div");
  overlay.className = "completion-overlay";
  overlay.append(createConfetti());
  overlay.append(results);
  return overlay;
}

function createConfetti() {
  const container = document.createElement("div");
  container.className = "confetti-container";
  container.setAttribute("aria-hidden", "true");
  const colors = ["var(--tonic)", "var(--dominant)", "var(--subdominant)", "var(--ink)"];
  for (let index = 0; index < 28; index += 1) {
    const piece = document.createElement("span");
    piece.className = "confetti-piece";
    piece.style.setProperty("--confetti-x", `${(index * 37) % 100}%`);
    piece.style.setProperty("--confetti-delay", `${(index % 7) * 70}ms`);
    piece.style.setProperty("--confetti-duration", `${1050 + (index % 5) * 110}ms`);
    piece.style.setProperty("--confetti-color", colors[index % colors.length]);
    piece.style.setProperty("--confetti-rotation", `${(index * 53) % 180}deg`);
    container.append(piece);
  }
  return container;
}

function mostConfusedChordPair(piece) {
  const pairs = new Map();
  piece.events.forEach((event, index) => {
    (wrongSelections[index] || []).forEach((selected) => {
      const key = `${selected}|${event.chord}`;
      const pair = pairs.get(key) || { selected, correct: event.chord, count: 0 };
      pair.count += 1;
      pairs.set(key, pair);
    });
  });
  return [...pairs.values()].sort((left, right) => right.count - left.count)[0];
}

function createResultsMasterySummary(piece) {
  const summary = document.createElement("ul");
  summary.className = "results-mastery-list";
  const groups = [];
  piece.events.forEach((event, index) => {
    let group = groups.find((candidate) => candidate.measure === event.measure);
    if (!group) {
      group = { measure: event.measure, indices: [] };
      groups.push(group);
    }
    group.indices.push(index);
  });
  groups.forEach((group, index) => {
    const item = document.createElement("li");
    const label = document.createElement("span");
    localize(label, "results.chord", { n: index + 1 });
    const badges = masteryBadgesFor(group.indices, "results-mastery-badges");
    item.append(label, badges);
    summary.append(item);
  });
  return summary;
}

function continueCurriculum() {
  if (pieceIndex + 1 < currentSection().pieces.length) {
    pieceIndex += 1;
    resetPiece();
    setStage("piece-preview");
    return;
  }
  if (sectionIndex + 1 < SECTIONS.length) {
    sectionIndex += 1;
    pieceIndex = 0;
    introIndex = 0;
    introRevealed = false;
    resetPiece();
    setStage("introduction");
    return;
  }
  clearSavedProgress();
  completionVisible = false;
  curriculumComplete = true;
  stage = "home";
  render();
}

function render() {
  renderProgress();
  if (stage === "home") renderHome();
  else if (stage === "introduction") renderChordIntroduction();
  else if (stage === "piece-preview") renderPiecePreview();
  else if (stage === "measures") renderMeasures();
  else if (stage === "piece-review") renderPieceReview();
  syncAudioUnavailableUI();
  saveProgress();
}

homeButton.addEventListener("click", returnToHome);
wordmarkHome.addEventListener("click", returnToHome);
document.querySelector("#language-switcher").addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("button[data-lang]") : null;
  if (!button || button.dataset.lang === getLanguage()) return;
  const pageScroll = { x: window.scrollX, y: window.scrollY };
  const sequenceScroll = [...document.querySelectorAll(".score-sequence")].map((sequence) => ({
    sequence,
    left: sequence.scrollLeft,
    top: sequence.scrollTop
  }));
  setLanguage(button.dataset.lang);
  window.scrollTo(pageScroll.x, pageScroll.y);
  sequenceScroll.forEach(({ sequence, left, top }) => {
    sequence.scrollLeft = left;
    sequence.scrollTop = top;
  });
  logInteraction("language_change", { lang: getLanguage() });
});
window.addEventListener("pointerdown", unlockAudioOnGesture, true);
window.addEventListener("keydown", unlockAudioOnGesture, true);
window.addEventListener("keydown", handleKeyboardShortcuts);
window.addEventListener("pagehide", () => {
  if (listenAudio && !listenAudio.paused) listenAudio.pause();
  if (activeAudio && !activeAudio.paused) activeAudio.pause();
  saveProgress();
});
loadSavedProgress();
render();
