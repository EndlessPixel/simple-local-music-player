// ===== 新版界面：与经典界面共用同一套数据（/api + localStorage） =====
const THEME_KEY = 'theme-preference';
const UI_KEY = 'musicUiPreference';
const PLAYLISTS_KEY = 'musicPlaylists';
const CURRENT_PLAYLIST_KEY = 'musicCurrentPlaylist';
const VOLUME_KEY = 'musicVolume';
const RECENT_KEY = 'musicRecentKeys';
const BUILTIN_PLAYLIST = '全部歌曲';
const LIKED_PLAYLIST = '我喜欢的';

const $ = (id) => document.getElementById(id);
const audio = $('audio');

const ICON = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.8-7.5 1.1-1.1a5.5 5.5 0 0 0-.1-7.8z"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>',
    music: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14"/></svg>'
};

// ---- 工具 ----
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text ?? '');
    return div.innerHTML;
}
function escapeAttr(text) {
    return escapeHtml(text).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function formatTime(seconds) {
    const s = Number(seconds) || 0;
    if (!Number.isFinite(s) || s < 0) return '0:00';
    const m = Math.floor(s / 60);
    const rest = Math.floor(s % 60).toString().padStart(2, '0');
    return `${m}:${rest}`;
}
function parseLrc(lrcText) {
    const lines = [];
    if (!lrcText || typeof lrcText !== 'string') return lines;
    const regex = /\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;
    for (const line of lrcText.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const matchRegex = new RegExp(regex.source, 'g');
        const timestamps = [];
        let match;
        while ((match = matchRegex.exec(trimmed)) !== null) {
            const mins = parseInt(match[1], 10);
            const secs = parseInt(match[2], 10);
            const ms = match[3] ? parseInt(match[3].padEnd(3, '0'), 10) : 0;
            timestamps.push(mins * 60 + secs + ms / 1000);
        }
        if (!timestamps.length) continue;
        const text = trimmed.replace(regex, '').trim();
        if (!text) continue;
        for (const time of timestamps) lines.push({ time, text });
    }
    return lines.sort((a, b) => a.time - b.time);
}
function debounce(fn, delay) {
    let timer;
    return function (...args) {
        clearTimeout(timer);
        timer = setTimeout(() => fn.apply(this, args), delay);
    };
}
function keyOf(row) {
    return `${row.folder}|${row.filename}`;
}
function displayTitle(row) {
    return row.title || String(row.filename || '').replace(/\.[^.]+$/, '');
}
function displayArtist(row) {
    return row.artist || '未知歌手';
}
function songUrl(row) {
    const file = encodeURIComponent(row.filename);
    if (!row.folder || row.folder === '.') return `/${file}`;
    return `/${row.folder.split('/').map(encodeURIComponent).join('/')}/${file}`;
}
function coverUrl(row) {
    const params = new URLSearchParams();
    if (row.folder && row.folder !== '.') params.set('folder', row.folder);
    params.set('song', row.filename);
    return `/api/cover?${params.toString()}`;
}
function getSystemTheme() {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function applyTheme(theme, persist = true) {
    document.documentElement.setAttribute('data-theme', theme);
    if (persist) localStorage.setItem(THEME_KEY, theme);
}
function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || getSystemTheme();
    applyTheme(current === 'dark' ? 'light' : 'dark');
}
let toastTimer = null;
function showToast(message) {
    const el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

// ---- 数据 ----
let rows = [];
let rowMap = new Map();
let playlists = {};
let currentPlaylist = BUILTIN_PLAYLIST;
let page = 'home';
let activePlaylist = null;
let picks = [];
let searchTerm = '';
let searchMode = 'normal';   // 'normal' | 'regex'
let recentKeys = [];
let queue = [];
let queueIndex = -1;
let playMode = 'sequence'; // sequence | loop | shuffle
let savedVolume = 80;
let bigLyrics = [];
let bigLyricIndex = -1;
let bigscreenOpen = false;
let spectrumAudioCtx = null;
let spectrumAnalyser = null;
let spectrumData = null;
let spectrumFrame = null;

function loadPlaylists() {
    try {
        const raw = localStorage.getItem(PLAYLISTS_KEY);
        playlists = raw ? JSON.parse(raw) : {};
    } catch {
        playlists = {};
    }
    if (!playlists || typeof playlists !== 'object' || Array.isArray(playlists)) playlists = {};
    if (!Array.isArray(playlists[BUILTIN_PLAYLIST])) playlists[BUILTIN_PLAYLIST] = [];
    const cur = localStorage.getItem(CURRENT_PLAYLIST_KEY);
    currentPlaylist = cur && playlists[cur] ? cur : BUILTIN_PLAYLIST;
}
function savePlaylists() {
    try {
        localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(playlists));
        localStorage.setItem(CURRENT_PLAYLIST_KEY, currentPlaylist);
    } catch (err) {
        console.error('保存歌单失败', err);
    }
}
function loadRecent() {
    try {
        const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
        recentKeys = Array.isArray(parsed) ? parsed : [];
    } catch {
        recentKeys = [];
    }
}
function pushRecent(key) {
    recentKeys = [key, ...recentKeys.filter(k => k !== key)].slice(0, 12);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(recentKeys)); } catch { /* 忽略存储失败 */ }
}
function sampleRows(list, count) {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, count);
}
function rowsForKeys(keys) {
    return (keys || []).map(key => rowMap.get(key)).filter(Boolean);
}
function greeting() {
    const h = new Date().getHours();
    if (h < 6) return '夜深了，听首歌吧';
    if (h < 11) return '早上好';
    if (h < 14) return '中午好';
    if (h < 18) return '下午好';
    return '晚上好';
}

