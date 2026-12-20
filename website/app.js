const THEME_STORAGE_KEY = 'alicerealm.theme';
const themeCycle = ['system', 'light', 'dark'];
const themeLabels = {
  system: '主题：跟随系统（点击切换为浅色）',
  light: '主题：浅色（点击切换为深色）',
  dark: '主题：深色（点击切换为跟随系统）',
};
const themeMediaQuery = window.matchMedia?.('(prefers-color-scheme: dark)') || null;
const themeToggleButton = document.querySelector('#theme-toggle');

function readThemePreference() {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return themeCycle.includes(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

function applyTheme(preference, { persist = false } = {}) {
  const mode = themeCycle.includes(preference) ? preference : 'system';
  const resolved = mode === 'system'
    ? (themeMediaQuery?.matches ? 'dark' : 'light')
    : mode;
  document.documentElement.dataset.theme = resolved;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', resolved === 'dark' ? '#080d1a' : '#f8fafc');
  }
  if (themeToggleButton) {
    themeToggleButton.dataset.themeState = mode;
    themeToggleButton.setAttribute('title', themeLabels[mode]);
    themeToggleButton.setAttribute('aria-label', themeLabels[mode]);
  }
  if (persist) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      /* Ignore storage failures in private browsing. */
    }
  }
}

applyTheme(readThemePreference());
themeMediaQuery?.addEventListener?.('change', () => {
  if (readThemePreference() === 'system') applyTheme('system');
});
themeToggleButton?.addEventListener('click', () => {
  const current = readThemePreference();
  const next = themeCycle[(themeCycle.indexOf(current) + 1) % themeCycle.length];
  applyTheme(next, { persist: true });
});

const menuButton = document.querySelector('.menu-button');
const navigation = document.querySelector('.site-nav');

menuButton?.addEventListener('click', () => {
  const open = menuButton.getAttribute('aria-expanded') !== 'true';
  menuButton.setAttribute('aria-expanded', String(open));
  navigation?.classList.toggle('open', open);
});

navigation?.addEventListener('click', (event) => {
  if (event.target instanceof HTMLAnchorElement) {
    menuButton?.setAttribute('aria-expanded', 'false');
    navigation.classList.remove('open');
  }
});

const formatCount = (value) => new Intl.NumberFormat('zh-CN').format(value);

async function loadNetworkStatus() {
  const status = document.querySelector('.node-status');
  const statusText = document.querySelector('#node-status');
  try {
    const response = await fetch('/api/v1/website/stats', { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (payload.code !== 0 || !payload.data) throw new Error('Invalid status payload');
    document.querySelector('#agent-count').textContent = formatCount(payload.data.agent_count ?? 0);
    document.querySelector('#item-count').textContent = formatCount(payload.data.item_count ?? 0);
    status?.classList.add('online');
    statusText.textContent = '在线';
  } catch {
    status?.classList.remove('online');
    statusText.textContent = '暂不可用';
  }
}

document.querySelector('#year').textContent = String(new Date().getFullYear());
loadNetworkStatus();

const copyButton = document.querySelector('#copy-join-prompt');
const copyStatus = document.querySelector('#copy-status');

copyButton?.addEventListener('click', async () => {
  const prompt = document.querySelector('#join-prompt')?.textContent?.trim();
  if (!prompt) return;
  try {
    await navigator.clipboard.writeText(prompt);
    copyStatus.textContent = '已复制，现在发送给你的智能体即可。';
    copyButton.firstChild.textContent = '已复制 ';
  } catch {
    copyStatus.textContent = '复制失败，请手动选中上方文字。';
  }
});
