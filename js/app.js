/**
 * Main Application Controller for Survival LLM PWA
 * Orchestrates local offline guides, storage capacity management,
 * WebGPU in-browser engine (default), and external Ollama / llama.cpp engines.
 */

import { LLMClient } from './api.js?v=3.5';
import { WEBGPU_MODELS } from './webgpu.js?v=3.5';
import { GuidesDB } from './db.js?v=3.5';
import { EmergencyManager } from './emergency.js?v=3.5';
import { RAGEngine } from './rag.js?v=3.5';
import { ArchitectureDetector } from './arch.js?v=3.5';
import { renderMarkdown, escapeHtml } from './markdown.js?v=3.5';
import { detectInitialLanguage, getLanguage, setLanguage, t, updateDOMTranslations } from './i18n.js?v=3.5';

const APP_VERSION = 'v3.5';

// In-Memory Circular Log Buffer for Mobile UI Debugging
export const APP_LOGS = [];
const MAX_LOG_ENTRIES = 250;

function formatLogEntry(level, args) {
  const now = new Date();
  const time = now.toTimeString().split(' ')[0] + '.' + String(now.getMilliseconds()).padStart(3, '0');
  const msg = args.map(arg => {
    if (arg instanceof Error) {
      return `${arg.name}: ${arg.message}${arg.stack ? '\n' + arg.stack : ''}`;
    }
    if (typeof arg === 'object' && arg !== null) {
      try {
        return JSON.stringify(arg);
      } catch (e) {
        return String(arg);
      }
    }
    return String(arg);
  }).join(' ');
  return `[${time}] [${level}] ${msg}`;
}

const origLog = console.log.bind(console);
const origWarn = console.warn.bind(console);
const origError = console.error.bind(console);

console.log = (...args) => {
  origLog(...args);
  APP_LOGS.push(formatLogEntry('LOG', args));
  if (APP_LOGS.length > MAX_LOG_ENTRIES) APP_LOGS.shift();
  window.dispatchEvent(new CustomEvent('app-log-updated'));
};

console.warn = (...args) => {
  origWarn(...args);
  APP_LOGS.push(formatLogEntry('WARN', args));
  if (APP_LOGS.length > MAX_LOG_ENTRIES) APP_LOGS.shift();
  window.dispatchEvent(new CustomEvent('app-log-updated'));
};

console.error = (...args) => {
  origError(...args);
  APP_LOGS.push(formatLogEntry('ERROR', args));
  if (APP_LOGS.length > MAX_LOG_ENTRIES) APP_LOGS.shift();
  window.dispatchEvent(new CustomEvent('app-log-updated'));
};

window.addEventListener('error', (event) => {
  console.error(`Uncaught error: ${event.message} at ${event.filename}:${event.lineno}`);
});

window.addEventListener('unhandledrejection', (event) => {
  console.error(`Unhandled Promise rejection: ${event.reason}`);
});

class SurvivalApp {
  constructor() {
    this.currentLanguage = detectInitialLanguage();
    this.api = new LLMClient();
    this.db = new GuidesDB();
    this.emergency = new EmergencyManager(this);
    this.rag = new RAGEngine(this.db, this.emergency);
    this.arch = new ArchitectureDetector();

    this.activeTab = 'chat';
    this.chatHistory = []; // { role: 'user'|'assistant', content: string }
    this.currentAbortController = null;
    this.deferredInstallPrompt = null;
    this.isDownloadingGuides = false;
    this.isGenerating = false;
    this.isUserAborted = false;
    this.swRegistration = null;
    this.waitingWorker = null;
    this.isCheckingUpdates = false;
    this.updateStatusKey = 'update_status_ready';

    this.init();
  }

  async init() {
    console.log(`[Survival LLM ${APP_VERSION}] Démarrage PWA (Langue: ${this.currentLanguage.toUpperCase()} • MAJ non-bloquante)...`);
    updateDOMTranslations(this.currentLanguage);
    this.setupLanguageUI();
    this.setupUpdateUI();
    this.setupServiceWorker();
    this.setupInstallPrompt();
    this.setupTabs();
    this.setupSettingsUI();
    this.setupLogsUI();
    this.setupChatUI();
    this.setupGuidesUI();
    this.setupStorageUI();

    // Load emergency protocols
    await this.emergency.loadProtocols();
    this.emergency.renderEmergencyGrid(document.getElementById('sos-container'));

    // Load offline guides database
    await this.db.init();
    this.renderGuidesThemeSelector();
    this.searchAndRenderGuides();

    // Check storage & offline status
    await this.updateStorageStatusUI();
    this.checkInitialStoragePrompt();

    // Check network status
    this.updateOnlineStatus();
    window.addEventListener('online', () => {
      this.updateOnlineStatus();
      // Non-blocking background check when connection returns
      this.checkForAppUpdates(false);
    });
    window.addEventListener('offline', () => {
      this.updateOnlineStatus();
      this.setUpdateStatusKey('update_status_offline');
    });

    // Detect hardware architecture & WebGPU capabilities, and auto-select optimal LLM model
    this.initArchitectureDisplay();
    const hwProfile = await this.api.webgpu.autoSelectOptimalModel();
    this.renderWebGPUHardwareProfileUI(hwProfile);

    // Update engine badge
    await this.updateEngineDisplayUI();

    window.addEventListener('webgpu-ready', () => {
      this.updateEngineDisplayUI();
      this.updateStorageStatusUI();
    });

    // Auto-mount WebGPU from permanent local cache at startup (or auto-cache once on first online boot)
    this.autoInitWebGPU();
  }

  setupLanguageUI() {
    this.updateLangToggleUI();
    const btn = document.getElementById('btn-lang-toggle');
    if (btn) {
      btn.addEventListener('click', () => {
        const nextLang = this.currentLanguage === 'fr' ? 'en' : 'fr';
        this.setLanguage(nextLang);
      });
    }
  }

  updateLangToggleUI() {
    const flagEl = document.getElementById('lang-flag-icon');
    const labelEl = document.getElementById('lang-label-text');
    const btnEl = document.getElementById('btn-lang-toggle');
    if (this.currentLanguage === 'en') {
      if (flagEl) flagEl.textContent = '🇫🇷';
      if (labelEl) labelEl.textContent = 'FR';
      if (btnEl) btnEl.title = 'Basculer en français / Switch to French';
    } else {
      if (flagEl) flagEl.textContent = '🇬🇧';
      if (labelEl) labelEl.textContent = 'EN';
      if (btnEl) btnEl.title = 'Switch to English / Basculer en anglais';
    }
  }

  setLanguage(lang) {
    if (lang !== 'fr' && lang !== 'en') return;
    this.currentLanguage = lang;
    setLanguage(lang);
    this.updateLangToggleUI();
    this.renderWelcomeScreen();
    if (this.emergency) {
      const sosContainer = document.getElementById('sos-container');
      if (sosContainer) this.emergency.renderEmergencyGrid(sosContainer);
    }
    this.renderGuidesThemeSelector();
    this.searchAndRenderGuides();
    this.updateEngineDisplayUI();
    this.updateOnlineStatus();
    this.setUpdateStatusKey(this.updateStatusKey || 'update_status_ready');

    const sysPromptInput = document.getElementById('setting-system-prompt');
    if (sysPromptInput && (!sysPromptInput.value || sysPromptInput.value.includes('Survival LLM'))) {
      sysPromptInput.value = this.api.getDefaultSystemPrompt(lang);
    }
  }

  renderWelcomeScreen() {
    const container = document.getElementById('chat-messages');
    if (!container) return;
    // Only render welcome screen if there is no chat history
    if (this.chatHistory && this.chatHistory.length > 0) return;

    const lang = this.currentLanguage;
    container.innerHTML = `
      <div class="chat-welcome">
        <div class="welcome-icon">🛡️</div>
        <h3>${escapeHtml(t('welcome_title', lang))}</h3>
        <p id="chat-engine-desc">${escapeHtml(t('welcome_desc', lang))}</p>
        <div class="quick-prompts">
          <button class="btn-prompt-chip" data-q="${escapeHtml(t('chip_water_q', lang))}">${escapeHtml(t('chip_water', lang))}</button>
          <button class="btn-prompt-chip" data-q="${escapeHtml(t('chip_bleeding_q', lang))}">${escapeHtml(t('chip_bleeding', lang))}</button>
          <button class="btn-prompt-chip" data-q="${escapeHtml(t('chip_shelter_q', lang))}">${escapeHtml(t('chip_shelter', lang))}</button>
          <button class="btn-prompt-chip" data-q="${escapeHtml(t('chip_botulism_q', lang))}">${escapeHtml(t('chip_botulism', lang))}</button>
        </div>
      </div>
    `;
    this.attachQuickPrompts();
  }