// ---- 弹窗 ----
function closeModal() {
    const layer = $('modalLayer');
    layer.classList.remove('open');
    layer.innerHTML = '';
}
function openModal(html, onMount) {
    const layer = $('modalLayer');
    layer.innerHTML = `<div class="modal-backdrop"></div><div class="modal-card">${html}</div>`;
    layer.classList.add('open');
    layer.querySelector('.modal-backdrop').addEventListener('click', closeModal);
    const card = layer.querySelector('.modal-card');
    card.querySelectorAll('[data-modal-close]').forEach(btn => btn.addEventListener('click', closeModal));
    if (onMount) onMount(card);
}
function showPrompt(title, defaultValue, onConfirm) {
    openModal(`
        <h3>${escapeHtml(title)}</h3>
        <input class="modal-input" id="modalInput" value="${escapeAttr(defaultValue || '')}" maxlength="60" />
        <div class="modal-actions">
            <button type="button" class="modal-btn" data-modal-close>取消</button>
            <button type="button" class="modal-btn primary" id="modalOk">确定</button>
        </div>
    `, (card) => {
        const input = card.querySelector('#modalInput');
        input.focus();
        input.select();
        const confirm = () => {
            const value = input.value.trim();
            if (!value) { showToast('名称不能为空'); return; }
            closeModal();
            onConfirm(value);
        };
        card.querySelector('#modalOk').addEventListener('click', confirm);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') confirm(); });
    });
}
function showConfirm(title, text, onConfirm) {
    openModal(`
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(text)}</p>
        <div class="modal-actions">
            <button type="button" class="modal-btn" data-modal-close>取消</button>
            <button type="button" class="modal-btn primary" id="modalOk">确定</button>
        </div>
    `, (card) => {
        card.querySelector('#modalOk').addEventListener('click', () => { closeModal(); onConfirm(); });
    });
}

// ---- 歌单操作 ----
function createPlaylist() {
    showPrompt('新建歌单', '', (name) => {
        if (playlists[name]) { showToast('已存在同名歌单'); return; }
        playlists[name] = [];
        currentPlaylist = name;
        savePlaylists();
        renderNav();
        showToast(`已创建歌单「${name}」`);
        openPlaylist(name);
    });
}
function renamePlaylist(name) {
    showPrompt('重命名歌单', name, (next) => {
        if (next === name) return;
        if (playlists[next]) { showToast('已存在同名歌单'); return; }
        playlists[next] = playlists[name];
        delete playlists[name];
        if (currentPlaylist === name) currentPlaylist = next;
        if (activePlaylist === name) activePlaylist = next;
        savePlaylists();
        render();
        showToast('已重命名');
    });
}
function deletePlaylist(name) {
    showConfirm('删除歌单', `确定删除「${name}」吗？此操作不可恢复。`, () => {
        delete playlists[name];
        if (currentPlaylist === name) currentPlaylist = BUILTIN_PLAYLIST;
        if (activePlaylist === name) { activePlaylist = null; page = 'home'; }
        savePlaylists();
        render();
        syncLikeButtons();
        showToast('歌单已删除');
    });
}
function addToPlaylist(key) {
    const names = Object.keys(playlists).filter(n => n !== BUILTIN_PLAYLIST).sort((a, b) => a.localeCompare(b, 'zh'));
    const options = names.map(name => `
        <button type="button" class="modal-option" data-add-to="${escapeAttr(name)}">
            <span>${escapeHtml(name)}</span><span class="count">${playlists[name].length} 首</span>
        </button>
    `).join('');
    openModal(`
        <h3>添加到歌单</h3>
        <p>${escapeHtml(displayTitle(rowMap.get(key) || { filename: key }))}</p>
        <div class="modal-options">
            ${options || '<div class="sidebar-empty">还没有歌单，请先新建</div>'}
            <button type="button" class="modal-option" id="modalNewPlaylist">${ICON.plus} <span>新建歌单并添加</span></button>
        </div>
        <div class="modal-actions"><button type="button" class="modal-btn" data-modal-close>关闭</button></div>
    `, (card) => {
        card.querySelectorAll('[data-add-to]').forEach(btn => btn.addEventListener('click', () => {
            const name = btn.dataset.addTo;
            const list = playlists[name] || (playlists[name] = []);
            if (list.includes(key)) { showToast('该歌曲已在歌单中'); closeModal(); return; }
            list.push(key);
            savePlaylists();
            closeModal();
            renderNav();
            if (page === 'home') renderMain();
            showToast(`已加入「${name}」`);
        }));
        card.querySelector('#modalNewPlaylist').addEventListener('click', () => {
            closeModal();
            showPrompt('新建歌单', '', (name) => {
                if (playlists[name]) { showToast('已存在同名歌单'); return; }
                playlists[name] = [key];
                currentPlaylist = name;
                savePlaylists();
                renderNav();
                if (page === 'home') renderMain();
                showToast(`已创建「${name}」并加入歌曲`);
            });
        });
    });
}
function syncLikeButtons() {
    const liked = playlists[LIKED_PLAYLIST] || [];
    $('likeBtn').classList.toggle('on', liked.includes(currentKey()));
    document.querySelectorAll('[data-like]').forEach(btn => {
        btn.classList.toggle('on', liked.includes(btn.dataset.like));
    });
}
function toggleLiked(key) {
    if (!playlists[LIKED_PLAYLIST]) playlists[LIKED_PLAYLIST] = [];
    const list = playlists[LIKED_PLAYLIST];
    const idx = list.indexOf(key);
    if (idx >= 0) {
        list.splice(idx, 1);
        showToast('已从「我喜欢的」移除');
    } else {
        list.push(key);
        showToast('已加入「我喜欢的」');
    }
    savePlaylists();
    if (page === 'playlist' && activePlaylist === LIKED_PLAYLIST) renderMain();
    syncLikeButtons();
}
function removeFromPlaylist(name, key) {
    const list = playlists[name];
    if (!list) return;
    const idx = list.indexOf(key);
    if (idx >= 0) list.splice(idx, 1);
    savePlaylists();
    renderNav();
    renderMain();
    syncLikeButtons();
    showToast('已从歌单移除');
}

