// ===== LLD Revision Site - Main JS =====

document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initNavbar();
  initSearch();
  initCheckboxes();
  initProgress();
  initFlashcards();
  initCopyButtons();
  initResponsiveTables();
  initFloatingBackButton();
  initMobileMenu();

  window.addEventListener('lld-progress-updated', () => {
    syncCheckboxesFromStorage();
    updateProgressBar();
  });
});

// ===== Navbar scroll effect & active section sync =====
function initNavbar() {
  const navbar = document.querySelector('.navbar');
  if (navbar) {
    window.addEventListener('scroll', () => {
      navbar.classList.toggle('scrolled', window.scrollY > 10);
    }, { passive: true });
  }

  const hashLinks = Array.from(document.querySelectorAll('.nav-links a[href^="#"]'));
  if (!hashLinks.length) return;

  const linkById = new Map();
  hashLinks.forEach((link) => {
    const id = link.getAttribute('href').slice(1);
    if (id) linkById.set(id, link);
  });

  // Alias nested section anchors on home (e.g. #uml inside #principles)
  if (!linkById.has('uml') && linkById.has('principles')) {
    linkById.set('uml', linkById.get('principles'));
  }

  const sections = hashLinks
    .map((link) => {
      const id = link.getAttribute('href').slice(1);
      const el = id ? document.getElementById(id) : null;
      return el ? { id, el, link } : null;
    })
    .filter(Boolean);

  function setActiveById(id) {
    const targetLink = linkById.get(id);
    if (!targetLink) return false;
    hashLinks.forEach((a) => a.classList.remove('active'));
    targetLink.classList.add('active');
    return true;
  }

  let scrollSpyLockUntil = 0;

  hashLinks.forEach((link) => {
    link.addEventListener('click', () => {
      const id = link.getAttribute('href').slice(1);
      setActiveById(id);
      scrollSpyLockUntil = Date.now() + 900;
    });
  });

  function syncFromHash() {
    const hash = window.location.hash.replace(/^#/, '');
    if (hash && setActiveById(hash)) {
      scrollSpyLockUntil = Date.now() + 900;
      return true;
    }
    return false;
  }

  window.addEventListener('hashchange', syncFromHash);

  function updateActiveOnScroll() {
    if (Date.now() < scrollSpyLockUntil || !sections.length) return;

    const visibleSections = sections.filter((s) => s.el.style.display !== 'none');
    if (!visibleSections.length) return;

    const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 24;
    if (nearBottom) {
      setActiveById(visibleSections[visibleSections.length - 1].id);
      return;
    }

    const offset = 130;
    let current = visibleSections[0];
    for (const s of visibleSections) {
      if (s.el.getBoundingClientRect().top <= offset) {
        current = s;
      }
    }
    setActiveById(current.id);
  }

  let scrollRaf = 0;
  window.addEventListener('scroll', () => {
    if (scrollRaf) return;
    scrollRaf = window.requestAnimationFrame(() => {
      scrollRaf = 0;
      updateActiveOnScroll();
    });
  }, { passive: true });

  if (!syncFromHash()) {
    updateActiveOnScroll();
  }
}

// ===== Search =====
function initSearch() {
  const searchInput = document.getElementById('search-input');
  if (!searchInput) return;

  searchInput.addEventListener('input', (e) => {
    const query = e.target.value.toLowerCase().trim();
    const cards = document.querySelectorAll('.topic-card');
    const sections = document.querySelectorAll('.topic-section');

    cards.forEach((card) => {
      const title = card.querySelector('h3')?.textContent || '';
      const desc = card.querySelector('.card-description')?.textContent || '';
      const meta = card.querySelector('.card-top-row')?.textContent || '';
      const hay = `${title} ${desc} ${meta}`.toLowerCase();
      card.style.display = hay.includes(query) ? '' : 'none';
    });

    // Hide section if all cards hidden
    sections.forEach((section) => {
      const visibleCards = section.querySelectorAll('.topic-card:not([style*="display: none"])');
      section.style.display = visibleCards.length === 0 && query ? 'none' : '';
    });
  });
}

// ===== Checkbox / Progress Tracking =====
const STORAGE_KEY = 'lld-revision-progress';

function getProgress() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveProgress(progress) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(progress));
  } catch {
    // Ignore storage errors
  }
}

