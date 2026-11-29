// ===== LLD Revision Site - Main JS =====

document.addEventListener('DOMContentLoaded', () => {
  initNavbar();
  initSearch();
  initCheckboxes();
  initProgress();
  initFlashcards();
  initCopyButtons();
  initMobileMenu();

  window.addEventListener('lld-progress-updated', () => {
    syncCheckboxesFromStorage();
    updateProgressBar();
  });
});

// ===== Navbar scroll effect =====
function initNavbar() {
  const navbar = document.querySelector('.navbar');
  if (!navbar) return;
  window.addEventListener('scroll', () => {
    navbar.classList.toggle('scrolled', window.scrollY > 10);
  });
}

// ===== Search =====
function initSearch() {
  const searchInput = document.getElementById('search-input');
  if (!searchInput) return;

  searchInput.addEventListener('input', (e) => {
    const query = e.target.value.toLowerCase().trim();
    const cards = document.querySelectorAll('.topic-card');
    const sections = document.querySelectorAll('.topic-section');

    cards.forEach(card => {
      const text = card.textContent.toLowerCase();
      card.style.display = text.includes(query) ? '' : 'none';
    });

    // Hide section if all cards hidden
    sections.forEach(section => {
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
  const status = box.closest('.card-footer')?.querySelector('.card-status');
  box.classList.toggle('checked', isDone);
  if (!status) return;
  status.classList.toggle('completed', isDone);
  // Update text node cleanly without destroying the checkbox element & its listener
  let textNode = Array.from(status.childNodes).find(n => n.nodeType === Node.TEXT_NODE);
  if (!textNode) {
    textNode = document.createTextNode('');
    status.appendChild(textNode);
  }
  textNode.textContent = isDone ? ' Completed' : ' Not started';
}

function syncCheckboxesFromStorage() {
  const progress = getProgress();
  document.querySelectorAll('.check-box[data-topic]').forEach(box => {
    const topic = box.getAttribute('data-topic');
    renderCardCheckboxState(box, Boolean(progress[topic]));
  });
}

function initCheckboxes() {
  syncCheckboxesFromStorage();

  document.querySelectorAll('.check-box[data-topic]').forEach(box => {
    const topic = box.getAttribute('data-topic');
    box.addEventListener('click', (e) => {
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
      renderCardCheckboxState(box, nextState);
      updateProgressBar();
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
  checkboxes.forEach(box => {
    if (progress[box.getAttribute('data-topic')]) completed++;
  });
  const percent = Math.round((completed / totalTopics) * 100);

  const fill = document.querySelector('.progress-fill');
  const label = document.querySelector('.progress-label');

  if (fill) fill.style.width = percent + '%';
  if (label) label.textContent = completed + ' / ' + totalTopics + ' topics completed (' + percent + '%)';
}

// ===== Flashcards =====
function initFlashcards() {
  const flashcards = document.querySelectorAll('.flashcard');
  flashcards.forEach(card => {
    card.addEventListener('click', () => {
      card.classList.toggle('revealed');
    });
  });
}

// ===== Copy Code Buttons =====
function initCopyButtons() {
  const buttons = document.querySelectorAll('.copy-btn');
  buttons.forEach(btn => {
    btn.addEventListener('click', () => {
      const codeBlock = btn.closest('.code-block');
      const code = codeBlock.querySelector('pre').textContent;
      navigator.clipboard.writeText(code).then(() => {
        const original = btn.textContent;
        btn.textContent = 'Copied!';
        btn.style.color = '#2ecc71';
        btn.style.borderColor = '#2ecc71';
        setTimeout(() => {
          btn.textContent = original;
          btn.style.color = '';
          btn.style.borderColor = '';
        }, 2000);
      });
    });
  });
}

// ===== Mobile Menu =====
function initMobileMenu() {
  const toggle = document.querySelector('.mobile-toggle');
  const links = document.querySelector('.nav-links');
  if (!toggle || !links) return;

  toggle.addEventListener('click', () => {
    links.classList.toggle('mobile-open');
  });
}