// ---- 渲染 ----
function render() {
    renderNav();
    renderMain();
}
function renderNav() {
    document.querySelectorAll('.nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.page === page);
    });
    const nav = $('playlistNav');
    const names = Object.keys(playlists)
        .filter(name => name !== BUILTIN_PLAYLIST)
        .sort((a, b) => a.localeCompare(b, 'zh'));
    nav.innerHTML = names.length
        ? names.map(name => `
            <button type="button" class="playlist-nav-item ${page === 'playlist' && activePlaylist === name ? 'active' : ''}" data-playlist="${escapeAttr(name)}" title="${escapeAttr(name)}">
                ${ICON.music}<span>${escapeHtml(name)}</span>
            </button>
        `).join('')
        : '<div class="sidebar-empty">还没有歌单</div>';
    nav.querySelectorAll('[data-playlist]').forEach(btn => {
        btn.addEventListener('click', () => openPlaylist(btn.dataset.playlist));
    });
}
function renderMain() {
    const main = $('mainContent');
    if (page === 'search') renderSearch(main);
    else if (page === 'playlist' && activePlaylist) renderPlaylist(main, activePlaylist);
    else renderHome(main);
}
function cardCoverHtml(row) {
    return `<div class="card-cover">${ICON.music}${row ? `<img class="cover-img" src="${coverUrl(row)}" alt="">` : ''}</div>`;
}
function songCardHtml(row) {
    const key = keyOf(row);
    return `
        <article class="song-card" data-key="${escapeAttr(key)}">
            ${cardCoverHtml(row)}
            <button type="button" class="card-play" data-card-play="${escapeAttr(key)}" title="播放">${ICON.play}</button>
            <div class="card-title" title="${escapeAttr(displayTitle(row))}">${escapeHtml(displayTitle(row))}</div>
            <div class="card-sub" title="${escapeAttr(displayArtist(row))}">${escapeHtml(displayArtist(row))}</div>
        </article>
    `;
}
function playlistCardsHtml() {
    const names = Object.keys(playlists)
        .filter(name => name !== BUILTIN_PLAYLIST)
        .sort((a, b) => a.localeCompare(b, 'zh'));
    if (!names.length) return '<div class="sidebar-empty">还没有歌单，点击「新建歌单」开始创建</div>';
    return names.map(name => {
        const list = rowsForKeys(playlists[name]);
        return `
            <article class="playlist-card" data-open-playlist="${escapeAttr(name)}">
                ${cardCoverHtml(list[0])}
                <button type="button" class="card-play" data-playlist-play="${escapeAttr(name)}" title="播放歌单">${ICON.play}</button>
                <div class="card-title" title="${escapeAttr(name)}">${escapeHtml(name)}</div>
                <div class="card-sub">${list.length} 首歌曲</div>
            </article>
        `;
    }).join('');
}
function renderHome(main) {
    const recentRows = rowsForKeys(recentKeys).slice(0, 6);
    main.innerHTML = `
        <section class="hero">
            <div class="hero-eyebrow">MUSIC FOR YOU</div>
            <h1>${escapeHtml(greeting())}</h1>
            <p>共 ${rows.length} 首歌曲，发现你的下一首心动</p>
            <div class="hero-actions">
                <button type="button" class="hero-btn" id="heroRandom">${ICON.play} 随机播放</button>
                <button type="button" class="hero-btn ghost" id="heroSearch">${ICON.search} 搜索歌曲</button>
            </div>
        </section>
        <section class="section">
            <div class="section-head-row">
                <h2>为你推荐</h2>
                <button type="button" class="text-btn" id="refreshPicks">换一批</button>
            </div>
            <div class="card-grid">${picks.map(songCardHtml).join('')}</div>
        </section>
        <section class="section">
            <div class="section-head-row">
                <h2>我的歌单</h2>
                <button type="button" class="text-btn" id="homeNewPlaylist">＋ 新建歌单</button>
            </div>
            <div class="card-grid">${playlistCardsHtml()}</div>
        </section>
        ${recentRows.length ? `
        <section class="section">
            <div class="section-head-row"><h2>最近播放</h2></div>
            <div class="card-grid">${recentRows.map(songCardHtml).join('')}</div>
        </section>` : ''}
    `;
    $('heroRandom').addEventListener('click', () => playList(rows, 0, true));
    $('heroSearch').addEventListener('click', () => switchPage('search'));
    $('refreshPicks').addEventListener('click', () => { picks = sampleRows(rows, 12); renderHome(main); });
    $('homeNewPlaylist').addEventListener('click', createPlaylist);
    main.querySelectorAll('[data-card-play]').forEach(btn => btn.addEventListener('click', (e) => {
        e.stopPropagation();
        playList(rows, rows.findIndex(r => keyOf(r) === btn.dataset.cardPlay));
    }));
    main.querySelectorAll('.song-card[data-key]').forEach(card => card.addEventListener('click', () => {
        playList(rows, rows.findIndex(r => keyOf(r) === card.dataset.key));
    }));
    main.querySelectorAll('[data-open-playlist]').forEach(card => card.addEventListener('click', () => openPlaylist(card.dataset.openPlaylist)));
    main.querySelectorAll('[data-playlist-play]').forEach(btn => btn.addEventListener('click', (e) => {
        e.stopPropagation();
        playList(rowsForKeys(playlists[btn.dataset.playlistPlay]), 0);
    }));
}
function isRegexValid(pattern) {
    try {
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}
function setSearchMode(mode) {
    searchMode = mode;
    const isRegex = mode === 'regex';
    for (const btn of document.querySelectorAll('.search-mode-btn')) {
        btn.classList.toggle('active', btn.dataset.mode === mode);
    }
    const box = $('searchBox');
    if (box) {
        box.placeholder = isRegex ? '输入正则表达式，如 周杰伦|林俊杰' : '歌名 / 歌手 / 专辑 / 拼音，空格分隔多关键词';
        box.classList.toggle('regex-invalid', isRegex && !!box.value.trim() && !isRegexValid(box.value));
    }
    renderSearchResults();
}
function renderSearch(main) {
    main.innerHTML = `
        <div class="search-page">
            <div class="big-search">${ICON.search}<input type="text" id="searchBox" value="${escapeAttr(searchTerm)}" /></div>
            <div class="search-mode-row">
                <div class="search-mode-toggle" id="searchModeToggle">
                    <button type="button" class="search-mode-btn ${searchMode === 'normal' ? 'active' : ''}" data-mode="normal">普通</button>
                    <button type="button" class="search-mode-btn ${searchMode === 'regex' ? 'active' : ''}" data-mode="regex">正则</button>
                </div>
                <span class="search-hint">共 ${rows.length} 首歌曲 · 支持拼音（全拼 / 首字母）</span>
            </div>
            <div id="searchResults"></div>
        </div>
    `;
    const box = $('searchBox');
    box.placeholder = searchMode === 'regex' ? '输入正则表达式，如 周杰伦|林俊杰' : '歌名 / 歌手 / 专辑 / 拼音，空格分隔多关键词';
    const run = debounce(() => renderSearchResults(), 150);
    box.addEventListener('input', () => {
        searchTerm = box.value.trim();
        box.classList.toggle('regex-invalid', searchMode === 'regex' && !!searchTerm && !isRegexValid(searchTerm));
        run();
    });
    for (const btn of document.querySelectorAll('.search-mode-btn')) {
        btn.addEventListener('click', () => setSearchMode(btn.dataset.mode));
    }
    box.focus();
    renderSearchResults();
}
function renderSearchResults() {
    const el = $('searchResults');
    if (!el) return;
    if (!searchTerm) {
        el.innerHTML = `<div class="empty-state">${ICON.search}<p>输入关键词开始搜索</p></div>`;
        return;
    }
    let found;
    if (searchMode === 'regex') {
        if (!isRegexValid(searchTerm)) {
            el.innerHTML = `<div class="empty-state">${ICON.search}<p>正则表达式无效，请检查语法</p></div>`;
            return;
        }
        const re = new RegExp(searchTerm, 'i');
        found = rows.filter(row => re.test(String(row.title || row.filename || ''))
            || re.test(String(row.artist || '')) || re.test(String(row.album || ''))
            || re.test(String(row.filename || '')) || re.test(String(row._search || '')));
    } else {
        const terms = searchTerm.toLowerCase().split(/[\s,，;；、]+/).filter(Boolean);
        found = rows.filter(row => {
            const hay = String(row._search || [row.title, row.artist, row.album, row.filename].join(' ')).toLowerCase();
            return terms.every(t => hay.includes(t));
        });
    }
    el.innerHTML = songTableHtml(found, '没有找到匹配的歌曲');
    bindSongTable(el, found);
}
function songRowHtml(row, index, playlistName) {
    const key = keyOf(row);
    const liked = (playlists[LIKED_PLAYLIST] || []).includes(key);
    return `
        <div class="song-row ${audio.src && currentKey() === key ? 'active' : ''}" data-row-key="${escapeAttr(key)}">
            <span class="row-index">${index + 1}</span>
            <div class="row-title"><img class="mini-cover cover-img" src="${coverUrl(row)}" alt=""><span class="ellipsis">${escapeHtml(displayTitle(row))}</span></div>
            <span class="row-cell col-artist" title="${escapeAttr(displayArtist(row))}">${escapeHtml(displayArtist(row))}</span>
            <span class="row-cell col-album" title="${escapeAttr(row.album || '')}">${escapeHtml(row.album || '-')}</span>
            <span class="row-cell">${formatTime(row.duration)}</span>
            <span class="row-actions">
                <button type="button" class="icon-btn like-btn ${liked ? 'on' : ''}" data-like="${escapeAttr(key)}" title="加入我喜欢的">${ICON.heart}</button>
                ${playlistName ? `<button type="button" class="icon-btn" data-remove="${escapeAttr(key)}" data-from="${escapeAttr(playlistName)}" title="从歌单移除">${ICON.trash}</button>` : `<button type="button" class="icon-btn" data-add="${escapeAttr(key)}" title="添加到歌单">${ICON.plus}</button>`}
            </span>
        </div>
    `;
}
function songTableHtml(list, emptyText, playlistName) {
    if (!list.length) return `<div class="empty-state">${ICON.music}<p>${escapeHtml(emptyText)}</p></div>`;
    return `
        <div class="song-table">
            <div class="song-row head"><span></span><span>标题</span><span class="col-artist">歌手</span><span class="col-album">专辑</span><span>时长</span><span></span></div>
            ${list.map((row, i) => songRowHtml(row, i, playlistName)).join('')}
        </div>
    `;
}
function bindSongTable(container, list) {
    container.querySelectorAll('[data-row-key]').forEach(rowEl => rowEl.addEventListener('click', () => {
        playList(list, list.findIndex(r => keyOf(r) === rowEl.dataset.rowKey));
    }));
    container.querySelectorAll('[data-like]').forEach(btn => btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleLiked(btn.dataset.like);
    }));
    container.querySelectorAll('[data-add]').forEach(btn => btn.addEventListener('click', (e) => {
        e.stopPropagation();
        addToPlaylist(btn.dataset.add);
    }));
    container.querySelectorAll('[data-remove]').forEach(btn => btn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeFromPlaylist(btn.dataset.from, btn.dataset.remove);
    }));
}
function renderPlaylist(main, name) {
    const list = rowsForKeys(playlists[name]);
    main.innerHTML = `
        <div class="playlist-hero">
            <div class="cover">${ICON.music}${list[0] ? `<img class="cover-img" src="${coverUrl(list[0])}" alt="">` : ''}</div>
            <div>
                <h1>${escapeHtml(name)}</h1>
                <div class="meta">${list.length} 首歌曲 · 自建歌单</div>
                <div class="actions">
                    <button type="button" class="hero-btn" id="playAll">${ICON.play} 播放全部</button>
                    <button type="button" class="hero-btn ghost" id="playRandom">随机播放</button>
                    <button type="button" class="hero-btn ghost" id="renamePl">重命名</button>
                    <button type="button" class="hero-btn ghost" id="deletePl">删除</button>
                </div>
            </div>
        </div>
        <div id="playlistSongs">${songTableHtml(list, '这个歌单还没有歌曲', name)}</div>
    `;
    $('playAll').addEventListener('click', () => playList(list, 0));
    $('playRandom').addEventListener('click', () => playList(list, 0, true));
    $('renamePl').addEventListener('click', () => renamePlaylist(name));
    $('deletePl').addEventListener('click', () => deletePlaylist(name));
    bindSongTable($('playlistSongs'), list);
}
function switchPage(next) {
    page = next;
    activePlaylist = null;
    render();
    $('mainContent').scrollTop = 0;
}
function openPlaylist(name) {
    if (!playlists[name]) return;
    page = 'playlist';
    activePlaylist = name;
    currentPlaylist = name;
    savePlaylists();
    render();
    $('mainContent').scrollTop = 0;
    closeSidebar();
}