function renderCardCheckboxState(box, isDone) {
  const status = box.closest('.card-status');
  const card = box.closest('.topic-card');
  box.classList.toggle('checked', isDone);
  if (card) card.classList.toggle('is-completed', isDone);
  if (!status) return;

  status.classList.toggle('completed', isDone);

  // Ensure a dedicated .status-label element so whitespace nodes never duplicate text
  let labelEl = status.querySelector('.status-label');
  if (!labelEl) {
    Array.from(status.childNodes).forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        node.remove();
      }
    });
    labelEl = document.createElement('span');
    labelEl.className = 'status-label';
    status.appendChild(labelEl);
  }
  labelEl.textContent = isDone ? 'Completed' : 'Done';
}

function syncCheckboxesFromStorage() {
  const progress = getProgress();
  document.querySelectorAll('.check-box[data-topic]').forEach((box) => {
    const topic = box.getAttribute('data-topic');
    renderCardCheckboxState(box, Boolean(progress[topic]));
  });
}

function initCheckboxes() {
  syncCheckboxesFromStorage();

  document.querySelectorAll('.check-box[data-topic]').forEach((box) => {
    const topic = box.getAttribute('data-topic');
    const clickTarget = box.closest('.card-status') || box;

    clickTarget.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const prog = getProgress();
      const nextState = !prog[topic];
      if (nextState) {
        prog[topic] = true;
      } else {
        delete prog[topic];
      }
      saveProgress(prog);
      window.HubCloudSync?.recordProgress(topic, nextState);
      renderCardCheckboxState(box, nextState);
      updateProgressBar();
      window.dispatchEvent(new CustomEvent('lld-progress-updated', { detail: { slug: topic, completed: nextState } }));
    });
  });
}

function initProgress() {
  updateProgressBar();
}

function updateProgressBar() {
  const progress = getProgress();
  const checkboxes = document.querySelectorAll('.check-box[data-topic]');
  const totalTopics = checkboxes.length;
  if (totalTopics === 0) return;

  let completed = 0;
  checkboxes.forEach((box) => {
    if (progress[box.getAttribute('data-topic')]) completed++;
  });
  const percent = Math.round((completed / totalTopics) * 100);

  const fill = document.querySelector('.progress-fill');
  const label = document.querySelector('.progress-label');

  if (fill) fill.style.width = percent + '%';
  if (label) label.textContent = `${completed} / ${totalTopics} topics completed (${percent}%)`;
}

// ===== Flashcards =====
function initFlashcards() {
  document.querySelectorAll('.flashcard').forEach((card) => {
    card.addEventListener('click', () => {
      card.classList.toggle('revealed');
    });
  });
}

// ===== Copy Code Buttons =====
function initCopyButtons() {
  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const codeBlock = btn.closest('.code-block');
      const code = codeBlock?.querySelector('pre')?.textContent || '';
      navigator.clipboard.writeText(code).then(() => {
        const original = btn.textContent;
        btn.textContent = 'Copied';
        btn.style.color = '#4ADE80';
        btn.style.borderColor = '#4ADE80';
        setTimeout(() => {
          btn.textContent = original;
          btn.style.color = '';
          btn.style.borderColor = '';
        }, 1800);
      });
    });
  });
}

