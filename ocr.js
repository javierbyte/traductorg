// traduct.org — live local OCR and translation overlay
// Copyright (C) 2026 Javier Bórquez
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU General Public License, version 3, as published
// by the Free Software Foundation. It is distributed WITHOUT ANY WARRANTY;
// without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
// PARTICULAR PURPOSE. See the LICENSE file distributed with this source.

import {
  LruCache,
  OverlayReplacementPolicy,
  SupersedingQueue,
  computeOverlayFontSize,
  inferOverlayTextAlign,
  isReadableText,
  normalizeText,
  quadToDisplayRect,
} from "./performance-core.js";
import {
  WINDOW_CHROME_DEFAULTS,
  WindowChromeTracker,
  detectWindowChromeHeight,
  windowChromeSearchRows,
} from "./window-chrome.js";

const SAMPLE_WIDTH = 64;
const SAMPLE_HEIGHT = 200;
const SAMPLE_INTERVAL_MS = 1000 / 15;
const WINDOW_CHROME_INTERVAL_MS = 1000;
const SCROLL_SETTLE_MS = 180;
const MAX_SCROLL_DEFERRAL_MS = 2500;
const RESOURCE_GRACE_MS = 60_000;
const CONFIDENCE_MIN = 0.4;
const CACHE_MAX = 1000;

// How translations are drawn: see overlay.css.
export const RENDER_STYLES = Object.freeze(["paper", "outline", "tint", "highlight", "ink", "block"]);
export const DEFAULT_RENDER_STYLE = "paper";

// The style named by `?render=` in an address, if it names one.
export function renderStyleFrom(search) {
  const wanted = new URLSearchParams(search).get("render");
  return RENDER_STYLES.includes(wanted) ? wanted : "";
}

// Gives a box the colors of the text it covers, for the styles that use them.
export function setSourceColors(node, style) {
  if (!style?.bg || !style?.text) return;
  node.style.setProperty("--source-paper", `rgb(${style.bg.join(" ")})`);
  node.style.setProperty("--source-ink", `rgb(${style.text.join(" ")})`);
}

// Shrinks the text of wrapped boxes until it fits them. A translation is
// often longer than what it replaces, and the overlay's font is wider than
// most; text that does not fit would be cut off at the top and bottom.
// A box whose text does not fit even at the smallest size grows downward
// instead. Sizes are read together, then written together, a few times.
const FIT_PASSES = 4;
const FIT_MIN_FONT_PX = 8;
const FIT_MIN_SCALE = 0.6;

export function fitTextToBoxes(nodes) {
  if (!nodes.length) return;
  const range = document.createRange();
  let pending = nodes.map((node) => {
    const style = getComputedStyle(node);
    const size = parseFloat(style.fontSize);
    return {
      node,
      size,
      floor: Math.min(size, Math.max(FIT_MIN_FONT_PX, size * FIT_MIN_SCALE)),
      room: node.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
      // Rendered pixels per layout pixel, where the overlay is zoomed.
      scale: node.getBoundingClientRect().height / (node.offsetHeight || 1) || 1,
    };
  });
  for (let pass = 0; pass < FIT_PASSES && pending.length; pass++) {
    const overflowing = [];
    for (const entry of pending) {
      range.selectNodeContents(entry.node);
      entry.text = range.getBoundingClientRect().height / entry.scale;
      if (entry.text > entry.room + 0.5) overflowing.push(entry);
    }
    for (const entry of overflowing) {
      if (entry.size <= entry.floor) {
        entry.node.style.height = "auto";
        entry.done = true;
        continue;
      }
      // The text's height goes with the square of its size: smaller letters
      // also make fewer lines.
      entry.size = Math.max(entry.floor, entry.size * Math.sqrt(entry.room / entry.text) * 0.97);
      entry.node.style.fontSize = `${entry.size}px`;
    }
    pending = overflowing.filter((entry) => !entry.done);
  }
  // Out of passes: nothing may stay cut off.
  for (const entry of pending) {
    range.selectNodeContents(entry.node);
    if (range.getBoundingClientRect().height / entry.scale > entry.room + 0.5) {
      entry.node.style.height = "auto";
    }
  }
}

function percentile(values, amount) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * amount))];
}

function workerErrorMessage(message) {
  const detail = String(message?.error?.message || "").replace(/\s+/g, " ").trim();
  const prefix = `OCR ${message?.stage || "worker"} failed`;
  if (!detail) return prefix;
  return `${prefix}: ${detail.slice(0, 240)}`;
}