// ---- 大屏幕（左唱片 / 右歌词） ----
function renderBigLyrics() {
    const box = $('bigLyrics');
    box.innerHTML = '';
    if (!bigLyrics.length) {
        box.innerHTML = '<div class="lyrics-empty">暂无歌词</div>';
        $('lyricsCount').textContent = '';
        return;
    }
    $('lyricsCount').textContent = `${bigLyrics.length} 行`;
    const fragment = document.createDocumentFragment();
    bigLyrics.forEach((line, i) => {
        const div = document.createElement('div');
        div.className = 'lyric-line';
        div.textContent = line.text;
        div.dataset.index = String(i);
        div.addEventListener('click', () => {
            if (audio.duration) audio.currentTime = line.time;
        });
        fragment.appendChild(div);
    });
    box.appendChild(fragment);
    bigLyricIndex = -1;
}
let lyricsToken = 0;
let bigLyricsKey = '';
async function loadBigLyrics(row) {
    const key = row ? keyOf(row) : '';
    if (key && bigLyricsKey === key) {
        renderBigLyrics();
        updateBigLyrics(audio.currentTime);
        return;
    }
    bigLyricsKey = key;
    const token = ++lyricsToken;
    bigLyrics = [];
    bigLyricIndex = -1;
    renderBigLyrics();
    if (!row) return;
    const params = new URLSearchParams();
    if (row.folder && row.folder !== '.') params.set('folder', row.folder);
    params.set('song', row.filename);
    try {
        const res = await fetch(`/api/lyrics?${params.toString()}`);
        if (!res.ok || token !== lyricsToken) return;
        const data = await res.json();
        if (token !== lyricsToken) return;
        if (typeof data.lyrics === 'string') bigLyrics = parseLrc(data.lyrics);
    } catch (err) {
        console.error('加载歌词失败', err);
    }
    if (token !== lyricsToken) return;
    renderBigLyrics();
    updateBigLyrics(audio.currentTime);
}
function updateBigLyrics(currentTime) {
    if (!bigscreenOpen || !bigLyrics.length || !Number.isFinite(currentTime)) return;
    let index = -1;
    for (let i = 0; i < bigLyrics.length; i++) {
        if (bigLyrics[i].time <= currentTime) index = i;
        else break;
    }
    if (index === bigLyricIndex) return;
    bigLyricIndex = index;
    const box = $('bigLyrics');
    const lines = box.querySelectorAll('.lyric-line');
    lines.forEach((line, i) => line.classList.toggle('active', i === index));
    const active = lines[index];
    if (active) {
        const delta = active.getBoundingClientRect().top - box.getBoundingClientRect().top;
        const targetTop = box.scrollTop + delta - (box.clientHeight - active.offsetHeight) / 2;
        box.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    }
}
function updateBigscreenTrack(row) {
    if (!row) return;
    $('bigTitle').textContent = displayTitle(row);
    $('bigArtist').textContent = displayArtist(row);
    $('bigCurrent').textContent = '0:00';
    $('bigTotal').textContent = formatTime(row.duration);
    $('bigProgress').value = '0';
    $('vinylLabel').innerHTML = ICON.music + `<img class="cover-img" src="${coverUrl(row)}" alt="">`;
    loadBigLyrics(row);
}
function updateBigscreenPlayIcon() {
    const btn = $('bigPlay');
    btn.querySelector('.icon-play').style.display = audio.paused ? '' : 'none';
    btn.querySelector('.icon-pause').style.display = audio.paused ? 'none' : '';
    btn.title = audio.paused ? '播放' : '暂停';
}
function openBigscreen() {
    if (!queue.length) { showToast('请先播放一首歌曲'); return; }
    bigscreenOpen = true;
    $('bigscreen').classList.add('open');
    $('bigscreen').setAttribute('aria-hidden', 'false');
    updateBigscreenTrack(queue[queueIndex]);
    updateBigscreenPlayIcon();
    $('vinyl').classList.toggle('spinning', !audio.paused);
    updateBigLyrics(audio.currentTime);
    resizeSpectrum();
    startSpectrum();
}
function closeBigscreen() {
    bigscreenOpen = false;
    stopSpectrum();
    $('bigscreen').classList.remove('open');
    $('bigscreen').setAttribute('aria-hidden', 'true');
}
function resizeSpectrum() {
    const canvas = $('spectrumCanvas');
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
    }
}
function initSpectrum() {
    if (spectrumAudioCtx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    spectrumAudioCtx = new AudioCtx();
    spectrumAnalyser = spectrumAudioCtx.createAnalyser();
    spectrumAnalyser.fftSize = 256;
    spectrumAnalyser.smoothingTimeConstant = 0.82;
    spectrumData = new Uint8Array(spectrumAnalyser.frequencyBinCount);
    const source = spectrumAudioCtx.createMediaElementSource(audio);
    source.connect(spectrumAnalyser);
    spectrumAnalyser.connect(spectrumAudioCtx.destination);
    resizeSpectrum();
}
function drawSpectrum() {
    spectrumFrame = requestAnimationFrame(drawSpectrum);
    const canvas = $('spectrumCanvas');
    const ctx = canvas.getContext('2d');
    const width = canvas.width;
    const height = canvas.height;
    spectrumAnalyser.getByteFrequencyData(spectrumData);
    ctx.clearRect(0, 0, width, height);
    const barCount = 72;
    const slot = width / barCount;
    const barWidth = slot * 0.62;
    // 只用能量集中的低频段，镜像映射成中间高、两侧低的山峰形，避免高频段变成整齐小点
    const usableBins = Math.min(spectrumData.length, 32);
    const half = barCount / 2;
    for (let i = 0; i < barCount; i++) {
        const mirror = i < half ? i / half : (barCount - i) / half;
        const pos = (1 - mirror) * (usableBins - 1);
        const bin = Math.floor(pos);
        const frac = pos - bin;
        const v1 = spectrumData[bin] || 0;
        const v2 = spectrumData[Math.min(bin + 1, usableBins - 1)] || 0;
        const value = v1 + (v2 - v1) * frac;
        const barHeight = Math.max(3, (value / 255) * height * 0.92);
        const x = i * slot + (slot - barWidth) / 2;
        const gradient = ctx.createLinearGradient(0, height - barHeight, 0, height);
        gradient.addColorStop(0, '#f472b6');
        gradient.addColorStop(0.5, '#a855f7');
        gradient.addColorStop(1, '#3b82f6');
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.roundRect(x, height - barHeight, barWidth, barHeight, [Math.min(5, barWidth / 2), Math.min(5, barWidth / 2), 0, 0]);
        ctx.fill();
    }
}
function startSpectrum() {
    if (!bigscreenOpen || audio.paused) return;
    initSpectrum();
    if (!spectrumAudioCtx || !spectrumAnalyser) return;
    if (spectrumAudioCtx.state === 'suspended') spectrumAudioCtx.resume().catch(() => {});
    if (!document.hidden && !spectrumFrame) drawSpectrum();
}
function stopSpectrum() {
    if (spectrumFrame) {
        cancelAnimationFrame(spectrumFrame);
        spectrumFrame = null;
    }
    const canvas = $('spectrumCanvas');
    if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
}
function toggleFullscreen() {
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => showToast('退出全屏失败'));
    } else if ($('bigscreen').requestFullscreen) {
        $('bigscreen').requestFullscreen().catch(() => showToast('全屏失败，请检查浏览器设置'));
    } else {
        showToast('当前浏览器不支持全屏');
    }
}
function updateFullscreenButton() {
    const on = !!document.fullscreenElement;
    $('bigFullscreen').title = on ? '退出全屏' : '进入全屏';
    $('bigFullscreen').setAttribute('aria-label', on ? '退出全屏' : '进入全屏');
}

