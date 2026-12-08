  /* ============================================================
     2. 主题管理
     ============================================================ */
  const themeToggleBtn = document.getElementById('themeToggleBtn');
  const themeMenu = document.getElementById('themeMenu');
  const themeMenuItems = Array.from(document.querySelectorAll('[data-theme-mode]'));
  const THEME_KEY = 'theme';
  const THEME_PREF_KEY = 'themePref';
  // 存储不可用时仍保留本次选择，避免系统主题变化覆盖用户手动设置
  let activePref = null;
  const themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  /* CSS 只维护浅色 / 深色两套变量。auto 在这里解析成具体的 data-theme，
     不再把整套暗色变量在 @media 里复制一份；系统配色变化时自动跟随。 */
  function resolveTheme(pref) {
    if (pref === 'dark' || pref === 'light') return pref;
    return themeMedia && themeMedia.matches ? 'dark' : 'light';
  }

  function themeLabel(pref, resolved) {
    const current = resolved === 'dark' ? '深色' : '浅色';
    const mode = pref === 'auto' ? `跟随系统（当前${current}）` : current;
    return `主题：${mode}，点击选择主题模式`;
  }

  /* 右上角按钮和菜单选项共用同一主题状态。 */
  function syncThemeButton(pref, resolved) {
    const label = themeLabel(pref, resolved);
    if (themeToggleBtn) {
      themeToggleBtn.title = label;
      themeToggleBtn.setAttribute('aria-label', label);
      themeToggleBtn.setAttribute('data-theme-pref', pref);
    }
    themeMenuItems.forEach(item => {
      const selected = item.dataset.themeMode === pref;
      item.setAttribute('aria-checked', String(selected));
      item.classList.toggle('selected', selected);
    });
  }

  function applyTheme(pref) {
    const normalized = pref === 'dark' || pref === 'light' ? pref : 'auto';
    activePref = normalized;
    const resolved = resolveTheme(normalized);
    document.documentElement.setAttribute('data-theme', resolved);
    // theme 键始终等于 DOM 上的实际主题（兼容旧数据与诊断），
    // themePref 单独保存用户选择（含 auto）。
    try {
      localStorage.setItem(THEME_KEY, resolved);
      localStorage.setItem(THEME_PREF_KEY, normalized);
    } catch (e) { /* 隐私模式仅影响持久化，不影响本次主题 */ }
    syncThemeButton(normalized, resolved);
  }

  function currentPref() {
    if (activePref) return activePref;
    try {
      const saved = localStorage.getItem(THEME_PREF_KEY);
      if (saved === 'auto' || saved === 'dark' || saved === 'light') return saved;
      const legacy = localStorage.getItem(THEME_KEY);
      return legacy === 'dark' || legacy === 'light' ? legacy : 'auto';
    } catch (e) {
      return 'auto';
    }
  }

  function initTheme() {
    applyTheme(currentPref());
    if (themeMedia) {
      const onChange = () => { if (currentPref() === 'auto') applyTheme('auto'); };
      if (themeMedia.addEventListener) themeMedia.addEventListener('change', onChange);
      else if (themeMedia.addListener) themeMedia.addListener(onChange);
    }
  }

  function openThemeMenu() {
    if (!themeMenu) return;
    themeMenu.hidden = false;
    if (themeToggleBtn) themeToggleBtn.setAttribute('aria-expanded', 'true');
    const checked = themeMenuItems.find(item => item.getAttribute('aria-checked') === 'true') || themeMenuItems[0];
    if (checked) checked.focus();
  }

  function closeThemeMenu() {
    if (!themeMenu || themeMenu.hidden) return;
    themeMenu.hidden = true;
    if (themeToggleBtn) themeToggleBtn.setAttribute('aria-expanded', 'false');
  }

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (themeMenu && !themeMenu.hidden) closeThemeMenu();
      else openThemeMenu();
    });
  }

  themeMenuItems.forEach(item => {
    item.addEventListener('click', event => {
      event.stopPropagation();
      applyTheme(item.dataset.themeMode);
      closeThemeMenu();
      if (themeToggleBtn) themeToggleBtn.focus();
    });
  });

  document.addEventListener('click', event => {
    if (!themeMenu || themeMenu.hidden) return;
    if (themeMenu.contains(event.target)) return;
    if (themeToggleBtn && themeToggleBtn.contains(event.target)) return;
    closeThemeMenu();
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !themeMenu || themeMenu.hidden) return;
    closeThemeMenu();
    if (themeToggleBtn) themeToggleBtn.focus();
  });

  initTheme();