// The app's single runtime contract: prepare(options), start(),
// setLanguages(source, target), setCaptureSurface(kind),
// setRenderStyle(name), stop(), and dispose().
export class TranslationSession {
  // `onCaptureChange` is called when the part of the frame that is shown
  // and read changes (see captureTop); the page lays the video out again.
  constructor({ video, overlay, onCaptureChange }) {
    this.video = video;
    this.overlay = overlay;
    this.onCaptureChange = onCaptureChange || (() => {});

    this.boxContainer = document.createElement("div");
    this.boxContainer.className = "translate-boxes";
    this.boxContainer.dataset.render = DEFAULT_RENDER_STYLE;
    this.statusElement = document.createElement("div");
    this.statusElement.className = "translate-status";
    this.overlay.replaceChildren(this.boxContainer, this.statusElement);

    this.pairKey = "de>en";
    this.sameLanguage = false;
    this.generation = 1;
    this.active = false;
    this.prepared = false;
    this.documentVisible = !document.hidden;

    this.worker = null;
    this.workerReady = false;
    this.workerInitGeneration = 0;
    this.pixelBudget = 2_000_000;
    this.ocrAverageMs = 900;
    this.ocrCooldownMs = 1350;

    this.translator = null;
    this.translatorPair = null;
    this.translatorPromise = null;
    this.translatorState = "idle";
    this.translationCache = new LruCache(CACHE_MAX);
    this.translationInFlight = new Map();
    this.translationQueue = new SupersedingQueue();
    this.replacementPolicy = new OverlayReplacementPolicy(2);
    this.translationPumpRunning = false;

    this.displayWidth = 0;
    this.displayHeight = 0;
    // A shared browser window is cut below its toolbar: the rows of the frame
    // from captureTop down are all that is displayed, sampled and read, and
    // the display size and every box refer to that part.
    this.captureSurface = "";
    this.captureTop = 0;
    this.windowChrome = new WindowChromeTracker();
    this.windowChromeCheckedAt = 0;
    this.windowChromeCanvas = null;
    this.frameHandle = 0;
    this.frameHandleKind = "";
    this.frameId = 0;
    this.latestMotionFrameId = 0;
    this.ocrFrameId = 0;
    this.lastSampleAt = 0;
    this.samplePending = false;
    this.ocrInFlight = false;
    this.initialOcrSent = false;
    this.hasOcrResult = false;
    this.nextOcrAt = 0;
    this.changedSince = 0;
    this.lastActivityAt = 0;

    this.scrollAccum = 0;
    this.resultScrollBase = 0;
    this.lastAppliedScroll = NaN;
    this.results = [];
    this.resultWidth = 1;
    this.resultHeight = 1;
    this.nodeMap = new Map();
    this.renderHandle = 0;
    this.releaseTimer = 0;

    this.status = new Map();
    this.perfEnabled = new URLSearchParams(location.search).has("perf");
    this.perf = {
      videoFrames: 0,
      sampleFrames: 0,
      lastRateAt: performance.now(),
      videoFps: 0,
      sampleFps: 0,
      handlerTimes: [],
      longTasks: 0,
      maxLongTask: 0,
      counts: null,
      timings: null,
    };
    this.hud = null;
    this.longTaskObserver = null;
    if (this.perfEnabled) this.#installDiagnostics();

    this.visibilityHandler = () => this.#handleVisibility();
    document.addEventListener("visibilitychange", this.visibilityHandler);
  }

  prepare({ sourceLanguage, targetLanguage }) {
    this.prepared = true;
    this.setLanguages(sourceLanguage, targetLanguage);
    if (this.sameLanguage || this.translatorState === "unavailable") {
      return Promise.resolve();
    }
    this.#ensureWorker();
    return this.translatorPromise || Promise.resolve();
  }

  waitForOcr() {
    if (this.sameLanguage || this.workerReady) return Promise.resolve();
    if (!this.worker) return Promise.reject(new Error("OCR could not load. Please try again online."));
    return new Promise((resolve, reject) => {
      this.ocrPreparation = { resolve, reject };
    });
  }

  setLanguages(sourceLanguage, targetLanguage) {
    const nextPair = `${sourceLanguage}>${targetLanguage}`;
    const changed = nextPair !== this.pairKey;

    this.pairKey = nextPair;
    this.sameLanguage = sourceLanguage === targetLanguage;

    if (changed) {
      this.#invalidatePipeline();
      this.#destroyTranslator();
      this.#clearResults(true);
    }

    if (this.sameLanguage) {
      this.#stopFrameLoop();
      this.#terminateWorker();
      this.translatorState = "idle";
      this.#setStatus("translator", "");
      this.#setStatus("ocr", "");
      return;
    }

    if (!this.prepared && !this.active) return;

    this.#ensureWorker();
    this.#ensureTranslator(nextPair, sourceLanguage, targetLanguage);
    if (this.active) this.#startFrameLoop();
  }

  // How translations are drawn: one of RENDER_STYLES.
  setRenderStyle(name) {
    this.boxContainer.dataset.render = RENDER_STYLES.includes(name) ? name : DEFAULT_RENDER_STYLE;
  }