// ---- 播放 ----
function currentKey() {
    const row = queue[queueIndex];
    return row ? keyOf(row) : '';
}
function updatePlayer(row) {
    if (!row) return;
    $('playerTitle').textContent = displayTitle(row);
    $('playerArtist').textContent = displayArtist(row);
    $('currentTime').textContent = '0:00';
    $('totalTime').textContent = formatTime(row.duration);
    const cover = $('playerCover');
    cover.innerHTML = ICON.music + `<img class="cover-img" src="${coverUrl(row)}" alt="">`;
}
let playToken = 0;
function loadCurrent() {
    const row = queue[queueIndex];
    if (!row) return;
    const token = ++playToken;
    audio.src = songUrl(row);
    audio.load();
    audio.play().catch(err => {
        if (token === playToken && err && err.name !== 'AbortError') showToast('播放失败，请点击播放重试');
    });
    updatePlayer(row);
    syncLikeButtons();
    if (bigscreenOpen) updateBigscreenTrack(row);
    pushRecent(keyOf(row));
    document.querySelectorAll('.song-row').forEach(el => {
        el.classList.toggle('active', el.dataset.rowKey === keyOf(row));
    });
}
function playList(list, startIndex = 0, randomStart = false) {
    if (!list || !list.length) { showToast('没有可播放的歌曲'); return; }
    queue = [...list];
    // 点选歌曲始终播放选中的那首；随机模式只影响自动续播与「随机播放」按钮
    if (randomStart) queueIndex = Math.floor(Math.random() * queue.length);
    else queueIndex = Math.max(0, Math.min(startIndex, queue.length - 1));
    loadCurrent();
}
function togglePlay() {
    if (!queue.length) {
        if (rows.length) playList(rows, 0, true);
        return;
    }
    if (audio.paused) audio.play().catch(() => showToast('播放失败，请重试'));
    else audio.pause();
}
function nextTrack(auto = false) {
    if (!queue.length) return;
    if (auto && playMode === 'loop') {
        audio.currentTime = 0;
        audio.play().catch(() => showToast('播放失败，请重试'));
        return;
    }
    if (playMode === 'shuffle' || queue.length === 1) {
        let i = queueIndex;
        while (i === queueIndex && queue.length > 1) i = Math.floor(Math.random() * queue.length);
        queueIndex = i;
    } else {
        queueIndex = (queueIndex + 1) % queue.length;
    }
    loadCurrent();
}
function prevTrack() {
    if (!queue.length) return;
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    queueIndex = (queueIndex - 1 + queue.length) % queue.length;
    loadCurrent();
}
function updatePlayIcon() {
    const btn = $('playBtn');
    btn.querySelector('.icon-play').style.display = audio.paused ? '' : 'none';
    btn.querySelector('.icon-pause').style.display = audio.paused ? 'none' : '';
    btn.title = audio.paused ? '播放' : '暂停';
    $('vinyl').classList.toggle('spinning', !audio.paused);
    updateBigscreenPlayIcon();
    if (audio.paused) stopSpectrum();
    else startSpectrum();
}
function cycleMode() {
    const modes = [
        { key: 'sequence', title: '顺序播放' },
        { key: 'loop', title: '单曲循环' },
        { key: 'shuffle', title: '随机播放' }
    ];
    const idx = modes.findIndex(m => m.key === playMode);
    playMode = modes[(idx + 1) % modes.length].key;
    const mode = modes.find(m => m.key === playMode);
    $('modeBtn').title = mode.title;
    $('modeBtn').classList.toggle('on', playMode !== 'sequence');
    showToast(mode.title);
}