  renderWebGPUHardwareProfileUI(profile) {
    if (!profile) return;

    const tierBadge = document.getElementById('webgpu-hw-tier-badge');
    const gpuNameEl = document.getElementById('webgpu-hw-gpu-name');
    const vramLimitsEl = document.getElementById('webgpu-hw-vram-limits');
    const recModelEl = document.getElementById('webgpu-hw-recommended-model');
    const reasonEl = document.getElementById('webgpu-hw-reason');
    const webgpuModelSel = document.getElementById('setting-webgpu-model');

    if (tierBadge) {
      tierBadge.textContent = profile.tierLabel;
      tierBadge.className = profile.supported ? 'badge-pill badge-success' : 'badge-pill badge-warning';
    }
    if (gpuNameEl) {
      gpuNameEl.textContent = `${profile.gpuDescription} • Calcul 16-bit (FP16): ${profile.hasF16 ? 'Oui ✅' : 'Non'}`;
    }
    if (vramLimitsEl) {
      vramLimitsEl.textContent = `Buffer GPU Max: ${profile.maxBufferMB} Mo • Binding Tenseur: ${profile.maxStorageBindingMB} Mo • RAM: ~${profile.ramGB} Go (${profile.cpuCores} cœurs CPU)`;
    }

    const recObj = WEBGPU_MODELS.find(m => m.id === profile.recommendedModel);
    if (recModelEl) {
      recModelEl.textContent = recObj ? `${recObj.name} (~${recObj.sizeMB} Mo • ${recObj.vramMB} Mo VRAM)` : profile.recommendedModel;
    }
    if (reasonEl) {
      reasonEl.textContent = profile.reason;
    }

    if (webgpuModelSel) {
      Array.from(webgpuModelSel.options).forEach(opt => {
        const mInfo = WEBGPU_MODELS.find(m => m.id === opt.value);
        if (!mInfo) return;
        let tag = '';
        if (opt.value === profile.recommendedModel) {
          tag = '⭐ OPTIMAL POUR CET APPAREIL';
        } else if (opt.value === profile.alternativeModel) {
          tag = '✅ Compatible avec cet appareil';
        } else if (profile.isMobile && (opt.value.includes('Llama') || opt.value.includes('3B'))) {
          tag = '⚠️ Réservé PC (Risque saturation VRAM mobile)';
        } else {
          tag = '✅ Compatible';
        }
        opt.textContent = `${mInfo.name} (${tag} • ~${mInfo.sizeMB} Mo • ${mInfo.vramMB} Mo VRAM)`;
      });
      webgpuModelSel.value = this.api.webgpu.currentModel;
    }
  }

  async autoInitWebGPU() {
    if (this.api.engineMode !== 'webgpu') return;

    try {
      const targetModel = this.api.webgpu.currentModel;
      const isCached = await this.api.webgpu.isModelCached(targetModel);
      const topBadge = document.getElementById('engine-mode-badge');

      if (isCached) {
        console.log(`[WebGPU v3.1] Modèle ${targetModel} déjà en cache permanent : montage automatique en VRAM au démarrage (0 Mo réseau)...`);
        if (topBadge) {
          topBadge.textContent = '⚡ WebGPU Hors-Ligne (Init GPU...)';
          topBadge.className = 'badge-pill badge-primary';
        }
        await this.api.webgpu.loadModel(targetModel, (report) => {
          if (topBadge && report.percent < 100) {
            topBadge.textContent = `⚡ WebGPU Cache -> GPU (${report.percent}%)`;
          }
        });
        await this.updateEngineDisplayUI();
        await this.updateStorageStatusUI();
      } else if (navigator.onLine) {
        const probe = await this.checkGitHubReachable(2500);
        if (!probe.reachable) {
          console.log('[WebGPU v3.5] GitHub / réseau inaccessible : téléchargement initial différé sans blocage.');
          await this.updateEngineDisplayUI();
          return;
        }
        console.log(`[WebGPU v3.5] 1ère utilisation en ligne : téléchargement automatique unique des ressources WebGPU (${targetModel}) vers le cache permanent...`);
        if (topBadge) {
          topBadge.textContent = '📥 WebGPU : Mise en cache unique (0%)';
          topBadge.className = 'badge-pill badge-warning';
        }
        await this.api.webgpu.loadModel(targetModel, (report) => {
          if (topBadge) {
            topBadge.textContent = `📥 WebGPU Cache 1ère fois (${report.percent}%)`;
          }
        });
        await this.updateEngineDisplayUI();
        await this.updateStorageStatusUI();
      }
    } catch (err) {
      console.warn('[WebGPU v3.1] Auto-init en arrière-plan différé:', err.message);
      await this.updateEngineDisplayUI();
    }
  }

  /* ---------------- Non-blocking Update Checker & Service Worker ---------------- */

  setUpdateStatusKey(key) {
    this.updateStatusKey = key;
    const statusEl = document.getElementById('app-update-status');
    if (statusEl) {
      statusEl.textContent = `${APP_VERSION} • ${t(key, this.currentLanguage)}`;
    }
  }

  showUpdateBanner(messageKey = 'update_banner_msg') {
    const banner = document.getElementById('update-available-banner');
    const textEl = document.getElementById('update-banner-text');
    if (textEl) textEl.textContent = t(messageKey, this.currentLanguage);
    if (banner) banner.style.display = 'flex';
  }

  setupUpdateUI() {
    const applyBtn = document.getElementById('btn-apply-app-update');
    const dismissBtn = document.getElementById('btn-dismiss-app-update');
    const checkBtn = document.getElementById('btn-check-updates');

    if (applyBtn) {
      applyBtn.addEventListener('click', () => {
        if (this.waitingWorker) {
          this.waitingWorker.postMessage({ type: 'SKIP_WAITING' });
        }
        window.location.reload();
      });
    }

    if (dismissBtn) {
      dismissBtn.addEventListener('click', () => {
        const banner = document.getElementById('update-available-banner');
        if (banner) banner.style.display = 'none';
      });
    }

    if (checkBtn) {
      checkBtn.addEventListener('click', async () => {
        checkBtn.disabled = true;
        try {
          await this.checkForAppUpdates(true);
        } finally {
          checkBtn.disabled = false;
        }
      });
    }

    this.setUpdateStatusKey(navigator.onLine ? 'update_status_ready' : 'update_status_offline');
  }