  // What is being shared: "window", "browser" (a tab) or "monitor". Only a
  // window can carry a browser's toolbar.
  setCaptureSurface(kind) {
    this.captureSurface = kind || "";
    this.#setCaptureTop(0);
    this.windowChrome.reset();
    this.windowChromeCheckedAt = 0;
  }

  start() {
    clearTimeout(this.releaseTimer);
    this.releaseTimer = 0;
    this.active = true;
    this.frameId = 0;
    this.lastSampleAt = 0;
    this.changedSince = 0;
    this.#invalidatePipeline();
    this.hasOcrResult = false;
    this.#resetScroll();

    if (!this.sameLanguage && this.translatorState !== "unavailable") {
      this.#ensureWorker();
      this.#startFrameLoop();
    }
  }

  stop() {
    this.ocrPreparation?.reject(new Error("Screen sharing stopped."));
    this.ocrPreparation = null;
    if (!this.active && this.releaseTimer) return;
    this.active = false;
    this.#stopFrameLoop();
    this.#invalidatePipeline();
    this.#resetWorker();
    this.#clearResults(true);
    this.#setStatus("ocr", "");
    this.#setStatus("error", "");
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => this.#releaseResources(), RESOURCE_GRACE_MS);
  }

  dispose() {
    this.stop();
    clearTimeout(this.releaseTimer);
    this.releaseTimer = 0;
    this.#releaseResources();
    document.removeEventListener("visibilitychange", this.visibilityHandler);
    this.longTaskObserver?.disconnect();
    if (this.renderHandle) cancelAnimationFrame(this.renderHandle);
    this.hud?.remove();
  }

  setDisplaySize(width, height) {
    const roundedWidth = Math.max(0, Math.round(width));
    const roundedHeight = Math.max(0, Math.round(height));
    if (
      roundedWidth === this.displayWidth &&
      roundedHeight === this.displayHeight
    ) {
      return;
    }
    this.displayWidth = roundedWidth;
    this.displayHeight = roundedHeight;
    this.boxContainer.style.setProperty("--gradient-width", `${roundedWidth}px`);
    this.boxContainer.style.setProperty("--gradient-height", `${roundedHeight}px`);
    this.#resetScroll();
    this.#scheduleRender();
    if (this.workerReady) {
      this.#invalidatePipeline();
      this.replacementPolicy.reset();
      this.#resetWorker();
      this.hasOcrResult = false;
    }
  }