// ---- 侧边栏 ----
function closeSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').classList.remove('open');
}

// ---- 事件绑定 ----
function bindEvents() {
    $('themeToggle').addEventListener('click', toggleTheme);
    $('uiSwitchBtn').addEventListener('click', () => {
        localStorage.setItem(UI_KEY, 'classic');
        location.href = '/play.html';
    });
    $('createPlaylistBtn').addEventListener('click', createPlaylist);
    document.querySelectorAll('.nav-item').forEach(btn => btn.addEventListener('click', () => {
        switchPage(btn.dataset.page);
        closeSidebar();
    }));
    $('mobileNavBtn').addEventListener('click', () => {
        $('sidebar').classList.toggle('open');
        $('sidebarBackdrop').classList.toggle('open');
    });
    $('sidebarBackdrop').addEventListener('click', closeSidebar);

    $('playBtn').addEventListener('click', togglePlay);
    $('prevBtn').addEventListener('click', prevTrack);
    $('nextBtn').addEventListener('click', () => nextTrack());
    $('modeBtn').addEventListener('click', cycleMode);
    $('randomBtn').addEventListener('click', () => playList(rows, 0, true));
    $('likeBtn').addEventListener('click', () => {
        if (!queue.length) { showToast('请先播放一首歌曲'); return; }
        toggleLiked(currentKey());
    });

    $('playerCover').addEventListener('click', openBigscreen);
    $('playerCover').title = '打开大屏幕（左唱片 / 右歌词）';
    $('bigscreenClose').addEventListener('click', closeBigscreen);
    $('bigFullscreen').addEventListener('click', toggleFullscreen);
    $('bigPlay').addEventListener('click', togglePlay);
    $('bigPrev').addEventListener('click', prevTrack);
    $('bigNext').addEventListener('click', () => nextTrack());
    $('bigProgress').addEventListener('input', (e) => {
        if (audio.duration) audio.currentTime = Number(e.target.value) / 1000 * audio.duration;
    });

    audio.addEventListener('play', updatePlayIcon);
    audio.addEventListener('pause', updatePlayIcon);
    audio.addEventListener('ended', () => nextTrack(true));
    audio.addEventListener('loadedmetadata', () => {
        $('totalTime').textContent = formatTime(audio.duration);
    });
    audio.addEventListener('error', () => {
        if (!audio.getAttribute('src')) return;
        const messages = {
            1: '加载被中止', 2: '网络错误，请检查连接',
            3: '音频解码失败，文件可能损坏', 4: '音频格式不被支持'
        };
        showToast(messages[audio.error?.code] || '音频加载失败');
        updatePlayIcon();
    });
    audio.addEventListener('timeupdate', () => {
        const duration = audio.duration || 0;
        $('progress').value = duration ? Math.round(audio.currentTime / duration * 1000) : 0;
        $('currentTime').textContent = formatTime(audio.currentTime);
        if (bigscreenOpen) {
            $('bigProgress').value = duration ? Math.round(audio.currentTime / duration * 1000) : 0;
            $('bigCurrent').textContent = formatTime(audio.currentTime);
            updateBigLyrics(audio.currentTime);
        }
    });
    $('progress').addEventListener('input', (e) => {
        if (audio.duration) audio.currentTime = Number(e.target.value) / 1000 * audio.duration;
    });

    const volume = $('volume');
    const bigVolume = $('bigVolume');
    const applyVolume = (value) => {
        const v = Math.max(0, Math.min(100, Number(value) || 0));
        audio.volume = v / 100;
        audio.muted = false;
        volume.value = String(v);
        bigVolume.value = String(v);
        localStorage.setItem(VOLUME_KEY, String(v));
    };
    volume.value = String(savedVolume);
    bigVolume.value = String(savedVolume);
    audio.volume = savedVolume / 100;
    volume.addEventListener('input', (e) => applyVolume(e.target.value));
    bigVolume.addEventListener('input', (e) => applyVolume(e.target.value));
    const toggleMute = () => {
        audio.muted = !audio.muted;
        showToast(audio.muted ? '已静音' : '已取消静音');
    };
    $('volumeBtn').addEventListener('click', toggleMute);
    $('bigVolumeBtn').addEventListener('click', toggleMute);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if ($('modalLayer').classList.contains('open')) { closeModal(); return; }
            if (bigscreenOpen && !document.fullscreenElement) { closeBigscreen(); return; }
        }
        if ($('modalLayer').classList.contains('open')) return;
        if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
        if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    });
    document.addEventListener('fullscreenchange', () => {
        updateFullscreenButton();
        if (bigscreenOpen) setTimeout(resizeSpectrum, 100);
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            stopSpectrum();
        } else if (bigscreenOpen && !audio.paused) {
            resizeSpectrum();
            startSpectrum();
        }
    });
    window.addEventListener('resize', () => {
        if (bigscreenOpen) resizeSpectrum();
    });
    document.addEventListener('error', (e) => {
        if (e.target && e.target.tagName === 'IMG' && e.target.classList.contains('cover-img')) {
            e.target.style.display = 'none';
        }
    }, true);
}