// ===== Prevent Wide Tables From Breaking Mobile Viewport Width =====
function initResponsiveTables() {
  document.querySelectorAll('.comparison-table').forEach((table) => {
    if (table.parentElement?.classList.contains('table-scroll-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'table-scroll-wrap';
    table.parentNode.insertBefore(wrap, table);
    wrap.appendChild(table);
  });
}

// ===== Floating Listen + Back Dock on Lecture Pages =====
function initFloatingBackButton() {
  if (!document.querySelector('.detail-page') || document.querySelector('.floating-lecture-dock')) return;

  const targetLink =
    document.querySelector('.breadcrumb a[href*="index.html#"]') ||
    document.querySelector('.nav-links a.active[href*="index.html"]') ||
    document.querySelector('.breadcrumb a[href*="index.html"]');

  const backHref = targetLink?.getAttribute('href') || '../index.html';

  const heroListen = document.querySelector('[data-lecture-listen]');
  const pathMatch = window.location.pathname.match(/pages\/([^/]+?)(?:\.html)?\/?$/i);
  const slug = heroListen?.getAttribute('data-lecture-listen') || (pathMatch ? pathMatch[1] : null);
  const initialLabel = heroListen?.querySelector('span')?.textContent?.trim() || '▶ Listen';

  const dock = document.createElement('div');
  dock.className = 'floating-lecture-dock';
  dock.setAttribute('role', 'region');
  dock.setAttribute('aria-label', 'Lecture quick controls');

  if (slug) {
    const listenBtn = document.createElement('button');
    listenBtn.type = 'button';
    listenBtn.className = 'floating-listen-btn';
    listenBtn.setAttribute('data-lecture-float-listen', slug);
    listenBtn.title = 'Listen to audio lecture';
    listenBtn.innerHTML = `<span>${initialLabel}</span>`;
    dock.appendChild(listenBtn);
  }

  const backBtn = document.createElement('a');
  backBtn.href = backHref;
  backBtn.className = 'floating-back-btn';
  backBtn.setAttribute('aria-label', 'Back to topics');
  backBtn.title = 'Back to topics';
  backBtn.innerHTML = `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M19 12H5"/><polyline points="12 19 5 12 12 5"/>
    </svg>
    <span>Back</span>
  `;

  dock.appendChild(backBtn);
  document.body.appendChild(dock);
}

// ===== Mobile Menu =====
function initMobileMenu() {
  const toggle = document.querySelector('.mobile-toggle');
  const navLinks = document.querySelector('.nav-links');
  if (!toggle || !navLinks) return;

  toggle.addEventListener('click', () => {
    navLinks.classList.toggle('mobile-open');
  });

  navLinks.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => {
      navLinks.classList.remove('mobile-open');
    });
  });
}

// ===== Light / Dark Theme Toggle (Default: Dark) =====
const THEME_KEY = 'lld-theme';

function getSavedTheme() {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function applyTheme(theme) {
  const isLight = theme === 'light';
  if (isLight) {
    document.documentElement.setAttribute('data-theme', 'light');
  } else {
    document.documentElement.removeAttribute('data-theme');
  }

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', isLight ? '#F7F7F4' : '#0B0B0B');
  }

  document.querySelectorAll('.theme-toggle').forEach((btn) => {
    const sun = btn.querySelector('.theme-icon-sun');
    const moon = btn.querySelector('.theme-icon-moon');
    const label = btn.querySelector('.theme-toggle-label');
    if (sun) sun.style.display = isLight ? 'none' : '';
    if (moon) moon.style.display = isLight ? '' : 'none';
    if (label) label.textContent = isLight ? 'Dark' : 'Light';
    btn.setAttribute('aria-label', isLight ? 'Switch to dark mode' : 'Switch to light mode');
    btn.setAttribute('aria-pressed', String(isLight));
  });
}

function initTheme() {
  applyTheme(getSavedTheme());

  window.addEventListener('lld-theme-updated', (e) => {
    applyTheme(e.detail?.theme || getSavedTheme());
  });

  document.querySelectorAll('.theme-toggle').forEach((btn) => {
    if (btn.dataset.themeBound) return;
    btn.dataset.themeBound = '1';
    btn.addEventListener('click', () => {
      const next = getSavedTheme() === 'light' ? 'dark' : 'light';
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {
        // Ignore storage errors
      }
      applyTheme(next);
      window.HubCloudSync?.recordTheme(next);
    });
  });
}