  // Starts a new generation so in-flight samples, OCR passes and translation
  // jobs from the previous state are ignored when they complete.
  #invalidatePipeline() {
    this.generation++;
    this.samplePending = false;
    this.ocrInFlight = false;
    this.latestMotionFrameId = 0;
    this.ocrFrameId = 0;
    this.initialOcrSent = false;
    this.nextOcrAt = 0;
    this.translationQueue.clear();
  }

  #resetWorker() {
    this.worker?.postMessage({
      type: "reset",
      sessionId: this.generation,
      frameId: 0,
    });
  }

  #ensureWorker() {
    if (this.sameLanguage) return;

    if (!this.worker) {
      this.worker = new Worker(new URL("./ocr-worker.js", import.meta.url), {
        type: "module",
      });
      this.workerReady = false;
      this.workerInitGeneration = 0;
      this.worker.addEventListener("message", (event) => this.#handleWorkerMessage(event));
      this.worker.addEventListener("error", (event) => {
        console.error("OCR worker failed:", event.message);
        this.workerReady = false;
        this.#terminateWorker();
        const detail = event.message ? `: ${event.message}` : "";
        this.#setStatus("error", `OCR worker failed to load${detail}`);
      });
    }

    if (!this.workerReady && this.workerInitGeneration !== this.generation) {
      this.workerInitGeneration = this.generation;
      this.worker.postMessage({
        type: "init",
        sessionId: this.generation,
        frameId: 0,
      });
    } else if (this.workerReady) {
      this.#resetWorker();
    }
  }

  #terminateWorker() {
    this.ocrPreparation?.reject(new Error("OCR could not load. Please try again online."));
    this.ocrPreparation = null;
    if (!this.worker) return;
    this.worker.postMessage({
      type: "dispose",
      sessionId: this.generation,
      frameId: 0,
    });
    this.worker.terminate();
    this.worker = null;
    this.workerReady = false;
    this.workerInitGeneration = 0;
  }

  #ensureTranslator(pair, sourceLanguage, targetLanguage) {
    if (
      (this.translator && this.translatorPair === pair) ||
      (this.translatorPromise && this.translatorPair === pair)
    ) {
      return;
    }

    if (!("Translator" in self)) {
      this.translatorState = "unavailable";
      this.#setStatus("translator", "Translator unavailable — Chrome desktop only");
      this.#stopFrameLoop();
      this.#terminateWorker();
      return;
    }

    const options = { sourceLanguage, targetLanguage };
    this.translatorPair = pair;
    this.translatorState = "loading";
    this.#setStatus("translator", "Preparing translation model...");

    // Start create() immediately in the user-activation task. Availability is
    // informative only and must not delay creation until activation expires.
    const availabilityPromise = Translator.availability(options).catch(() => null);
    let creation;
    try {
      creation = Translator.create({
        ...options,
        monitor: (monitor) => {
          monitor.addEventListener("downloadprogress", (event) => {
            if (pair !== this.pairKey) return;
            const percentage = Math.round((event.loaded || 0) * 100);
            this.#setStatus(
              "translator",
              `Downloading translation model ${percentage}%`,
            );
          });
        },
      });
    } catch (error) {
      this.#translatorFailed(error, pair);
      return;
    }

    this.translatorPromise = Promise.all([availabilityPromise, creation])
      .then(([availability, translator]) => {
        if (pair !== this.pairKey) {
          translator.destroy?.();
          return;
        }
        if (availability === "unavailable") {
          translator.destroy?.();
          this.translatorState = "unavailable";
          this.#setStatus("translator", `${pair} translation is unavailable`);
          this.#stopFrameLoop();
          this.#terminateWorker();
          return;
        }
        this.translator = translator;
        this.translatorPair = pair;
        this.translatorState = "ready";
        this.#setStatus("translator", "");
        this.#queueTranslations();
        this.nextOcrAt = 0;
      })
      .catch((error) => this.#translatorFailed(error, pair))
      .finally(() => {
        if (pair === this.pairKey && this.translatorPair === pair) {
          this.translatorPromise = null;
        }
      });
  }

  #translatorFailed(error, pair) {
    console.error("Translator setup failed:", error);
    if (pair !== this.pairKey) return;
    this.translator = null;
    this.translatorPromise = null;
    this.translatorState = "unavailable";
    this.#setStatus("translator", "Translation model failed to load");
    this.#stopFrameLoop();
    this.#terminateWorker();
  }

  #destroyTranslator() {
    try {
      this.translator?.destroy?.();
    } catch (_) {
      // A browser may already have destroyed a failed session.
    }
    this.translator = null;
    this.translatorPromise = null;
    this.translatorPair = null;
    this.translatorState = "idle";
    this.translationInFlight.clear();
  }

  #startFrameLoop() {
    if (
      !this.active ||
      !this.documentVisible ||
      this.frameHandle ||
      this.sameLanguage ||
      this.translatorState === "unavailable"
    ) {
      return;
    }
    if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) {
      this.frameHandleKind = "video";
      this.frameHandle = this.video.requestVideoFrameCallback((now) => {
        this.frameHandle = 0;
        this.#onVideoFrame(now);
        this.#startFrameLoop();
      });
    } else {
      this.frameHandleKind = "animation";
      this.frameHandle = requestAnimationFrame((now) => {
        this.frameHandle = 0;
        this.#onVideoFrame(now);
        this.#startFrameLoop();
      });
    }
  }

  #stopFrameLoop() {
    if (!this.frameHandle) return;
    if (this.frameHandleKind === "video" && this.video.cancelVideoFrameCallback) {
      this.video.cancelVideoFrameCallback(this.frameHandle);
    } else {
      cancelAnimationFrame(this.frameHandle);
    }
    this.frameHandle = 0;
    this.frameHandleKind = "";
  }

  #onVideoFrame(now) {
    const startedAt = performance.now();
    this.perf.videoFrames++;
    if (
      this.captureSurface === "window" &&
      this.video.readyState >= 2 &&
      (!this.windowChromeCheckedAt || now - this.windowChromeCheckedAt >= WINDOW_CHROME_INTERVAL_MS)
    ) {
      this.windowChromeCheckedAt = now;
      this.#checkWindowChrome();
    }
    if (
      this.active &&
      this.documentVisible &&
      this.workerReady &&
      !this.sameLanguage &&
      this.translatorState !== "unavailable" &&
      this.video.readyState >= 2 &&
      this.displayHeight > 0 &&
      !this.samplePending &&
      now - this.lastSampleAt >= SAMPLE_INTERVAL_MS
    ) {
      this.lastSampleAt = now;
      this.#captureSample();
    }
    this.#recordHandler(performance.now() - startedAt);
    this.#updateRates(now);
  }

  // Looks for a browser toolbar at the top of the shared window. When it
  // appears, goes or changes height, the pipeline restarts on the new cut.
  #checkWindowChrome() {
    const width = this.video.videoWidth;
    const rows = windowChromeSearchRows(this.video.videoHeight);
    if (!width || rows < 2) return;
    const columns = Math.min(width, WINDOW_CHROME_DEFAULTS.columns);
    if (
      !this.windowChromeCanvas ||
      this.windowChromeCanvas.width !== columns ||
      this.windowChromeCanvas.height !== rows
    ) {
      this.windowChromeCanvas = new OffscreenCanvas(columns, rows);
    }
    const context = this.windowChromeCanvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(this.video, 0, 0, width, rows, 0, 0, columns, rows);
    const reading = detectWindowChromeHeight(context.getImageData(0, 0, columns, rows));
    if (this.windowChrome.update(reading)) this.#setCaptureTop(this.windowChrome.height);
  }

  #setCaptureTop(top) {
    if (top === this.captureTop) return;
    this.captureTop = top;
    this.#invalidatePipeline();
    this.#resetWorker();
    this.#clearResults(true);
    this.onCaptureChange();
    this.#updateHud();
  }

  // Grabs the current video frame below the window's toolbar, optionally
  // scaled to a small sample.
  async #captureBitmap(resize) {
    const top = Math.min(this.captureTop, Math.max(0, this.video.videoHeight - 1));
    const sourceWidth = this.video.videoWidth;
    const sourceHeight = this.video.videoHeight - top;
    try {
      return await createImageBitmap(this.video, 0, top, sourceWidth, sourceHeight, resize ? {
        resizeWidth: resize.width,
        resizeHeight: resize.height,
        resizeQuality: "pixelated",
      } : undefined);
    } catch (_) {
      const width = resize?.width || sourceWidth;
      const height = resize?.height || sourceHeight;
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = resize ? "low" : "high";
      context.drawImage(this.video, 0, top, sourceWidth, sourceHeight, 0, 0, width, height);
      return canvas.transferToImageBitmap();
    }
  }

  async #captureSample() {
    const generation = this.generation;
    const frameId = ++this.frameId;
    this.samplePending = true;
    try {
      const bitmap = await this.#captureBitmap({
        width: SAMPLE_WIDTH,
        height: SAMPLE_HEIGHT,
      });
      if (!this.active || generation !== this.generation || !this.worker) {
        bitmap.close();
        this.samplePending = false;
        return;
      }
      this.worker.postMessage(
        {
          type: "sample",
          sessionId: generation,
          frameId,
          displayHeight: this.displayHeight,
          bitmap,
        },
        [bitmap],
      );
    } catch (error) {
      this.samplePending = false;
      console.warn("Frame sampling failed:", error);
    }
  }

  #handleWorkerMessage(event) {
    const startedAt = performance.now();
    const message = event.data;
    if (message.sessionId !== this.generation) return;

    if (message.type === "status") {
      this.#setStatus("ocr", message.message);
    } else if (message.type === "ready") {
      this.workerReady = true;
      this.ocrPreparation?.resolve();
      this.ocrPreparation = null;
      this.pixelBudget = message.policy.pixelBudget;
      this.ocrAverageMs = message.policy.averageMs;
      this.ocrCooldownMs = message.policy.cooldownMs;
      this.#setStatus("ocr", "");
      if (this.active) this.#startFrameLoop();
    } else if (message.type === "motion") {
      this.samplePending = false;
      if (message.frameId <= this.latestMotionFrameId) return;
      this.latestMotionFrameId = message.frameId;
      this.perf.sampleFrames++;
      this.#handleMotion(message);
    } else if (message.type === "ocr-result") {
      if (message.frameId !== this.ocrFrameId) return;
      this.ocrFrameId = 0;
      this.#acceptOcrResult(message);
    } else if (message.type === "ocr-busy") {
      if (message.frameId !== this.ocrFrameId) return;
      this.ocrInFlight = false;
      this.ocrFrameId = 0;
      this.nextOcrAt = performance.now() + 250;
    } else if (message.type === "error") {
      console.error(`OCR ${message.stage} failed:`, message.error);
      if (message.stage === "init") {
        this.workerReady = false;
        this.#terminateWorker();
      }
      if (message.stage === "sample") this.samplePending = false;
      if (message.stage === "ocr") {
        this.ocrInFlight = false;
        this.ocrFrameId = 0;
      }
      this.nextOcrAt = performance.now() + 2000;
      this.#setStatus("error", workerErrorMessage(message));
    }

    this.#recordHandler(performance.now() - startedAt);
  }

  #handleMotion(message) {
    const now = performance.now();
    if (message.active) this.lastActivityAt = now;
    if (message.moved) {
      this.scrollAccum += message.dy;
        if (this.results.length) this.#applyScrollTransform();
    }

    if (message.changed) {
      if (!this.changedSince) this.changedSince = now;
    } else {
      this.changedSince = 0;
    }

    this.#tryOcr(now, message.changed);
  }

  #tryOcr(now, changed) {
    if (
      !this.active ||
      !this.workerReady ||
      this.sameLanguage ||
      this.ocrInFlight ||
      this.displayHeight <= 0 ||
      (!changed && this.hasOcrResult) ||
      now < this.nextOcrAt
    ) {
      return;
    }

    if (this.translatorState !== "ready" && this.initialOcrSent) return;
    if (this.translatorState === "unavailable") return;

    const contentActive = now - this.lastActivityAt < SCROLL_SETTLE_MS;
    const deferredFor = this.changedSince ? now - this.changedSince : 0;
    if (contentActive && deferredFor < MAX_SCROLL_DEFERRAL_MS) return;

    this.#captureOcr();
  }

  async #captureOcr() {
    const generation = this.generation;
    const frameId = ++this.frameId;
    const captureScrollBase = this.scrollAccum;
    this.ocrInFlight = true;
    this.ocrFrameId = frameId;
    this.initialOcrSent = true;

    try {
      const bitmap = await this.#captureBitmap();
      if (!this.active || generation !== this.generation || !this.worker) {
        bitmap.close();
        this.ocrInFlight = false;
        this.ocrFrameId = 0;
        return;
      }
      this.worker.postMessage(
        {
          type: "ocr",
          sessionId: generation,
          frameId,
          displayWidth: this.displayWidth,
          displayHeight: this.displayHeight,
          // Below a toolbar the frame starts at the page; nothing to skip.
          topInset: this.captureTop ? 0 : undefined,
          captureScrollBase,
          bitmap,
        },
        [bitmap],
      );
      this.#setStatus("ocr", "Scanning text...");
    } catch (error) {
      this.ocrInFlight = false;
      this.ocrFrameId = 0;
      this.nextOcrAt = performance.now() + 2000;
      console.warn("OCR frame capture failed:", error);
    }
  }

  #acceptOcrResult(message) {
    this.ocrInFlight = false;
    this.hasOcrResult = true;
    this.changedSince = 0;
    this.pixelBudget = message.policy.pixelBudget;
    this.ocrAverageMs = message.policy.averageMs;
    this.ocrCooldownMs = message.policy.cooldownMs;
    this.nextOcrAt = performance.now() + this.ocrCooldownMs;
    this.perf.counts = message.counts;
    this.perf.timings = message.timings;

    const items = message.items.filter(
      (item) => item.mean >= CONFIDENCE_MIN && isReadableText(item.text),
    );
    const batch = {
      generation: this.generation,
      pair: this.pairKey,
      frameId: message.frameId,
      items,
      width: message.width || 1,
      height: message.height || 1,
      captureScrollBase: message.captureScrollBase,
      promoted: false,
    };
    const action = this.replacementPolicy.submit(batch);
    this.#setStatus("ocr", "");
    this.#setStatus("error", "");
    if (!items.length) this.translationQueue.clear();
    if (action === "clear") {
      this.translationQueue.clear();
      this.results = [];
      this.resultWidth = batch.width;
      this.resultHeight = batch.height;
      this.resultScrollBase = batch.captureScrollBase;
      this.lastAppliedScroll = NaN;
      this.#scheduleRender();
    } else if (!items.length) {
      // A second settled pass confirms an empty viewport. Until then, keep
      // the active overlay and schedule that confirmation after the cooldown.
      this.hasOcrResult = false;
    } else if (items.length) {
      this.#queueTranslations();
    }
    this.#updateHud();
  }

  #queueTranslations() {
    const batch = this.replacementPolicy.pending;
    if (!batch || batch.generation !== this.generation || batch.pair !== this.pairKey) {
      return;
    }

    const uniqueTexts = [];
    const seen = new Set();
    let renderable = 0;
    for (const item of batch.items) {
      const text = normalizeText(item.text);
      const cacheKey = `${this.pairKey}:${text}`;
      if (!text || seen.has(cacheKey)) continue;
      seen.add(cacheKey);
      if (this.translationCache.get(cacheKey)) {
        renderable++;
        continue;
      }
      uniqueTexts.push({ text, cacheKey });
    }

    if (this.replacementPolicy.markRenderable(batch, renderable)) {
      this.#promoteBatch(batch);
    }
    if (!this.translator || this.translatorState !== "ready") return;
    if (!uniqueTexts.length) {
      this.replacementPolicy.finish(batch);
      return;
    }

    this.translationQueue.replace(uniqueTexts, {
      generation: this.generation,
      pair: this.pairKey,
      translator: this.translator,
      batch,
    });
    this.#pumpTranslations();
  }

  #promoteBatch(batch) {
    this.results = batch.items;
    this.resultWidth = batch.width;
    this.resultHeight = batch.height;
    this.resultScrollBase = batch.captureScrollBase;
    this.lastAppliedScroll = NaN;
    this.#scheduleRender();
  }

  async #pumpTranslations() {
    if (this.translationPumpRunning) return;
    this.translationPumpRunning = true;
    try {
      while (this.translationQueue.current) {
        const currentJob = this.translationQueue.current;
        const next = this.translationQueue.next();
        if (!next) {
          this.replacementPolicy.finish(currentJob.batch);
          continue;
        }
        const { job, entry } = next;
        const cached = this.translationCache.get(entry.cacheKey);
        if (cached) {
          if (this.replacementPolicy.isCurrent(job.batch)) {
            if (this.replacementPolicy.markRenderable(job.batch, 1)) {
              this.#promoteBatch(job.batch);
            } else if (job.batch.promoted) {
              this.#scheduleRender();
            }
          }
          continue;
        }
        let promise = this.translationInFlight.get(entry.cacheKey);
        if (!promise) {
          promise = job.translator.translate(entry.text);
          this.translationInFlight.set(entry.cacheKey, promise);
        }

        try {
          const translated = await promise;
          // Pair-scoped text remains safe to cache even if a newer OCR result
          // superseded this job while the browser completed the active call.
          const renderable = normalizeText(translated);
          if (renderable) this.translationCache.set(entry.cacheKey, translated);
          if (renderable && this.replacementPolicy.isCurrent(job.batch)) {
            if (this.replacementPolicy.markRenderable(job.batch, 1)) {
              this.#promoteBatch(job.batch);
            } else if (job.batch.promoted) {
              this.#scheduleRender();
            }
          }
        } catch (error) {
          if (error?.name !== "AbortError") {
            console.warn("Translation failed for", JSON.stringify(entry.text), error);
          }
        } finally {
          this.translationInFlight.delete(entry.cacheKey);
        }
      }
    } finally {
      this.translationPumpRunning = false;
      if (this.translationQueue.current) this.#pumpTranslations();
    }
  }

  #scheduleRender() {
    if (this.renderHandle) return;
    this.renderHandle = requestAnimationFrame(() => {
      this.renderHandle = 0;
      this.#render();
    });
  }

  #render() {
    if (!this.displayWidth || !this.displayHeight || this.sameLanguage) {
      this.boxContainer.replaceChildren();
      this.nodeMap.clear();
      return;
    }

    const nextNodes = new Map();
    const desiredNodes = [];
    const wrapped = [];
    for (const item of this.results) {
      const sourceText = normalizeText(item.text);
      const translated = this.translationCache.get(`${this.pairKey}:${sourceText}`);
      if (!translated) continue;

      const rect = quadToDisplayRect(
        item.box,
        this.resultWidth,
        this.resultHeight,
        this.displayWidth,
        this.displayHeight,
      );
      if (rect.width <= 0 || rect.height <= 0) continue;

      const key = `${item.id}:${this.pairKey}`;
      const node = this.nodeMap.get(key) || document.createElement("div");

      const fontSize = computeOverlayFontSize(
        (item.fontSize / this.resultHeight) * this.displayHeight,
      );
      const textAlign = inferOverlayTextAlign(
        rect,
        item.lineCount,
        this.displayWidth,
      );
      const padding = 4;
      const singleLine = (item.lineCount || 1) === 1;
      const signature = [
        translated,
        rect.left,
        rect.top,
        rect.width,
        rect.height,
        rect.angle,
        fontSize,
        textAlign,
        singleLine,
      ].join("|");

      if (node.translationSignature !== signature) {
        node.translationSignature = signature;
        node.className = `translate-box${
          textAlign === "center" ? " is-centered" : ""
        }${singleLine ? " is-single-line" : ""}`;
        node.textContent = translated;
        node.style.left = `${rect.left - padding}px`;
        node.style.top = `${rect.top - padding}px`;
        node.style.width = singleLine ? "max-content" : `${rect.width + padding * 2}px`;
        node.style.minWidth = singleLine ? `${rect.width + padding * 2}px` : "";
        node.style.height = `${rect.height + padding * 2}px`;
        node.style.fontSize = `${fontSize}px`;
        // Each box reveals its coordinates in one shared gradient canvas.
        node.style.setProperty("--gradient-x", `${padding - rect.left}px`);
        node.style.setProperty("--gradient-y", `${padding - rect.top}px`);
        if (!singleLine) wrapped.push(node);
      }
      // Colors can change where nothing else does, as when a page goes dark.
      setSourceColors(node, item.style);

      node.sourceCenter = singleLine && textAlign === "center"
        ? rect.left + rect.width / 2
        : null;
      nextNodes.set(key, node);
      desiredNodes.push(node);
    }

    for (const [key, node] of this.nodeMap) {
      if (!nextNodes.has(key)) node.remove();
    }
    for (let index = 0; index < desiredNodes.length; index++) {
      const node = desiredNodes[index];
      const current = this.boxContainer.children[index];
      if (current !== node) this.boxContainer.insertBefore(node, current || null);
    }
    fitTextToBoxes(wrapped);
    // Read intrinsic widths together before positioning expanded, centered headings.
    const centeredPositions = desiredNodes
      .filter((node) => node.sourceCenter !== null)
      .map((node) => [node, node.sourceCenter - node.offsetWidth / 2]);
    for (const [node, left] of centeredPositions) {
      node.style.left = `${left}px`;
      node.style.setProperty("--gradient-x", `${-left}px`);
    }
    this.nodeMap = nextNodes;
    this.#applyScrollTransform();
  }

  #applyScrollTransform() {
    const offset = this.scrollAccum - this.resultScrollBase;
    if (Math.abs(offset - this.lastAppliedScroll) < 0.05) return;
    this.lastAppliedScroll = offset;
    this.boxContainer.style.setProperty("--gradient-scroll", `${offset}px`);
    this.boxContainer.style.transform = `translate3d(0, ${offset}px, 0)`;
  }

  #resetScroll() {
    this.scrollAccum = 0;
    this.resultScrollBase = 0;
    this.lastActivityAt = 0;
    this.lastAppliedScroll = NaN;
    this.boxContainer.style.setProperty("--gradient-scroll", "0px");
    this.boxContainer.style.transform = "";
  }

  #clearResults(resetScroll) {
    this.results = [];
    this.hasOcrResult = false;
    this.translationQueue.clear();
    this.replacementPolicy.reset();
    this.boxContainer.replaceChildren();
    this.nodeMap.clear();
    if (resetScroll) this.#resetScroll();
  }

  #handleVisibility() {
    this.documentVisible = !document.hidden;
    if (!this.active) return;
    if (!this.documentVisible) {
      this.#stopFrameLoop();
      this.#invalidatePipeline();
      this.replacementPolicy.reset();
      this.#resetWorker();
      return;
    }
    this.hasOcrResult = false;
    if (this.translatorState !== "unavailable") this.#ensureWorker();
    this.#startFrameLoop();
  }

  #releaseResources() {
    this.#terminateWorker();
    this.#destroyTranslator();
    this.#setStatus("ocr", "");
    this.#setStatus("translator", "");
  }

  #setStatus(source, message) {
    if (message) this.status.set(source, message);
    else this.status.delete(source);
    const order = ["error", "translator", "ocr"];
    const activeSource = order.find((key) => this.status.has(key));
    this.statusElement.textContent = activeSource ? this.status.get(activeSource) : "";
  }

  #installDiagnostics() {
    this.hud = document.createElement("pre");
    this.hud.id = "perf-hud";
    document.body.appendChild(this.hud);
    if ("PerformanceObserver" in self) {
      try {
        this.longTaskObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            this.perf.longTasks++;
            this.perf.maxLongTask = Math.max(this.perf.maxLongTask, entry.duration);
          }
        });
        this.longTaskObserver.observe({ type: "longtask", buffered: true });
      } catch (_) {
        // Long-task observation is optional diagnostics only.
      }
    }
    this.#updateHud();
  }

  #recordHandler(duration) {
    if (!this.perfEnabled) return;
    this.perf.handlerTimes.push(duration);
    if (this.perf.handlerTimes.length > 180) this.perf.handlerTimes.shift();
  }

  #updateRates(now) {
    if (!this.perfEnabled || now - this.perf.lastRateAt < 1000) return;
    const seconds = (now - this.perf.lastRateAt) / 1000;
    this.perf.videoFps = this.perf.videoFrames / seconds;
    this.perf.sampleFps = this.perf.sampleFrames / seconds;
    this.perf.videoFrames = 0;
    this.perf.sampleFrames = 0;
    this.perf.lastRateAt = now;
    this.#updateHud();
  }

  #updateHud() {
    if (!this.hud) return;
    const counts = this.perf.counts || {};
    const timings = this.perf.timings || {};
    this.hud.textContent = [
      `video ${this.perf.videoFps.toFixed(1)} fps  sample ${this.perf.sampleFps.toFixed(1)} fps`,
      `ocr ${this.ocrAverageMs} ms  ${(this.pixelBudget / 1_000_000).toFixed(2)} MP  cooldown ${this.ocrCooldownMs} ms`,
      `detect ${timings.detect || 0} ms  crop ${timings.crop || 0} ms  recognize ${timings.recognize || 0} ms`,
      `regions ${counts.selected || 0}/${counts.detected || 0}  reused ${counts.reused || 0}  in pictures ${counts.pictures || 0}  toolbar cut ${this.captureTop} px`,
      `translations ${this.translationCache.size}/${CACHE_MAX}  queued ${this.translationQueue.current ? Math.max(0, this.translationQueue.current.entries.length - this.translationQueue.current.index) : 0}`,
      `main p95 ${percentile(this.perf.handlerTimes, 0.95).toFixed(2)} ms  long tasks ${this.perf.longTasks} (max ${this.perf.maxLongTask.toFixed(1)} ms)`,
      `worker ${this.worker ? (this.workerReady ? "ready" : "loading") : "idle"}  translator ${this.translatorState}`,
    ].join("\n");
  }
}