// ---- 初始化 ----
async function init() {
    applyTheme(localStorage.getItem(THEME_KEY) || getSystemTheme(), false);
    const storedVolume = localStorage.getItem(VOLUME_KEY);
    savedVolume = storedVolume === null ? 80 : Math.max(0, Math.min(100, Number(storedVolume) || 0));
    bindEvents();
    loadPlaylists();
    loadRecent();
    try {
        // 优先用 bootstrap 聚合接口（命中 preload）；旧服务端可能尚无该接口，回退到 /api/library
        let libraryRows;
        const bootRes = await fetch('/api/bootstrap', { mode: 'cors', credentials: 'same-origin' });
        if (bootRes.ok) {
            const boot = await bootRes.json();
            libraryRows = boot.library;
        } else {
            const libRes = await fetch('/api/library');
            if (!libRes.ok) throw new Error(String(libRes.status));
            libraryRows = await libRes.json();
        }
        rows = libraryRows;
        rowMap = new Map(rows.map(row => [keyOf(row), row]));
        picks = sampleRows(rows, 12);
        render();
    } catch (err) {
        console.error('曲库加载失败', err);
        $('mainContent').innerHTML = `<div class="empty-state">${ICON.music}<p>曲库加载失败，请刷新重试</p></div>`;
    }
}
init();