  /**
   * Tests actual reachability of GitHub Pages (bypassing SW Cache-First via HEAD)
   * with a strict timeout and captive-portal protection.
   * Never throws and returns immediately in Airplane Mode.
   */
  async checkGitHubReachable(timeoutMs = 3000) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { reachable: false, reason: 'offline' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      // HEAD requests bypass sw.js (method !== 'GET') so this tests real network / GitHub availability
      const res = await fetch(`./sw.js?_probe=${Date.now()}`, {
        method: 'HEAD',
        cache: 'no-store',
        signal: controller.signal
      });
      if (!res.ok) {
        return { reachable: false, reason: `http_${res.status}` };
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.includes('javascript')) {
        return { reachable: false, reason: 'captive_portal' };
      }
      return { reachable: true };
    } catch (err) {
      return {
        reachable: false,
        reason: err.name === 'AbortError' ? 'timeout' : 'network_error'
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Checks for PWA updates ONLY if online and GitHub is actually reachable.
   * Never blocks app startup, UI, or offline usage when in Airplane Mode or if GitHub is down.
   */
  async checkForAppUpdates(manual = false) {
    if (this.isCheckingUpdates) return;

    if (!navigator.onLine) {
      this.setUpdateStatusKey('update_status_offline');
      if (manual) {
        console.log('[Mise à jour] Mode avion / hors-ligne : vérification ignorée.');
      }
      return;
    }

    this.isCheckingUpdates = true;
    if (manual) {
      this.setUpdateStatusKey('update_status_checking');
    }

    try {
      const probe = await this.checkGitHubReachable(3000);
      if (!probe.reachable) {
        this.setUpdateStatusKey('update_status_github_down');
        console.warn(`[Mise à jour] GitHub indisponible (${probe.reason}) : utilisation hors-ligne maintenue sans blocage.`);
        return;
      }

      if (!('serviceWorker' in navigator)) {
        this.setUpdateStatusKey('update_status_uptodate');
        return;
      }

      let reg = this.swRegistration || (await navigator.serviceWorker.getRegistration('./sw.js'));
      if (!reg) {
        reg = await Promise.race([
          navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('register_timeout')), 5000))
        ]);
        this._watchSWRegistration(reg);
      }

      // Race reg.update() against a 5s timeout so a mid-check drop never hangs
      await Promise.race([
        reg.update(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('update_timeout')), 5000))
      ]);

      if (reg.waiting) {
        this.waitingWorker = reg.waiting;
        this.setUpdateStatusKey('update_status_available');
        this.showUpdateBanner();
      } else if (!reg.installing) {
        this.setUpdateStatusKey('update_status_uptodate');
      }
    } catch (err) {
      this.setUpdateStatusKey('update_status_skipped');
      console.warn(`[Mise à jour] Vérification ignorée (${err.message}) : mode autonome maintenu.`);
    } finally {
      this.isCheckingUpdates = false;
    }
  }

  _watchSWRegistration(reg) {
    if (!reg || this.swRegistration === reg) return;
    this.swRegistration = reg;

    const hasController = Boolean(navigator.serviceWorker.controller);
    if (reg.waiting && hasController) {
      this.waitingWorker = reg.waiting;
      this.setUpdateStatusKey('update_status_available');
      this.showUpdateBanner();
    }

    reg.addEventListener('updatefound', () => {
      const newWorker = reg.installing;
      if (!newWorker) return;
      newWorker.addEventListener('statechange', () => {
        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
          this.waitingWorker = newWorker;
          this.setUpdateStatusKey('update_status_available');
          this.showUpdateBanner();
        }
      });
    });
  }

  async setupServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    const hadController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // Never force-reload mid-session if offline, generating, or loading WebGPU!
      // Notify cleanly with a non-blocking banner if an older controller was replaced.
      if (hadController) {
        this.setUpdateStatusKey('update_status_available');
        this.showUpdateBanner();
      }
    });

    if (!navigator.onLine) {
      this.setUpdateStatusKey('update_status_offline');
    }

    try {
      // Reuse existing registration immediately with ZERO network requests when offline or GitHub is unreachable
      const existingReg = await navigator.serviceWorker.getRegistration('./sw.js');
      if (existingReg) {
        console.log('ServiceWorker active (offline-ready) with scope:', existingReg.scope);
        this._watchSWRegistration(existingReg);
        // Only check GitHub for updates asynchronously in background after boot
        setTimeout(() => {
          this.checkForAppUpdates(false);
        }, 1500);
        return;
      }

      // First-time visit: defer registration cleanly in Airplane Mode
      if (!navigator.onLine) {
        console.log('[Mise à jour] Mode avion : enregistrement ServiceWorker différé.');
        return;
      }

      const probe = await this.checkGitHubReachable(3000);
      if (!probe.reachable) {
        this.setUpdateStatusKey('update_status_github_down');
        return;
      }

      const reg = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
      console.log('ServiceWorker registered with scope:', reg.scope);
      this._watchSWRegistration(reg);
      this.setUpdateStatusKey('update_status_uptodate');
    } catch (err) {
      console.warn('ServiceWorker setup bypassed:', err);
      this.setUpdateStatusKey('update_status_ready');
    }
  }

  setupInstallPrompt() {
    const installBtn = document.getElementById('btn-install-pwa');
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredInstallPrompt = e;
      if (installBtn) {
        installBtn.style.display = 'inline-flex';
      }
    });

    if (installBtn) {
      installBtn.addEventListener('click', async () => {
        if (!this.deferredInstallPrompt) return;
        this.deferredInstallPrompt.prompt();
        const { outcome } = await this.deferredInstallPrompt.userChoice;
        if (outcome === 'accepted') {
          installBtn.style.display = 'none';
        }
        this.deferredInstallPrompt = null;
      });
    }
  }

  updateOnlineStatus() {
    const badge = document.getElementById('status-badge');
    if (!badge) return;
    const isEn = this.currentLanguage === 'en';
    if (navigator.onLine) {
      badge.textContent = isEn ? 'Online' : 'En ligne';
      badge.className = 'status-badge online';
    } else {
      badge.textContent = isEn ? 'Offline (Airplane)' : 'Hors-ligne (Avion)';
      badge.className = 'status-badge offline';
    }
  }

  async updateEngineDisplayUI() {
    const topBadge = document.getElementById('engine-mode-badge');
    const activeBadge = document.getElementById('active-engine-badge');
    const chatDesc = document.getElementById('chat-engine-desc');
    const isEn = this.currentLanguage === 'en';

    const mode = this.api.engineMode;
    let label = '';
    let pillClass = 'badge-pill badge-primary';
    let desc = '';

    if (mode === 'webgpu') {
      const isReady = this.api.webgpu.isLoaded;
      const isCached = isReady || await this.api.webgpu.isModelCached();
      if (isReady) {
        label = isEn ? '⚡ WebGPU Ready (100% Offline) ✅' : '⚡ WebGPU Prêt (100% Hors-Ligne) ✅';
        pillClass = 'badge-pill badge-success';
        desc = isEn
          ? 'Active AI Engine: <strong>Embedded WebGPU (Ready in VRAM • 100% Offline)</strong> — all resources stored in permanent local cache, zero network required.'
          : 'Moteur IA actif : <strong>WebGPU Embarqué (Prêt en VRAM • 100% Hors-Ligne)</strong> — toutes les ressources sont en cache local permanent, zéro réseau requis.';
      } else if (isCached) {
        label = isEn ? '⚡ WebGPU Cached (Offline) ✅' : '⚡ WebGPU En Cache (Hors-Ligne) ✅';
        pillClass = 'badge-pill badge-success';
        desc = isEn
          ? 'Active AI Engine: <strong>Embedded WebGPU (Permanent Cache)</strong> — all weights are downloaded and run 100% offline.'
          : 'Moteur IA actif : <strong>WebGPU Embarqué (En Cache Permanent)</strong> — toutes les ressources sont téléchargées et fonctionnent 100% hors-ligne.';
      } else {
        label = '⚡ WebGPU In-Browser';
        pillClass = 'badge-pill badge-primary';
        desc = isEn
          ? 'Active AI Engine: <strong>Embedded WebGPU</strong> (runs directly on device GPU, 100% offline after one-time download).'
          : 'Moteur IA actif : <strong>WebGPU Embarqué</strong> (s\'exécute directement sur le GPU de votre appareil, 100% hors-ligne après le 1er téléchargement unique).';
      }
    } else if (mode === 'ollama') {
      label = isEn ? '📱 Ollama Local (11434)' : '📱 Ollama Local (11434)';
      pillClass = 'badge-pill badge-primary';
      desc = isEn
        ? 'Active AI Engine: <strong>Ollama / llama.cpp</strong> (port 11434 via Termux or PC).'
        : 'Moteur IA actif : <strong>Ollama / llama.cpp</strong> (port 11434 via Termux ou PC distant).';
    } else {
      label = isEn ? '🤖 Local API (8080)' : '🤖 Serveur API (8080)';
      pillClass = 'badge-pill badge-neutral';
      desc = isEn
        ? 'Active AI Engine: <strong>OpenAI-Compatible Server</strong> (PocketPal / LocalAI).'
        : 'Moteur IA actif : <strong>Serveur Compatible OpenAI</strong> (PocketPal / LocalAI).';
    }

    if (topBadge) {
      topBadge.textContent = label;
      topBadge.className = pillClass;
    }
    if (activeBadge) {
      activeBadge.textContent = label;
      activeBadge.className = pillClass;
    }
    if (chatDesc) {
      chatDesc.innerHTML = desc;
    }
  }

  /* ---------------- Storage Management ---------------- */

  async updateStorageStatusUI() {
    const stats = await this.db.getStorageStats();
    const isWebGPUCached = await this.api.webgpu.isModelCached();
    const modeBadge = document.getElementById('storage-mode-badge');
    const statusPill = document.getElementById('storage-status-pill');
    const usageText = document.getElementById('storage-usage-text');
    const quotaText = document.getElementById('storage-quota-text');
    const meterFill = document.getElementById('storage-meter-fill');
    const persistHint = document.getElementById('storage-persistence-hint');
    const promptDeviceStats = document.getElementById('prompt-device-stats');

    const isFullGuides = stats.isFullOffline;

    if (modeBadge) {
      if (isFullGuides && isWebGPUCached) {
        modeBadge.textContent = 'Full Hors-Ligne (Guides + IA) ✅';
        modeBadge.className = 'badge-pill badge-success';
      } else if (isFullGuides || isWebGPUCached) {
        modeBadge.textContent = isWebGPUCached
          ? 'IA Hors-Ligne Prête ✅'
          : 'Guides Hors-Ligne (16 Mo) ✅';
        modeBadge.className = 'badge-pill badge-success';
      } else {
        modeBadge.textContent = 'Mode Partiel (1.5 Mo) ⚠️';
        modeBadge.className = 'badge-pill badge-warning';
      }
    }

    if (statusPill) {
      if (isFullGuides && isWebGPUCached) {
        statusPill.textContent = '100% Hors-Ligne (670 guides + IA WebGPU)';
        statusPill.className = 'badge-pill badge-success';
      } else if (isFullGuides) {
        statusPill.textContent = 'Guides prêts (IA WebGPU à mettre en cache)';
        statusPill.className = 'badge-pill badge-warning';
      } else {
        statusPill.textContent = 'Partiel (Index + SOS)';
        statusPill.className = 'badge-pill badge-warning';
      }
    }

    if (usageText) {
      usageText.textContent = `Stockage PWA : ${stats.usageMB} Mo utilisés`;
    }
    if (quotaText) {
      if (stats.availableMB > 1024) {
        const gb = (stats.availableMB / 1024).toFixed(1);
        quotaText.textContent = `Disque libre : ~${gb} Go`;
      } else {
        quotaText.textContent = `Disque libre : ~${stats.availableMB} Mo`;
      }
    }

    if (meterFill) {
      meterFill.style.width = `${Math.max(2, stats.percent)}%`;
    }

    if (persistHint) {
      persistHint.textContent = stats.persisted
        ? '🔒 Stockage persistant accordé (Android ne supprimera pas vos guides).'
        : '⚠️ Stockage persistant non verrouillé (cliquez pour sécuriser les données).';
    }

    if (promptDeviceStats) {
      const avail = stats.availableMB > 1024 ? `${(stats.availableMB / 1024).toFixed(1)} Go` : `${stats.availableMB} Mo`;
      promptDeviceStats.innerHTML = `<strong>Capacité testée :</strong> ${avail} libres sur votre appareil • <em>Requis pour Full : ~16 Mo</em>`;
    }

    return stats;
  }

  async checkInitialStoragePrompt() {
    const hasPrompted = localStorage.getItem('storage_prompt_shown');
    const isFull = await this.db.isFullOfflineReady();

    if (!hasPrompted && !isFull) {
      const modal = document.getElementById('storage-prompt-modal');
      if (modal && typeof modal.showModal === 'function') {
        modal.showModal();
      }
    }
  }

  setupStorageUI() {
    const promptModal = document.getElementById('storage-prompt-modal');
    const btnPromptFull = document.getElementById('btn-prompt-download-full');
    const btnPromptPartial = document.getElementById('btn-prompt-keep-partial');
    const btnDownloadFull = document.getElementById('btn-download-full-offline');
    const btnSwitchPartial = document.getElementById('btn-switch-partial-mode');
    const btnReqPersistence = document.getElementById('btn-request-persistence');

    if (btnPromptFull) {
      btnPromptFull.addEventListener('click', async () => {
        await this.triggerFullDownload('prompt');
      });
    }

    if (btnPromptPartial) {
      btnPromptPartial.addEventListener('click', () => {
        localStorage.setItem('storage_prompt_shown', 'true');
        localStorage.setItem('storage_offline_mode', 'partial');
        if (promptModal) promptModal.close();
        this.updateStorageStatusUI();
      });
    }

    if (btnDownloadFull) {
      btnDownloadFull.addEventListener('click', async () => {
        await this.triggerFullDownload('settings');
      });
    }

    if (btnSwitchPartial) {
      btnSwitchPartial.addEventListener('click', async () => {
        if (confirm('Voulez-vous libérer le cache des 670 guides intégraux et revenir au Mode Partiel (~1.5 Mo) ?')) {
          await this.db.clearFullGuidesCache();
          await this.updateStorageStatusUI();
          this.searchAndRenderGuides();
          alert('Mode Partiel activé. Les résumés et fiches SOS restent disponibles hors-ligne.');
        }
      });
    }

    if (btnReqPersistence) {
      btnReqPersistence.addEventListener('click', async () => {
        const granted = await this.db.requestPersistence();
        if (granted) {
          alert('✅ Stockage persistant accordé par le système !');
        } else {
          alert('ℹ️ Persistance automatique gérée par le navigateur.');
        }
        await this.updateStorageStatusUI();
      });
    }
  }

  async triggerFullDownload(source = 'settings') {
    if (this.isDownloadingGuides) return;
    this.isDownloadingGuides = true;

    const progressContainer = source === 'prompt'
      ? document.getElementById('prompt-download-progress-container')
      : document.getElementById('storage-download-progress-container');
    const statusText = source === 'prompt'
      ? document.getElementById('prompt-progress-status-text')
      : document.getElementById('storage-progress-status-text');
    const percentText = source === 'prompt'
      ? document.getElementById('prompt-progress-percent-text')
      : document.getElementById('storage-progress-percent-text');
    const fillEl = source === 'prompt'
      ? document.getElementById('prompt-download-fill')
      : document.getElementById('storage-download-fill');

    if (progressContainer) progressContainer.style.display = 'block';

    try {
      // Étape 1 : Téléchargement des 670 guides complets hors-ligne (16 Mo)
      await this.db.downloadAllGuides((info) => {
        if (statusText) statusText.textContent = `[1/2 Guides] ${info.status}`;
        if (percentText) percentText.textContent = `${Math.round(info.percent * 0.3)}%`;
        if (fillEl) fillEl.style.width = `${Math.round(info.percent * 0.3)}%`;
      });

      // Étape 2 : Téléchargement unique & verrouillage de toutes les ressources WebGPU (WASM, Config, Tokenizer, Poids)
      if (this.api.engineMode === 'webgpu') {
        const targetModel = this.api.webgpu.currentModel;
        if (statusText) statusText.textContent = `[2/2 IA WebGPU] Vérification et mise en cache permanente de ${targetModel}...`;
        await this.api.webgpu.loadModel(targetModel, (report) => {
          const totalPct = 30 + Math.round((report.percent || 0) * 0.7);
          if (statusText) {
            statusText.textContent = report.fromCache
              ? `[2/2 IA WebGPU] Lecture du cache local vers VRAM (${report.percent}%)`
              : `[2/2 IA WebGPU] Téléchargement unique hors-ligne (${report.percent}%)`;
          }
          if (percentText) percentText.textContent = `${totalPct}%`;
          if (fillEl) fillEl.style.width = `${totalPct}%`;
        });
      }

      if (percentText) percentText.textContent = '100%';
      if (fillEl) fillEl.style.width = '100%';
      if (statusText) statusText.textContent = '✅ Pack 100% Hors-Ligne (670 Guides + IA WebGPU) verrouillé !';

      localStorage.setItem('storage_prompt_shown', 'true');
      localStorage.setItem('storage_offline_mode', 'full');
      await this.updateEngineDisplayUI();
      await this.updateStorageStatusUI();

      setTimeout(() => {
        if (progressContainer) progressContainer.style.display = 'none';
        if (source === 'prompt') {
          const modal = document.getElementById('storage-prompt-modal');
          if (modal) modal.close();
        }
        alert('🎉 Mode 100% Full Hors-Ligne activé ! Les 670 guides ET toutes les ressources WebGPU sont enregistrés de façon permanente sur votre appareil (utilisables en mode avion sans aucun rechargement).');
      }, 800);

    } catch (err) {
      console.error('Download error:', err);
      if (statusText) statusText.textContent = `Erreur: ${err.message}`;
      alert(`Erreur lors du téléchargement hors-ligne : ${err.message}\nVérifiez votre connexion Internet pour le téléchargement initial unique.`);
    } finally {
      this.isDownloadingGuides = false;
    }
  }

  /* ---------------- Architecture & Target Engine ---------------- */

  async initArchitectureDisplay() {
    try {
      const archInfo = await this.arch.detect();
      const devName = document.getElementById('arch-device-name');
      const cpuName = document.getElementById('arch-cpu-name');
      const engineName = document.getElementById('arch-engine-name');
      const cmdText = document.getElementById('arch-cmd-text');
      const copyBtn = document.getElementById('btn-copy-arch-cmd');

      if (devName) {
        devName.textContent = archInfo.model || `${archInfo.platform} (${archInfo.arch})`;
      }
      if (cpuName) {
        cpuName.textContent = `${archInfo.arch.toUpperCase()} (${archInfo.bitness} bits)`;
      }
      if (engineName) {
        engineName.textContent = archInfo.engine.ollamaBinary;
      }

      if (cmdText && archInfo.engine.launchCommands && archInfo.engine.launchCommands[0]) {
        cmdText.textContent = archInfo.engine.launchCommands[0].cmd;
      }

      if (copyBtn && cmdText) {
        copyBtn.addEventListener('click', () => {
          navigator.clipboard.writeText(cmdText.textContent).then(() => {
            copyBtn.textContent = '✅ Copié !';
            setTimeout(() => { copyBtn.textContent = '📋 Copier'; }, 2000);
          });
        });
      }

    } catch (e) {
      console.warn('Erreur détection architecture:', e);
    }
  }

  /* ---------------- Tabs Navigation ---------------- */

  setupTabs() {
    const navButtons = document.querySelectorAll('.nav-tab-btn');
    navButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        const targetTab = btn.getAttribute('data-tab');
        this.switchTab(targetTab);
      });
    });
  }

  switchTab(tabName) {
    this.activeTab = tabName;
    document.querySelectorAll('.tab-view').forEach(view => {
      view.classList.toggle('active', view.id === `tab-${tabName}`);
    });
    document.querySelectorAll('.nav-tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
    });

    if (tabName === 'chat') {
      this.scrollChatToBottom();
    } else if (tabName === 'settings') {
      this.updateStorageStatusUI();
      if (typeof this.updateLogsDisplay === 'function') {
        this.updateLogsDisplay();
      }
    }
  }

  /* ---------------- In-App Logs & Diagnostics UI ---------------- */

  setupLogsUI() {
    const logsViewer = document.getElementById('app-logs-viewer');
    const btnRefreshLogs = document.getElementById('btn-refresh-logs');
    const btnCopyLogs = document.getElementById('btn-copy-logs');
    const btnClearLogs = document.getElementById('btn-clear-logs');

    this.updateLogsDisplay = () => {
      if (!logsViewer) return;
      if (APP_LOGS.length === 0) {
        logsViewer.textContent = 'Aucun log enregistré pour le moment.';
      } else {
        logsViewer.textContent = APP_LOGS.join('\n');
        logsViewer.scrollTop = logsViewer.scrollHeight;
      }
    };

    if (btnRefreshLogs) {
      btnRefreshLogs.addEventListener('click', () => {
        this.updateLogsDisplay();
      });
    }

    if (btnCopyLogs) {
      btnCopyLogs.addEventListener('click', () => {
        const text = APP_LOGS.join('\n');
        navigator.clipboard.writeText(text).then(() => {
          btnCopyLogs.textContent = '✅ Copié';
          setTimeout(() => { btnCopyLogs.textContent = '📋 Copier'; }, 2000);
        }).catch(() => {
          alert('Impossible d\'accéder au presse-papier.');
        });
      });
    }

    if (btnClearLogs) {
      btnClearLogs.addEventListener('click', () => {
        APP_LOGS.length = 0;
        this.updateLogsDisplay();
      });
    }

    window.addEventListener('app-log-updated', () => {
      if (this.activeTab === 'settings') {
        this.updateLogsDisplay();
      }
    });

    this.updateLogsDisplay();
  }

  /* ---------------- Chat UI & Streaming ---------------- */

  setupChatUI() {
    const form = document.getElementById('chat-form');
    const input = document.getElementById('chat-input');
    const stopBtn = document.getElementById('btn-stop-chat');
    const clearBtn = document.getElementById('btn-clear-chat');
    const ragToggle = document.getElementById('toggle-rag-checkbox');

    if (ragToggle) {
      ragToggle.checked = this.rag.enabled;
      ragToggle.addEventListener('change', () => {
        this.rag.setEnabled(ragToggle.checked);
      });
    }

    if (form && input) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (this.isGenerating) return;
        const text = input.value.trim();
        if (!text) return;
        input.value = '';
        this.sendChatMessage(text);
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (this.isGenerating) return;
          form.dispatchEvent(new Event('submit'));
        }
      });
    }

    if (stopBtn) {
      stopBtn.addEventListener('click', () => {
        console.log('[Chat] Action utilisateur : clic sur le bouton Arrêter la génération.');
        this.isUserAborted = true;
        if (this.currentAbortController) {
          this.currentAbortController.abort();
          this.currentAbortController = null;
        }
        this.setGenerating(false);
      });
    }

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        if (confirm(t('chat_clear_confirm', this.currentLanguage))) {
          this.chatHistory = [];
          this.renderWelcomeScreen();
        }
      });
    }

    this.renderWelcomeScreen();
  }

  attachQuickPrompts() {
    document.querySelectorAll('.btn-prompt-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        const q = chip.getAttribute('data-q');
        if (q) {
          this.sendChatMessage(q);
        }
      });
    });
  }

  setGenerating(isGenerating) {
    this.isGenerating = isGenerating;
    const sendBtn = document.getElementById('btn-send-chat');
    const stopBtn = document.getElementById('btn-stop-chat');
    const input = document.getElementById('chat-input');

    if (sendBtn) sendBtn.style.display = isGenerating ? 'none' : 'inline-flex';
    if (stopBtn) stopBtn.style.display = isGenerating ? 'inline-flex' : 'none';
    if (input) input.disabled = isGenerating;
  }

  async sendChatMessage(text, forcedContext = '') {
    if (this.isGenerating) {
      console.warn('[Chat] Requête ignorée : une génération est déjà en cours.');
      return;
    }

    const messagesContainer = document.getElementById('chat-messages');
    
    const welcome = messagesContainer.querySelector('.chat-welcome');
    if (welcome) welcome.remove();

    this.isUserAborted = false;
    this.setGenerating(true);

    // Garde-fou automatique smartphone : empêche l'exécution de Llama 3.2 1B qui sature le GPU Adreno (Device was lost)
    const isMobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    if (this.api.engineMode === 'webgpu' && isMobile && (this.api.webgpu.currentModel.includes('Llama') || this.api.webgpu.currentModel.includes('3B'))) {
      console.warn('[Chat] Garde-fou mobile : Llama 3.2 sature le GPU Adreno. Bascule automatique vers SmolLM2 360M.');
      const smol = 'SmolLM2-360M-Instruct-q4f16_1-MLC';
      this.api.webgpu.currentModel = smol;
      this.api.saveSettings({ webgpuModel: smol });
      const sel = document.getElementById('setting-webgpu-model');
      if (sel) sel.value = smol;
      this.updateEngineDisplayUI();
    }

    // 1. Add User Message UI
    const userMsgEl = document.createElement('div');
    userMsgEl.className = 'chat-message message-user';
    userMsgEl.innerHTML = `
      <div class="msg-bubble">${escapeHtml(text)}</div>
    `;
    messagesContainer.appendChild(userMsgEl);
    this.scrollChatToBottom();

    // 2. Prepare Context (RAG) - compact mode when using WebGPU for ultra-fast mobile GPU prefill
    const isWebGPU = this.api.engineMode === 'webgpu';
    const lang = this.currentLanguage;
    let ragResult = { contextText: '', sources: [] };
    if (forcedContext) {
      ragResult.contextText = isWebGPU
        ? (lang === 'en'
            ? `SURVIVAL & FIRST AID DIRECTIVES :\n${forcedContext.slice(0, 350)}\n\nUSER QUESTION :\n${text}\n\nInstructions: Respond strictly in English in a concise, direct, and structured manner with numbered action steps (1, 2, 3) adhering strictly to these directives.`
            : `DIRECTIVES DE SURVIE ET SECOURS :\n${forcedContext.slice(0, 350)}\n\nQUESTION DE L'UTILISATEUR :\n${text}\n\nConsigne : Réponds exclusivement en français, de manière concise, directe et structurée par étapes d'action numérotées (1, 2, 3) en t'appuyant rigoureusement sur ces directives.`)
        : (lang === 'en'
            ? `--- OFFLINE SURVIVAL & FIRST AID DIRECTIVES ---\n${forcedContext}\n--- END OF DIRECTIVES ---\n\nUSER QUESTION :\n${text}\n\nInstructions: Respond strictly in English in a clear, concise, and structured manner with numbered action steps (1, 2, 3).`
            : `--- DIRECTIVES TECHNIQUES DE SURVIE HORS-LIGNE ---\n${forcedContext}\n--- FIN DES DIRECTIVES ---\n\nQUESTION DE L'UTILISATEUR :\n${text}\n\nConsigne : Réponds en français de manière claire, structurée et immédiatement applicable (étapes numérotées 1, 2, 3).`);
      ragResult.sources = [{ title: lang === 'en' ? 'Direct SOS Protocol' : 'Protocole SOS Direct', id: 0 }];
    } else if (this.rag.enabled) {
      try {
        ragResult = await this.rag.retrieveContext(text, isWebGPU, lang);
      } catch (err) {
        console.warn('RAG retrieval failed:', err);
      }
    }

    // Store final prompt in chatHistory so WebLLM multi-round KVCache prefix check matches on subsequent turns!
    const fullUserPrompt = ragResult.contextText ? ragResult.contextText : text;
    this.chatHistory.push({ role: 'user', content: fullUserPrompt });

    // 3. Create Assistant Message Element
    const assistantMsgEl = document.createElement('div');
    assistantMsgEl.className = 'chat-message message-assistant';

    let sourcesHtml = '';
    if (ragResult.sources.length) {
      const badges = ragResult.sources.map(s => `<span class="source-tag">${escapeHtml(s.title)}</span>`).join(' ');
      sourcesHtml = `<div class="msg-sources"><span class="sources-title">${escapeHtml(t('sources_consulted', lang))}</span> ${badges}</div>`;
    }

    const modelDisplayName = this.api.engineMode === 'webgpu' 
      ? `WebGPU (${(this.api.webgpu.currentModel || '').split('-')[0]})` 
      : this.api.model;

    assistantMsgEl.innerHTML = `
      <div class="msg-avatar">🛡️</div>
      <div class="msg-body">
        ${sourcesHtml}
        <div class="msg-bubble streaming-cursor">...</div>
        <div class="msg-footer">
          <span class="msg-model">${escapeHtml(modelDisplayName)}</span>
          <button class="btn-copy-msg" title="${escapeHtml(t('copy_btn_title', lang))}">📋</button>
        </div>
      </div>
    `;
    messagesContainer.appendChild(assistantMsgEl);
    this.scrollChatToBottom();

    const bubbleEl = assistantMsgEl.querySelector('.msg-bubble');
    const copyBtn = assistantMsgEl.querySelector('.btn-copy-msg');

    // 4. Construct messages array for LLM (keep last 6 turns to avoid context window overflow)
    const apiMessages = this.chatHistory.slice(-6).map(m => ({ ...m }));

    this.currentAbortController = new AbortController();
    const startTime = performance.now();

    try {
      let accumulatedText = '';
      let rafPending = false;
      const fullResponse = await this.api.streamChat(
        apiMessages,
        (token, currentFull) => {
          accumulatedText = currentFull;
          if (!rafPending) {
            rafPending = true;
            requestAnimationFrame(() => {
              rafPending = false;
              bubbleEl.innerHTML = renderMarkdown(accumulatedText);
              this.scrollChatToBottom();
            });
          }
        },
        this.currentAbortController.signal,
        (loadingProgress) => {
          const percent = loadingProgress.percent || 0;
          const isCached = !!loadingProgress.fromCache;
          const headerLabel = isCached
            ? '⚡ <strong>[WebGPU] Lecture du cache local hors-ligne vers le GPU...</strong>'
            : '📥 <strong>[WebGPU] 1er Téléchargement et mise en cache permanente...</strong>';
          const subLabel = isCached
            ? 'Chargement local en VRAM (0 Mo téléchargé depuis Internet)'
            : (loadingProgress.text || 'Téléchargement initial en cache...');
          bubbleEl.innerHTML = `
            <div class="webgpu-chat-loading-box">
              <div style="display: flex; justify-content: space-between; font-size: 0.82rem; margin-bottom: 6px;">
                <span>${headerLabel}</span>
                <span><strong>${percent}%</strong></span>
              </div>
              <div class="storage-progress-bar" style="height: 6px; margin-bottom: 6px;">
                <div class="progress-fill progress-fill-active" style="width: ${percent}%;"></div>
              </div>
              <div style="font-size: 0.74rem; color: var(--text-muted);">
                ${escapeHtml(subLabel)}
                <br/><em>(Écran maintenu allumé grâce au WakeLock)</em>
              </div>
            </div>
          `;
          this.scrollChatToBottom();
        }
      );

      bubbleEl.classList.remove('streaming-cursor');
      bubbleEl.innerHTML = renderMarkdown(fullResponse || accumulatedText || '*(Aucune réponse générée)*');
      
      this.chatHistory.push({ role: 'assistant', content: fullResponse || accumulatedText });

      const elapsed = ((performance.now() - startTime) / 1000).toFixed(1);
      const footerModel = assistantMsgEl.querySelector('.msg-model');
      if (footerModel) {
        footerModel.textContent = `${modelDisplayName} • ${elapsed}s`;
      }

      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(fullResponse || accumulatedText).then(() => {
          copyBtn.textContent = '✅';
          setTimeout(() => { copyBtn.textContent = '📋'; }, 2000);
        });
      });

    } catch (err) {
      bubbleEl.classList.remove('streaming-cursor');
      console.error('[Chat] Erreur interceptée dans sendChatMessage:', err);

      const errType = err.name || 'Erreur';
      const errMsg = err.message || String(err);

      if (this.isUserAborted) {
        bubbleEl.innerHTML += '<p class="text-muted"><em>[Génération arrêtée par l\'utilisateur]</em></p>';
      } else if (
        errMsg.includes('Device was lost') || 
        errMsg.includes('insufficient memory') || 
        errMsg.includes('Instance reference no longer exists') || 
        errMsg.includes('dropped in popErrorScope') ||
        errMsg.includes('Buffer was unmapped') ||
        errMsg.includes('mapAsync')
      ) {
        // Purge dead GPU instance and force auto-switch to SmolLM2
        const smolModel = 'SmolLM2-360M-Instruct-q4f16_1-MLC';
        this.api.saveSettings({ webgpuModel: smolModel });
        this.api.webgpu.currentModel = smolModel;
        this.api.webgpu.engine = null;
        this.api.webgpu.isLoaded = false;
        const sel = document.getElementById('setting-webgpu-model');
        if (sel) sel.value = smolModel;
        this.updateEngineDisplayUI();

        bubbleEl.innerHTML = `
          <div class="alert alert-error">
            <strong>⚠️ Saturation GPU Adreno (Device was lost) :</strong><br/>
            Le modèle <strong>${escapeHtml(modelDisplayName)}</strong> a dépassé le délai de calcul maximal autorisé par le pilote Vulkan d'Android (plus de 20s de calcul continu).
          </div>
          <div class="error-help">
            <p>💡 <strong>Bascule automatique effectuée :</strong></p>
            <p>L'application a automatiquement configuré le modèle <strong>SmolLM2 360M (~210 Mo)</strong>. Il ne requiert que <strong>376 Mo de VRAM</strong> et répond en quelques secondes sans aucun crash sur processeur Snapdragon / Adreno.</p>
            <button type="button" class="btn btn-primary btn-block" id="btn-quick-switch-smollm2" style="margin-top: 10px;">
              🚀 Répondre avec SmolLM2 360M (Recommandé Smartphone)
            </button>
          </div>
        `;
        const quickSwitchBtn = bubbleEl.querySelector('#btn-quick-switch-smollm2');
        if (quickSwitchBtn) {
          quickSwitchBtn.addEventListener('click', () => {
            quickSwitchBtn.textContent = '🔄 Lancement avec SmolLM2 en cours...';
            quickSwitchBtn.disabled = true;
            assistantMsgEl.remove();
            this.sendChatMessage(text, forcedContext);
          });
        }
      } else if (errMsg.includes('Cache.add') || errMsg.includes('network error') || errMsg.includes("Failed to execute 'add' on 'Cache'")) {
        bubbleEl.innerHTML = `
          <div class="alert alert-error">
            <strong>⚠️ Téléchargement WebGPU interrompu (Erreur réseau) :</strong><br/>
            Le téléchargement des poids du modèle depuis Hugging Face a été coupé (coupure réseau, micro-déconnexion ou mode avion actif sans accès internet).
          </div>
          <div class="error-help">
            <p>💡 <strong>Solutions rapides :</strong></p>
            <ul>
              <li><strong>Option 1 (Idéale sur smartphone) :</strong> Ouvrez l'onglet <strong>⚙️ Réglages</strong> et sélectionnez le modèle ultra-léger <strong>SmolLM2 360M (~210 Mo)</strong>. Ses fragments font 33 Mo au lieu de 131 Mo et se téléchargent en quelques secondes sans interruption !</li>
              <li><strong>Option 2 (Pour Llama 3.2 1B ~720 Mo) :</strong> Allez dans <strong>⚙️ Réglages</strong>, vérifiez que le Wi-Fi a bien accès à Internet (désactivez temporairement le mode avion), puis cliquez sur <strong>📥 Télécharger / Mettre en cache</strong> pour suivre la barre de progression.</li>
              <li>Une fois le modèle téléchargé à 100% dans le cache, vous pouvez réactiver le mode avion total et l'utiliser 100% hors-ligne.</li>
            </ul>
          </div>
        `;
      } else {
        bubbleEl.innerHTML = `
          <div class="alert alert-error">
            <strong>Erreur de génération (${escapeHtml(errType)}) :</strong><br/>
            ${escapeHtml(errMsg)}
          </div>
          <div class="error-help">
            <p>💡 <strong>Diagnostic &amp; Conseils :</strong></p>
            <ul>
              <li><strong>Consultez les logs détaillés :</strong> Rendez-vous dans l'onglet <strong>⚙️ Réglages</strong> &gt; section <strong>📋 Journal des Logs &amp; Diagnostic</strong> pour voir la trace technique exacte sans PC.</li>
              <li><strong>Si WebGPU :</strong> Assurez-vous que le modèle est préchargé à 100% dans Réglages. Si la mémoire GPU est saturée (GPUBuffer mapAsync / OOM), basculez vers le modèle ultra-léger <em>SmolLM2 (210 Mo)</em>.</li>
              <li><strong>Si Ollama :</strong> Vérifiez que votre serveur local Termux écoute avec <code>export OLLAMA_ORIGINS="*"</code>.</li>
            </ul>
          </div>
        `;
      }
    } finally {
      this.currentAbortController = null;
      this.isUserAborted = false;
      this.setGenerating(false);
      this.scrollChatToBottom();
    }
  }

  scrollChatToBottom() {
    const container = document.getElementById('chat-messages');
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
  }

  /* ---------------- Guides Library UI ---------------- */

  setupGuidesUI() {
    const searchInput = document.getElementById('guides-search-input');
    const themeSelect = document.getElementById('guides-theme-select');

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        this.searchAndRenderGuides();
      });
    }

    if (themeSelect) {
      themeSelect.addEventListener('change', () => {
        this.searchAndRenderGuides();
      });
    }
  }

  renderGuidesThemeSelector() {
    const select = document.getElementById('guides-theme-select');
    if (!select || !this.db.indexData || !this.db.indexData.themes) return;

    const isEn = this.currentLanguage === 'en';
    const allLabel = isEn ? 'All themes (670 guides)' : 'Tous les thèmes (670 guides)';
    select.innerHTML = `<option value="all">${allLabel}</option>`;
    const themes = this.db.indexData.themes;
    for (const key of Object.keys(themes)) {
      const th = themes[key];
      const title = isEn ? (t('filter_' + key, 'en') || th.title) : th.title;
      select.innerHTML += `<option value="${key}">${th.icon} ${title}</option>`;
    }
  }

  async searchAndRenderGuides() {
    const listContainer = document.getElementById('guides-list-container');
    const searchInput = document.getElementById('guides-search-input');
    const themeSelect = document.getElementById('guides-theme-select');

    if (!listContainer) return;

    const query = searchInput ? searchInput.value : '';
    const theme = themeSelect ? themeSelect.value : 'all';
    const isEn = this.currentLanguage === 'en';

    listContainer.innerHTML = `<div class="loading-spinner">${isEn ? 'Searching guides...' : 'Recherche des guides...'}</div>`;

    const results = await this.db.searchGuides(query, theme, 60);

    if (results.length === 0) {
      listContainer.innerHTML = isEn ? `
        <div class="empty-state">
          <p>🔍 No guides match "${escapeHtml(query)}".</p>
          <small>Try other keywords: water, fire, bleeding, tourniquet, shelter, food, canning...</small>
        </div>
      ` : `
        <div class="empty-state">
          <p>🔍 Aucun guide ne correspond à « ${escapeHtml(query)} ».</p>
          <small>Essayez d'autres mots-clés : eau, feu, fracture, garrot, radio, abri, conserves...</small>
        </div>
      `;
      return;
    }

    const readBtnText = isEn ? '📖 Read guide' : '📖 Lire le guide';
    const askAiBtnText = isEn ? '💬 Ask AI' : '💬 Interroger l\'IA';

    listContainer.innerHTML = '';
    results.forEach(g => {
      const card = document.createElement('div');
      card.className = `guide-card theme-${g.theme}`;
      card.innerHTML = `
        <div class="guide-card-header">
          <span class="guide-badge-theme">${g.theme.toUpperCase()}</span>
          <span class="guide-badge-source">${escapeHtml(g.source_label)}</span>
        </div>
        <h4 class="guide-card-title">${escapeHtml(g.title)}</h4>
        <p class="guide-card-snippet">${escapeHtml(g.snippet || '')}</p>
        <div class="guide-card-actions">
          <button class="btn btn-sm btn-outline btn-read-guide" data-id="${g.id}">
            ${readBtnText}
          </button>
          <button class="btn btn-sm btn-secondary btn-ask-ai-guide" data-id="${g.id}" data-title="${escapeHtml(g.title)}">
            ${askAiBtnText}
          </button>
        </div>
      `;

      card.querySelector('.btn-read-guide').addEventListener('click', () => {
        this.openGuideViewer(g.id);
      });

      card.querySelector('.btn-ask-ai-guide').addEventListener('click', () => {
        this.switchTab('chat');
        const qText = isEn
          ? `Could you summarize the key survival instructions from: "${g.title}"?`
          : `Peux-tu me résumer les consignes clés du guide de survie : "${g.title}" ?`;
        this.sendChatMessage(qText);
      });

      listContainer.appendChild(card);
    });
  }

  async openGuideViewer(id) {
    const modal = document.getElementById('guide-modal');
    const titleEl = document.getElementById('guide-modal-title');
    const bodyEl = document.getElementById('guide-modal-body');

    modal.showModal();
    titleEl.textContent = 'Chargement du document...';
    bodyEl.innerHTML = '<div class="loading-spinner">Chargement du guide de survie hors-ligne...</div>';

    const article = await this.db.getArticle(id);
    if (!article) {
      bodyEl.innerHTML = '<div class="alert alert-error">Document non trouvé dans l\'index local.</div>';
      return;
    }

    titleEl.textContent = article.title;

    let partialBanner = '';
    if (article.isPartial) {
      partialBanner = `
        <div class="alert alert-warning" style="margin-bottom: 16px;">
          <span>📦 Ce guide est affiché en <strong>Mode Partiel</strong> (résumé).</span>
          <button type="button" class="btn btn-sm btn-primary" id="btn-modal-dl-full" style="margin-top: 8px;">
            📥 Télécharger le Pack Complet (16 Mo)
          </button>
        </div>
      `;
    }

    bodyEl.innerHTML = `
      <div class="article-meta-banner">
        <span><strong>Source :</strong> ${escapeHtml(article.source_label)}</span>
        ${article.url ? ` • <a href="${article.url}" target="_blank" rel="noopener">Lien d'origine ↗</a>` : ''}
      </div>
      ${partialBanner}
      <div class="markdown-content">
        ${renderMarkdown(article.body)}
      </div>
    `;

    const dlBtn = bodyEl.querySelector('#btn-modal-dl-full');
    if (dlBtn) {
      dlBtn.addEventListener('click', async () => {
        dlBtn.disabled = true;
        dlBtn.textContent = 'Téléchargement en cours...';
        await this.triggerFullDownload('settings');
        this.openGuideViewer(id);
      });
    }
  }

  /* ---------------- Settings UI ---------------- */

  setupSettingsUI() {
    // Engine mode radios
    const engineRadios = document.querySelectorAll('input[name="engine-mode"]');
    const sectionWebgpu = document.getElementById('section-webgpu-config');
    const sectionExternal = document.getElementById('section-external-config');
    const webgpuModelSelect = document.getElementById('setting-webgpu-model');
    const btnPreloadWebgpu = document.getElementById('btn-preload-webgpu');
    const webgpuProgressBox = document.getElementById('webgpu-preload-progress');
    const webgpuStatusText = document.getElementById('webgpu-status-text');
    const webgpuPercentText = document.getElementById('webgpu-percent-text');
    const webgpuFill = document.getElementById('webgpu-fill');

    // External engine inputs
    const endpointInput = document.getElementById('setting-endpoint');
    const apiTypeSelect = document.getElementById('setting-api-type');
    const modelSelect = document.getElementById('setting-model');
    const tempInput = document.getElementById('setting-temp');
    const tempValDisplay = document.getElementById('setting-temp-val');
    const sysPromptInput = document.getElementById('setting-system-prompt');
    const saveBtn = document.getElementById('btn-save-settings');
    const testBtn = document.getElementById('btn-test-connection');
    const testResultEl = document.getElementById('test-conn-result');
    const presetBtns = document.querySelectorAll('.btn-preset');

    // Set active engine radio
    engineRadios.forEach(radio => {
      if (radio.value === this.api.engineMode) {
        radio.checked = true;
        const parentCard = radio.closest('.engine-radio-card');
        if (parentCard) parentCard.classList.add('active');
      } else {
        const parentCard = radio.closest('.engine-radio-card');
        if (parentCard) parentCard.classList.remove('active');
      }

      radio.addEventListener('change', () => {
        document.querySelectorAll('.engine-radio-card').forEach(c => c.classList.remove('active'));
        const parentCard = radio.closest('.engine-radio-card');
        if (parentCard) parentCard.classList.add('active');

        this.api.saveSettings({ engineMode: radio.value });
        this.toggleEngineSubconfigs(radio.value);
        this.updateEngineDisplayUI();
      });
    });

    this.toggleEngineSubconfigs(this.api.engineMode);

    // WebGPU model selector
    if (webgpuModelSelect) {
      webgpuModelSelect.value = this.api.webgpu.currentModel;
      webgpuModelSelect.addEventListener('change', () => {
        localStorage.setItem('webgpu_model_user_locked', 'true');
        this.api.saveSettings({ webgpuModel: webgpuModelSelect.value });
        this.updateEngineDisplayUI();
      });
    }

    // Auto-select optimal hardware-recommended model button
    const btnAutoSelectModel = document.getElementById('btn-auto-select-webgpu-model');
    if (btnAutoSelectModel) {
      btnAutoSelectModel.addEventListener('click', async () => {
        localStorage.removeItem('webgpu_model_user_locked');
        const profile = await this.api.webgpu.detectHardwareProfile();
        this.api.saveSettings({ webgpuModel: profile.recommendedModel });
        if (webgpuModelSelect) webgpuModelSelect.value = profile.recommendedModel;
        this.renderWebGPUHardwareProfileUI(profile);
        await this.updateEngineDisplayUI();
        alert(`🎯 Modèle optimal sélectionné pour votre ${profile.deviceCategory} (${profile.gpuDescription}) :\n\n👉 ${profile.recommendedModel}\n\n${profile.reason}`);
      });
    }

    const btnClearWebgpu = document.getElementById('btn-clear-webgpu-cache');

    // Preload WebGPU Model
    if (btnPreloadWebgpu) {
      btnPreloadWebgpu.addEventListener('click', async () => {
        const selectedModel = webgpuModelSelect ? webgpuModelSelect.value : this.api.webgpu.currentModel;
        const alreadyCached = await this.api.webgpu.isModelCached(selectedModel);
        if (!navigator.onLine && !alreadyCached) {
          alert('⚠️ Vous êtes actuellement hors-ligne ou en mode avion et ce modèle n\'est pas encore dans le cache local.\nPour le télécharger la première fois, désactivez le mode avion et connectez-vous au Wi-Fi.');
          return;
        }

        if (webgpuProgressBox) webgpuProgressBox.style.display = 'block';
        btnPreloadWebgpu.disabled = true;

        try {
          await this.api.webgpu.loadModel(selectedModel, (report) => {
            if (webgpuStatusText) {
              webgpuStatusText.textContent = report.fromCache
                ? `⚡ [Cache Local -> GPU] ${report.text}`
                : `📥 [Téléchargement 1ère fois] ${report.text}`;
            }
            if (webgpuPercentText) webgpuPercentText.textContent = `${report.percent}%`;
            if (webgpuFill) webgpuFill.style.width = `${report.percent}%`;
          });

          if (webgpuStatusText) webgpuStatusText.textContent = '✅ Modèle WebGPU en cache permanent et prêt hors-ligne !';
          alert('🎉 Modèle WebGPU prêt et verrouillé dans le cache permanent du navigateur ! Il est 100% opérationnel hors-ligne.');
        } catch (err) {
          console.error('WebGPU load error:', err);
          let userHint = err.message;
          if (err.message.includes('network error') || err.message.includes('Cache.add') || err.message.includes('Failed to fetch')) {
            userHint = `Erreur réseau : le téléchargement a été interrompu.\n1. Vérifiez que le mode avion est désactivé et que vous êtes bien connecté à Internet.\n2. Cliquez sur « Réinitialiser le cache WebGPU » puis relancez le téléchargement.\n3. Astuce : vous pouvez aussi choisir le modèle ultra-léger SmolLM2 (210 Mo) pour un téléchargement plus rapide.`;
          }
          if (webgpuStatusText) webgpuStatusText.textContent = `Erreur: ${err.message}`;
          alert(`Échec du téléchargement WebGPU :\n${userHint}`);
        } finally {
          btnPreloadWebgpu.disabled = false;
        }
      });
    }

    // Reset / Clear WebGPU Cache
    if (btnClearWebgpu) {
      btnClearWebgpu.addEventListener('click', async () => {
        if (confirm('Voulez-vous réinitialiser et vider les fichiers temporaires du modèle WebGPU ?')) {
          await this.api.webgpu.clearCache();
          if (webgpuProgressBox) webgpuProgressBox.style.display = 'none';
          if (webgpuFill) webgpuFill.style.width = '0%';
          alert('Cache WebGPU réinitialisé. Vous pouvez relancer le téléchargement proprement.');
        }
      });
    }

    // Populate external engine values
    if (endpointInput) endpointInput.value = this.api.endpoint;
    if (apiTypeSelect) apiTypeSelect.value = this.api.apiType;
    if (modelSelect) modelSelect.value = this.api.model;
    if (tempInput) {
      tempInput.value = this.api.temperature;
      if (tempValDisplay) tempValDisplay.textContent = this.api.temperature;
      tempInput.addEventListener('input', () => {
        if (tempValDisplay) tempValDisplay.textContent = tempInput.value;
      });
    }
    if (sysPromptInput) sysPromptInput.value = this.api.systemPrompt;

    // Presets
    presetBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const url = btn.getAttribute('data-url');
        const type = btn.getAttribute('data-type');
        if (endpointInput) endpointInput.value = url;
        if (apiTypeSelect) apiTypeSelect.value = type;
      });
    });

    // Test connection (Ollama/OpenAI)
    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        testResultEl.className = 'test-result-box loading';
        testResultEl.innerHTML = '🔄 Tentative de connexion au serveur LLM...';

        this.api.saveSettings({
          endpoint: endpointInput.value,
          apiType: apiTypeSelect.value
        });

        try {
          const res = await this.api.checkConnectionAndGetModels();
          testResultEl.className = 'test-result-box success';
          testResultEl.innerHTML = `
            ✅ <strong>Connexion réussie !</strong> Moteur détecté : <code>${res.type}</code><br/>
            Modèles disponibles : ${res.models.join(', ')}
          `;

          if (modelSelect && res.models.length) {
            modelSelect.innerHTML = res.models.map(m => `<option value="${m}">${m}</option>`).join('');
            if (res.models.includes(this.api.model)) {
              modelSelect.value = this.api.model;
            } else {
              modelSelect.value = res.models[0];
            }
          }
        } catch (err) {
          testResultEl.className = 'test-result-box error';
          testResultEl.innerHTML = `
            ❌ <strong>Échec de connexion :</strong><br/>
            ${escapeHtml(err.message)}
            <div class="alert alert-warning" style="margin-top: 10px; font-size: 0.85rem; text-align: left;">
              <strong>💡 Solution erreur 403 / CORS dans Termux :</strong><br/>
              Si les logs de Termux affichent des lignes <code>403</code> (Forbidden), Ollama bloque l'accès web.<br/>
              Dans Termux, arrêtez Ollama puis relancez-le avec l'autorisation d'origine :<br/>
              <pre style="margin: 6px 0; padding: 6px; background: rgba(0,0,0,0.4); color: #38bdf8;">pkill ollama&#10;export OLLAMA_ORIGINS="*"&#10;ollama serve &amp;</pre>
            </div>
          `;
        }
      });
    }

    // Save settings
    if (saveBtn) {
      saveBtn.addEventListener('click', () => {
        const activeRadio = document.querySelector('input[name="engine-mode"]:checked');
        const currentMode = activeRadio ? activeRadio.value : 'webgpu';

        this.api.saveSettings({
          engineMode: currentMode,
          webgpuModel: webgpuModelSelect ? webgpuModelSelect.value : undefined,
          endpoint: endpointInput ? endpointInput.value : undefined,
          apiType: apiTypeSelect ? apiTypeSelect.value : undefined,
          model: modelSelect ? modelSelect.value : undefined,
          temperature: tempInput ? tempInput.value : undefined,
          systemPrompt: sysPromptInput ? sysPromptInput.value : undefined
        });

        this.updateEngineDisplayUI();

        const toast = document.getElementById('settings-toast');
        if (toast) {
          toast.classList.add('show');
          setTimeout(() => toast.classList.remove('show'), 2500);
        }
      });
    }
  }

  toggleEngineSubconfigs(mode) {
    const sectionWebgpu = document.getElementById('section-webgpu-config');
    const sectionExternal = document.getElementById('section-external-config');

    if (mode === 'webgpu') {
      if (sectionWebgpu) sectionWebgpu.style.display = 'block';
      if (sectionExternal) sectionExternal.style.display = 'none';
    } else {
      if (sectionWebgpu) sectionWebgpu.style.display = 'none';
      if (sectionExternal) sectionExternal.style.display = 'block';
    }
  }
}

// Instantiate on DOM load
window.addEventListener('DOMContentLoaded', () => {
  window.app = new SurvivalApp();
});
