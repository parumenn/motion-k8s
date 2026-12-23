const DB_KEY = 'local_workspace_data';
const COMMANDS = [
    { id: 'image', label: 'Image', desc: '画像を挿入', keys: ['image', '画像', 'pic'] },
    { id: 'link', label: 'Web Link', desc: 'Webリンクを挿入', keys: ['link', 'リンク'] },
    { id: 'table', label: 'Table', desc: '表を追加', keys: ['table', '表', 'ひょう'] },
    { id: 'page', label: 'Page', desc: 'サブページを作成', keys: ['page', 'ページ'] },
    { id: 'linkpage', label: 'Link to Page', desc: '既存ページへのリンク', keys: ['linkpage', 'ページリンク'] },
    { id: 'h1', label: 'Heading 1', desc: '大見出し', keys: ['h1', '見出し1'] },
    { id: 'h2', label: 'Heading 2', desc: '中見出し', keys: ['h2', '見出し2'] },
    { id: 'h3', label: 'Heading 3', desc: '小見出し', keys: ['h3', '見出し3'] },
    { id: 'todo', label: 'To-do list', desc: 'タスク管理', keys: ['todo', 'タスク'] },
    { id: 'toggle', label: 'Toggle list', desc: '折りたたみリスト', keys: ['toggle', 'トグル'] }
];

let state = { pages: {}, rootPages: [], currentPageId: null, expandedNodes: [], recentPages: [] };
let sortableInstances = [];
let pendingImageTargetBlock = null;

let currentMediaBytes = 0;
const MAX_MEDIA_BYTES = 500 * 1024 * 1024; // 500MB 上限

// ================= 自作API 通信基盤 =================
// セッションは httpOnly Cookie (__Host-motion_session) で管理し、JWT は JS から触れない。
// currentUser は起動時に /api/auth/me (Cookie 認証) で取得してメモリ上だけに保持する。
let currentUser = null;

const API_BASE = ''; // K8s環境でフロントとバックエンドを同じドメインにする想定

// APIリクエスト用の共通関数（JWTトークンを自動付与）
async function apiFetch(endpoint, options = {}) {
    if (!options.headers) options.headers = {};
    if (!options.credentials) options.credentials = 'same-origin';
    
    if (!(options.body instanceof FormData)) {
        options.headers['Content-Type'] = 'application/json';
    }
    // JWT は httpOnly Cookie で自動送信されるため、認証ヘッダーは付けない。
    // (APIキーを使う外部クライアント向けのヘッダー認証はバックエンド側で引き続き対応)
    
    const res = await fetch(`${API_BASE}${endpoint}`, options);
    if (!res.ok) {
        let errData = {};
        try { errData = await res.json(); } catch(e) {}
        const err = new Error(errData.error || `HTTPエラー: ${res.status}`);
        err.status = res.status;
        err.code = errData.code;
        if (errData.currentUpdatedAt) err.currentUpdatedAt = errData.currentUpdatedAt;
        // セッション切れ（R2-1）：JWT は 7日で失効するが、従来は 401 を放置して
        // 保存が毎回「保存に失敗しました」になるだけだった。認証系エンドポイント自体の
        // 401（ログイン失敗）は除き、トークンを破棄してログイン画面を出す。
        if (res.status === 401 && !endpoint.startsWith('/api/auth/') && !sessionExpiredShown) {
            sessionExpiredShown = true;
            currentUser = null;
            showAuthModal();
        }
        throw err;
    }
    // DELETEなどレスポンスが空の場合の考慮
    const text = await res.text();
    return text ? JSON.parse(text) : {};
}

// ログアウト: httpOnly Cookie は JS から消せないためバックエンドの logout で消去する
async function callLogoutEndpoint() {
    try {
        await fetch(`${API_BASE}/api/auth/logout`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
    } catch (e) { /* Cookie 消去に失敗しても画面側はログイン画面へ戻す */ }
    currentUser = null;
}
async function performLogout() {
    await callLogoutEndpoint();
    location.reload();
}

// セッション切れの再ログイン導線を二重表示しないためのフラグ（ログイン成功時は reload でリセットされる）
let sessionExpiredShown = false;

// 設定を保存するヘルパー関数
// R2-8：ローカル保存に加え、サーバーへも送って他端末と同期する。
// サーバーへの送信に失敗してもローカル設定は残るため、設定変更自体は壊れない。
async function savePrefs(key, value) {
    localStorage.setItem(`motion_pref_${key}`, value);
    try {
        await apiFetch('/api/auth/prefs', {
            method: 'PUT',
            body: JSON.stringify({ prefs: collectLocalPrefs() })
        });
    } catch (e) { /* サーバー同期の失敗はローカル設定で継続 */ }
}

// savePrefs が扱うキーと、従来から使われているミラー先 localStorage キー
const PREF_MIRROR_KEYS = {
    theme: 'local_workspace_theme',
    image_quality: 'motion_image_quality',
    show_locked: 'motion_show_locked_in_home',
    search_locked: 'motion_search_locked'
};

function collectLocalPrefs() {
    const prefs = {};
    Object.keys(PREF_MIRROR_KEYS).forEach(k => {
        const v = localStorage.getItem(`motion_pref_${k}`);
        if (v !== null) prefs[k] = v;
    });
    return prefs;
}

// R2-8：起動時にサーバー設定を取り込み、他端末での変更を反映する。
// サーバーにあるキーはサーバー優先でローカルへ上書きし、テーマが変われば再適用する。
// サーバーにないキーだけがローカルにある場合は、そのキーをサーバーへ送って収束させる。
// 失敗時はローカル設定のままで継続し、初期化を壊さない。
async function syncPrefsFromServer() {
    try {
        const res = await apiFetch('/api/auth/prefs');
        const prefs = res.prefs;
        if (!prefs || typeof prefs !== 'object') return;
        let themeChanged = false;
        Object.entries(PREF_MIRROR_KEYS).forEach(([key, mirror]) => {
            if (typeof prefs[key] !== 'string') return;
            if (localStorage.getItem(`motion_pref_${key}`) !== prefs[key]) {
                localStorage.setItem(`motion_pref_${key}`, prefs[key]);
                localStorage.setItem(mirror, prefs[key]);
                if (key === 'theme') themeChanged = true;
            }
        });
        if (themeChanged) applyTheme();
        const local = collectLocalPrefs();
        const missingOnServer = Object.keys(local).some(k => !(k in prefs));
        if (missingOnServer) {
            try {
                await apiFetch('/api/auth/prefs', {
                    method: 'PUT',
                    body: JSON.stringify({ prefs: local })
                });
            } catch (e) { /* 初回移行の失敗は次回起動時に再試行される */ }
        }
    } catch (e) { /* 同期失敗時はローカル設定のままで継続 */ }
}

// ================= 複数ブロック選択・コピペ用の状態と補助関数 =================
let selectedBlocks = new Set();
let isBlockSelecting = false;
let blockSelectionStartIdx = -1;
let lastCtrlATime = 0;

function getFlatBlockElements() {
    return Array.from(document.querySelectorAll('#editor .block-wrapper'));
}

function clearBlockSelection(clearVars = true) {
    document.querySelectorAll('.selected-block').forEach(el => el.classList.remove('selected-block'));
    selectedBlocks.clear();
    if (clearVars) {
        blockSelectionStartIdx = -1;
        isBlockSelecting = false;
    }
}

function extractSingleBlock(wrapper) {
    const type = wrapper.dataset.type;
    const contentEl = wrapper.querySelector(':scope > .block-main > .block-content');
    const fileId = contentEl?.dataset.fileId || null;

    let content = '';
    if (type === 'page_link') content = contentEl?.dataset.linkId || '';
    else if (type === 'image') content = contentEl?.querySelector('img')?.src || '';
    else if (type === 'table') {
        const rows = [];
        const widths = [];
        wrapper.querySelectorAll('.motion-table tr').forEach((tr, rIdx) => {
            const r = [];
            tr.querySelectorAll('td').forEach((td, cIdx) => {
                r.push(DOMPurify.sanitize(td.innerHTML, { ALLOWED_TAGS: ['br','b','i','u','s','span'] }));
                if (rIdx === 0) widths.push(td.style.width || '');
            });
            rows.push(r);
        });
        content = JSON.stringify({ widths, rows });
    } else if (contentEl) {
        content = DOMPurify.sanitize(contentEl.innerHTML, { ALLOWED_TAGS: ['a','br','b','strong','i','em','u','s','strike','span'], ALLOWED_ATTR: ['href','target','rel','style','class'] });
    }
    
    const childrenContainer = wrapper.querySelector(':scope > .block-children');
    const children = childrenContainer ? extractBlocks(childrenContainer) : [];

    return { 
        id: wrapper.dataset.id, type, content, fileId, 
        checked: wrapper.classList.contains('checked'), 
        toggleOpen: wrapper.classList.contains('open'), 
        children 
    };
}

function regenerateBlockIds(blocks) {
    return blocks.map(b => ({
        ...b,
        id: generateId(),
        children: b.children && b.children.length > 0 ? regenerateBlockIds(b.children) : []
    }));
}

function convertBlocksToMarkdown(blocks, indent = '') {
    let md = '';
    blocks.forEach(b => {
        let prefix = '';
        if (b.type === 'h1') prefix = '# ';
        else if (b.type === 'h2') prefix = '## ';
        else if (b.type === 'h3') prefix = '### ';
        else if (b.type === 'todo') prefix = b.checked ? '- [x] ' : '- [ ] ';
        else if (b.type === 'toggle') prefix = '> ';

        let text = b.content.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
        if (b.type === 'image') text = `![画像](${b.content})`;
        if (b.type === 'page_link') text = `[ページリンク]`;

        md += `${indent}${prefix}${text}\n`;
        if (b.children && b.children.length > 0) md += convertBlocksToMarkdown(b.children, indent + '  ');
    });
    return md;
}

function deleteSelectedBlocks() {
    if (selectedBlocks.size === 0) return;
    const blocks = getFlatBlockElements();
    let firstDeletedIdx = -1;

    blocks.forEach((b, idx) => {
        if (selectedBlocks.has(b.dataset.id)) {
            if (firstDeletedIdx === -1) firstDeletedIdx = idx;
            if (b.dataset.type === 'image') {
                const imgEl = b.querySelector('img');
                const fileId = b.querySelector('.block-content')?.dataset.fileId;
                deleteImageFromStorage(imgEl?.src, fileId);
            }
            b.remove();
        }
    });

    clearBlockSelection();
    saveEditorState(true);

    const newBlocks = getFlatBlockElements();
    if (newBlocks.length === 0) {
        const temp = document.createElement('div');
        renderBlocks([{ id: generateId(), type: 'p', content: '', children: [] }], temp);
        editorEl.appendChild(temp.firstElementChild);
        editorEl.querySelector('.block-content')?.focus();
    } else {
        const targetIdx = Math.max(0, firstDeletedIdx - 1);
        const focusEl = newBlocks[targetIdx]?.querySelector('.block-content');
        if (focusEl) {
            focusEl.focus();
            if (focusEl.contentEditable === "true") setCaretPosition(focusEl, focusEl.textContent.length);
        }
    }
    reinitSortables();
}

// ================= 画像処理 (K8s API仕様) =================
async function deleteImageFromStorage(fileUrl, fileId) {
    if (!fileId) return;
    try {
        await apiFetch(`/api/uploads/${fileId}`, { method: 'DELETE' });
        console.log('Storageからファイルを削除しました:', fileId);
    } catch (e) {
        console.error('Storage削除エラー:', e);
    }
}

async function uploadAndInsertImage(file, targetBlock) {
    const qualityMode = localStorage.getItem('motion_image_quality') || 'original';
    let fileToUpload = file;

    if (qualityMode === 'compressed') {
        fileToUpload = await compressImage(file, 1200, 0.7);
    }

    try {
        const formData = new FormData();
        formData.append('image', fileToUpload);

        const res = await apiFetch('/api/uploads', {
            method: 'POST',
            body: formData 
        });

        const temp = document.createElement('div');
        renderBlocks([{ 
            id: targetBlock.dataset.id, 
            type: 'image', 
            content: res.url, 
            fileId: res.fileId, 
            children:[] 
        }], temp);
        
        targetBlock.replaceWith(temp.firstElementChild);
        saveEditorState(true); 
        reinitSortables();
    } catch (err) {
        showToast("画像のアップロードに失敗しました: " + err.message, { type: 'error' });
        console.error(err);
    }
}

let historyStack = {}; 
let historyIndex = {};

const generateId = () => '_' + Math.random().toString(36).substr(2, 9);
const clone = (obj) => JSON.parse(JSON.stringify(obj));

// ================= 認証・初期化処理 (K8s API仕様) =================
async function initApp() {
    applyTheme();
    
    const syncLoader = document.getElementById('appwrite-sync-loader');
    const syncSpinner = syncLoader?.querySelector('.looping-rhombuses-spinner');
    const syncTxt = syncLoader?.querySelector('.txt');

    try {
        if (syncLoader) {
            syncLoader.classList.remove('hidden');
            setTimeout(() => {
                if(syncSpinner) syncSpinner.classList.add('show');
                if(syncTxt) syncTxt.classList.add('show');
            }, 100);
        }

        // メールリンク（本人確認 / パスワード再設定）から来た場合はその画面を出す
        const earlyParams = new URLSearchParams(window.location.search);
        if (earlyParams.get('token')) {
            if (syncLoader) syncLoader.classList.add('hidden');
            showTokenLinkForm(earlyParams.get('mode') === 'reset' ? 'reset' : 'verify', earlyParams.get('token'));
            return;
        }

        // Cookie セッションでログイン状態を確認する (localStorage は見ない)
        const me = await apiFetch('/api/auth/me');
        currentUser = { id: me.id, email: me.email, role: me.role, status: me.status };

        // 未承認ユーザーのブロック
        if (currentUser.role !== 'admin' && currentUser.status !== 'approved') {
            if (syncLoader) syncLoader.classList.add('hidden');
            showPendingApprovalModal(currentUser.email);
            return;
        }

        document.getElementById('sidebar')?.classList.remove('hidden');
        document.getElementById('main')?.classList.remove('hidden');
        document.getElementById('login-overlay')?.classList.add('hidden');

        const userInfoText = document.getElementById('user-info-text');
        if (userInfoText) userInfoText.textContent = `ログイン中: ${currentUser.email}`;
        
        if (currentUser.role === 'admin') {
            document.getElementById('tab-btn-admin')?.classList.remove('hidden');
        }

        // UI設定の復元
        const savedUi = localStorage.getItem('motion_ui_state');
        if (savedUi) {
            const parsedUi = JSON.parse(savedUi);
            state.expandedNodes = parsedUi.expandedNodes || [];
            state.recentPages = parsedUi.recentPages || [];
        }

        // R2-8：サーバー設定を同期してからデータを読み込む（失敗時はローカル設定のまま）
        await syncPrefsFromServer();

        await loadDataFromApi();

        if (syncLoader) {
            if (syncTxt) syncTxt.textContent = '完了！';
            setTimeout(() => { syncLoader.classList.add('hidden'); }, 500);
        }

        state.expandedNodes = state.expandedNodes.filter(id => {
            const lockedBy = isPageLocked(id);
            return !lockedBy || lockedBy.isUnlockedSession;
        });

        renderTree();
        const urlParams = new URLSearchParams(window.location.search);
        const targetPage = urlParams.get('page');
        
        if (targetPage && state.pages[targetPage]) {
            openPage(targetPage, true); // true = historyに追加しない
        } else {
            if (targetPage) {
                // 存在しないページIDが指定された場合
                showToast("指定されたページは存在しないか、削除されています。", { type: 'error' });
                history.replaceState(null, '', window.location.pathname);
            }
            openPage('home', true);
        }
        calcStorageUsage();
    } catch (err) {
        if (syncLoader) syncLoader.classList.add('hidden');
        currentUser = null;
        showAuthModal();
    }
}

function showAuthModal() {
    const authOverlay = document.getElementById('login-overlay');
    if (!authOverlay) return;

    document.getElementById('sidebar')?.classList.add('hidden');
    document.getElementById('main')?.classList.add('hidden');

    const usernameInput = document.getElementById('auth-username');
    const passwordInput = document.getElementById('auth-password');
    const authSubmit = document.getElementById('auth-submit-btn');
    const authToggle = document.getElementById('auth-toggle-btn');
    const confirmInput = document.getElementById('auth-password-confirm');
    const confirmWrapper = document.getElementById('auth-password-confirm-wrapper');

    let inputsWrapper = document.getElementById('auth-inputs-wrapper');
    if (!inputsWrapper) {
        inputsWrapper = document.createElement('div');
        inputsWrapper.id = 'auth-inputs-wrapper';
        usernameInput.parentNode.insertBefore(inputsWrapper, usernameInput);
        inputsWrapper.append(usernameInput, passwordInput.parentNode, confirmWrapper, authSubmit, authToggle);
    }

    usernameInput.value = ''; passwordInput.value = '';
    if (confirmInput) confirmInput.value = '';
    inputsWrapper.classList.remove('hidden');
    authOverlay.classList.remove('hidden');
    let isSignUp = false;
    setupAuthExtraButtons();
    startConditionalPasskeyLogin();

    authToggle.onclick = () => {
        isSignUp = !isSignUp;
        document.getElementById('auth-title').textContent = isSignUp ? 'アカウント作成' : 'ログイン';
        authSubmit.textContent = isSignUp ? 'アカウントを作成' : 'ログイン';
        authToggle.textContent = isSignUp ? 'ログインへ切替' : 'アカウント作成へ切替';
        usernameInput.value = ''; passwordInput.value = '';
        if (confirmInput) confirmInput.value = '';
        passwordInput.setAttribute('autocomplete', isSignUp ? 'new-password' : 'current-password');
        isSignUp ? confirmWrapper?.classList.remove('hidden') : confirmWrapper?.classList.add('hidden');
    };

    authSubmit.onclick = async () => {
        const email = usernameInput.value.trim();
        const pass = passwordInput.value.trim();
        const confirmPass = confirmInput ? confirmInput.value.trim() : '';
        
        if (!email || !pass) return showToast('メールアドレスとパスワードを入力してください', { type: 'error' });

        if (isSignUp) {
            if (pass !== confirmPass) return showToast('パスワードと確認用パスワードが一致しません', { type: 'error' });
            if (pass.length < 12) return showToast('パスワードは12文字以上で設定してください', { type: 'error' });
        }

        try {
            if (isSignUp) {
                await apiFetch('/api/auth/register', {
                    method: 'POST',
                    body: JSON.stringify({ email })
                });
                showToast('確認メールを送信しました。メール内のリンクから本登録（パスワード設定）を完了してください。', { type: 'success', duration: 9000 });
                authToggle.click();
            } else {
                const res = await apiFetch('/api/auth/login', {
                    method: 'POST',
                    body: JSON.stringify({ email, password: pass })
                });
                currentUser = res.user;
                location.reload();
            }
        } catch (e) {
            showToast(`エラー: ${e.message}`, { type: 'error' });
        }
    };
}

document.getElementById('btn-logout')?.addEventListener('click', async () => {
    await performLogout();
});

function showPendingApprovalModal(email) {
    const authOverlay = document.getElementById('login-overlay');
    if (!authOverlay) return;

    document.getElementById('sidebar')?.classList.add('hidden');
    document.getElementById('main')?.classList.add('hidden');

    const formContainer = document.querySelector('.login-form-container .modal');
    if (formContainer) {
        formContainer.innerHTML = `
            <h3>承認待ちです</h3>
            <p style="font-size:14px; color:var(--text-main); margin:16px 0; line-height:1.6;">
                アカウント (<strong>${email}</strong>) は現在管理者の承認待ちです。<br>
                承認されるまでご利用いただけません。
            </p>
            <button type="button" id="pending-logout-btn" class="primary-btn" style="margin-bottom:8px;">ログアウトして別のアカウントでログイン</button>
        `;

        document.getElementById('pending-logout-btn').onclick = async () => {
            await performLogout();
        };
    }
    authOverlay.classList.remove('hidden');
}

// イベントリスナー: 設定が変更されたらローカルストレージとクラウド両方に保存
document.getElementById('setting-image-quality')?.addEventListener('change', (e) => {
    const val = e.target.value;
    localStorage.setItem('motion_image_quality', val);
    savePrefs('image_quality', val);
});

document.getElementById('setting-show-locked')?.addEventListener('change', (e) => {
    const val = e.target.checked;
    localStorage.setItem('motion_show_locked_in_home', val);
    savePrefs('show_locked', val);
    if(state.currentPageId === 'home') renderHome();
});

document.querySelectorAll('input[name="theme"]').forEach(r => r.onchange = (e) => { 
    const val = r.value;
    localStorage.setItem('local_workspace_theme', val); 
    applyTheme(); 
    savePrefs('theme', val);
});

document.querySelector('.settings-tab[data-tab="account"]')?.addEventListener('click', () => {
    calcStorageUsage();
    loadPasskeySection();
});

function formatBytes(bytes) {
    if (bytes === 0) return '0 Bytes';
    if (bytes < 1024) return `${bytes} Bytes`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function calcStorageUsage() {
    const usageText = document.getElementById('storage-usage-text');
    const limitText = document.getElementById('storage-limit-text');
    const barFill = document.getElementById('storage-bar-fill');
    if (!usageText) return;

    usageText.innerHTML = `テキスト・添付ファイル容量を計算中...`;

    // テキストデータの計算
    let textBytes = 0;
    try {
        const allPagesData = JSON.stringify(state.pages);
        textBytes = new Blob([allPagesData], { type: 'application/json' }).size;
    } catch (e) {}

    // 画像データの計算
    let mediaBytes = 0;
    try {
        mediaBytes = await fetchTotalMediaSize();
    } catch (e) {}

    currentMediaBytes = mediaBytes;
    const totalBytes = textBytes + mediaBytes;

    // UIへの反映
    usageText.innerHTML = `テキストデータ: ${formatBytes(textBytes)}<br>添付ファイル: ${formatBytes(mediaBytes)}`;
    
    if (limitText && barFill) {
        const usagePercent = Math.min(100, (totalBytes / MAX_MEDIA_BYTES) * 100);
        barFill.style.width = `${usagePercent}%`;
        
        if (usagePercent > 90) barFill.classList.add('danger');
        else if (usagePercent > 70) barFill.classList.add('warning');
        else barFill.classList.remove('warning', 'danger');
        
        limitText.textContent = `${formatBytes(totalBytes)} / ${formatBytes(MAX_MEDIA_BYTES)}`;
    }
}

// ================= データ同期 (K8s API仕様) =================
async function loadDataFromApi() {
    try {
        state.pages = {};
        state.rootPages = [];
        
        // ページ一覧の取得（blocksは含まれません）
        const pages = await apiFetch('/api/pages');
        
        pages.forEach(doc => {
            state.pages[doc.id] = {
                id: doc.id,
                title: doc.title || '',
                parentId: doc.parent_id || null, 
                blocks: null, 
                isLocked: doc.is_locked || false,
                password: doc.password_hash || null,
                sortOrder: doc.sort_order ?? 0
            };
            if (!doc.parent_id) state.rootPages.push(doc.id);
        });

        if (Object.keys(state.pages).length === 0) {
            const id = generateId();
            const initialPage = { 
                id, 
                title: 'はじめに', 
                parentId: null, 
                blocks: [{ id: generateId(), type: 'p', content: 'Welcome to Motion!', children: [] }], 
                isLocked: false 
            };
            state.pages[id] = initialPage;
            state.rootPages.push(id);
            await createPageInApi(initialPage);
        }
    } catch (e) {
        console.error('Data load error:', e);
    }
}

async function createPageInApi(page) {
    if (!currentUser) return;
    try {
        const payload = {
            id: page.id,
            title: page.title || '',
            parentId: page.parentId || null,
            blocks: page.blocks || [],
            isLocked: page.isLocked || false,
            passwordHash: page.password || null
        };
        const created = await apiFetch('/api/pages', { method: 'POST', body: JSON.stringify(payload) });
        // 楽観ロック (#5)：新規作成直後の updated_at を保持し、次回保存から競合検出が働くようにする
        if (created && created.updated_at) page.updatedAt = created.updated_at;
        // R2-9：新規作成直後の revision も保持する
        if (created && typeof created.revision === 'number') page.revision = created.revision;
    } catch (e) {
        console.error('Create page error:', e);
    }
}

async function saveDataToApi(pageTarget) {
    if (!currentUser) return;
    const page = pageTarget || state.pages[state.currentPageId];
    if (!page || page.id === 'home') return;

    const statusEl = document.getElementById('save-status');
    const setStatus = (text, isError) => {
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.classList.toggle('error', !!isError);
    };
    setStatus('保存中…', false);
    try {
        const payload = {
            title: page.title || '',
            parentId: page.parentId || null,
            blocks: page.blocks || [],
            isLocked: page.isLocked || false,
            passwordHash: page.password || null,
            // 楽観ロック (#5)：読込時の updated_at を送る。未取得の場合は送らず従来動作
            expectedUpdatedAt: page.updatedAt || undefined,
            // R2-9：revision が取得できている場合はそちらを優先する（整数比較で同一ミリ秒問題なし）。
            // バックエンドは expectedRevision がある場合にそれで判定する
            expectedRevision: (typeof page.revision === 'number' ? page.revision : undefined)
        };
        // K8sバックエンドはUPSERT(PUT)の動きをするよう作られています
        const saved = await apiFetch(`/api/pages/${page.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        if (saved && saved.updated_at) page.updatedAt = saved.updated_at;
        if (saved && typeof saved.revision === 'number') page.revision = saved.revision;
        setStatus('保存済み', false);
    } catch (e) {
        // セッション切れ（R2-1）：apiFetch 側でログイン画面を出しているため、状態表示もそれに合わせる
        if (e.status === 401) {
            setStatus('セッションが切れました。再ログインしてください', true);
        }
        // 楽観ロックの競合 (#5)：上書きせず中断し、警告表示だけにする。
        // 再読込するまでは同じ expectedUpdatedAt で再び 409 になるため、ローカル編集は保持される
        if (e.status === 409 || (e.message && e.message.includes('競合'))) {
            console.warn('Save conflict:', e);
            setStatus('競合：他端末で更新されました（保存していません）', true);
        // 新規作成が必要な場合のエラーハンドリング
        } else if(e.message && e.message.includes('404')) {
            await createPageInApi(page);
            setStatus('保存済み', false);
        } else {
            console.error('Update error:', e);
            setStatus('保存に失敗しました', true);
        }
    }
}

async function saveData() {
    if (state.currentPageId && state.currentPageId !== 'home') {
        await saveDataToApi(state.pages[state.currentPageId]);
    }
    const uiState = {
        expandedNodes: state.expandedNodes,
        recentPages: state.recentPages
    };
    localStorage.setItem('motion_ui_state', JSON.stringify(uiState));
}

(async () => {
    await initApp();
})();

function isPageLocked(pageId) {
    let currentId = pageId;
    while(currentId) {
        const p = state.pages[currentId];
        if(!p) break;
        if(p.isLocked) return p;
        currentId = p.parentId;
    }
    return null;
}

document.getElementById('setting-search-locked')?.addEventListener('change', (e) => {
    const val = e.target.checked;
    localStorage.setItem('motion_search_locked', val);
    savePrefs('search_locked', val);
});

function applyTheme() {
    const theme = localStorage.getItem('local_workspace_theme') || 'light';
    document.body.classList.toggle('dark-mode', theme === 'dark');
    document.querySelectorAll('input[name="theme"]').forEach(r => r.checked = (r.value === theme));
}

// ================= Undo / Redo =================
// 対象範囲（#14）：「開いているページのブロック配列」のスナップショットだけが対象。
// タイトルの編集・ページの作成/削除/移動/並び替え・ゴミ箱操作は Undo/Redo の対象外。
// ブロックの構成変更（追加・削除・移動・ドラッグ等）時にスナップショットを積む。
// Undo 履歴の永続化（R2-4）：メモリのみだった履歴を localStorage に保存し、
// リロード後も Undo/Redo が使えるようにする。保存失敗時（容量超過等）は諦めてメモリのみで継続。
const UNDO_STORAGE_KEY = 'motion_undo_history';
function saveUndoHistory(pageId) {
    try {
        const stack = historyStack[pageId];
        if (!stack || stack.length === 0) return;
        let all = {};
        try { all = JSON.parse(localStorage.getItem(UNDO_STORAGE_KEY) || '{}'); } catch (e) { all = {}; }
        // 削除済みページの履歴を掃除
        Object.keys(all).forEach(id => { if (!state.pages[id]) delete all[id]; });
        all[pageId] = { stack: stack, index: historyIndex[pageId] };
        try {
            localStorage.setItem(UNDO_STORAGE_KEY, JSON.stringify(all));
        } catch (e) {
            // 容量超過時は当該ページ分だけ残して再試行し、それでもダメなら諦める
            try { localStorage.setItem(UNDO_STORAGE_KEY, JSON.stringify({ [pageId]: all[pageId] })); } catch (e2) {}
        }
    } catch (e) { /* 永続化失敗は Undo 動作自体を壊さない */ }
}
function restoreUndoHistory(pageId) {
    try {
        const all = JSON.parse(localStorage.getItem(UNDO_STORAGE_KEY) || '{}');
        const entry = all[pageId];
        if (!entry || !Array.isArray(entry.stack) || entry.stack.length === 0) return false;
        if (!Number.isInteger(entry.index) || entry.index < 0 || entry.index >= entry.stack.length) return false;
        if (!entry.stack.every(s => Array.isArray(s))) return false;
        historyStack[pageId] = entry.stack;
        historyIndex[pageId] = entry.index;
        return true;
    } catch (e) { return false; }
}
function pushHistory(pageId) {
    if (!historyStack[pageId]) { historyStack[pageId] = []; historyIndex[pageId] = -1; }
    const currentBlocks = clone(state.pages[pageId].blocks);
    
    if(historyIndex[pageId] >= 0) {
        const lastBlocks = historyStack[pageId][historyIndex[pageId]];
        if(JSON.stringify(currentBlocks) === JSON.stringify(lastBlocks)) return;
    }
    historyStack[pageId] = historyStack[pageId].slice(0, historyIndex[pageId] + 1);
    historyStack[pageId].push(currentBlocks);
    if(historyStack[pageId].length > 50) historyStack[pageId].shift();
    else historyIndex[pageId]++;
    updateUndoButtons();
    saveUndoHistory(pageId);
}
// ロック未解除のページではエディタにブロックが表示されないため、
// 空のエディタ内容をスナップショットして既存内容を壊さないよう Undo/Redo を抑止する。
function isUndoBlocked(pageId) {
    const lockedBy = isPageLocked(pageId);
    return !!(lockedBy && !lockedBy.isUnlockedSession);
}
// 入力直後の未スナップショット状態でも Undo/Redo で入力内容が失われないよう、
// 実行前に現在のエディタ内容を履歴に積む（Redo 未来はその時点で破棄される）。
function snapshotCurrentBlocks(pageId) {
    if (pageId !== state.currentPageId || !editorEl) return;
    state.pages[pageId].blocks = extractBlocks(editorEl);
    pushHistory(pageId);
}
function executeUndo(pageId) {
    if (!historyStack[pageId] || historyStack[pageId].length === 0) return;
    if (isUndoBlocked(pageId)) return;
    snapshotCurrentBlocks(pageId);
    if (historyIndex[pageId] <= 0) return;
    historyIndex[pageId]--;
    state.pages[pageId].blocks = clone(historyStack[pageId][historyIndex[pageId]]);
    renderEditor(state.pages[pageId]); saveData(); updateUndoButtons(); saveUndoHistory(pageId);
}
function executeRedo(pageId) {
    if (!historyStack[pageId] || historyStack[pageId].length === 0) return;
    if (isUndoBlocked(pageId)) return;
    // Undo 後に編集していた場合は、その編集を新しい履歴として積み Redo 未来を破棄する。
    snapshotCurrentBlocks(pageId);
    if (historyIndex[pageId] >= historyStack[pageId].length - 1) return;
    historyIndex[pageId]++;
    state.pages[pageId].blocks = clone(historyStack[pageId][historyIndex[pageId]]);
    renderEditor(state.pages[pageId]); saveData(); updateUndoButtons(); saveUndoHistory(pageId);
}
// ページヘッダの Undo/Redo ボタンの有効・無効を履歴状態に合わせて更新する。
function updateUndoButtons() {
    const undoBtn = document.getElementById('undo-btn');
    const redoBtn = document.getElementById('redo-btn');
    if (!undoBtn || !redoBtn) return;
    const pageId = state.currentPageId;
    const stack = pageId ? historyStack[pageId] : null;
    let canUndo = false, canRedo = false;
    if (stack && stack.length > 0 && state.pages[pageId] && !isUndoBlocked(pageId)) {
        const idx = historyIndex[pageId];
        const current = JSON.stringify(state.pages[pageId].blocks);
        const atSnapshot = current === JSON.stringify(stack[idx]);
        canUndo = idx > 0 || !atSnapshot;
        canRedo = idx < stack.length - 1 && atSnapshot;
    }
    undoBtn.disabled = !canUndo;
    redoBtn.disabled = !canRedo;
}
document.getElementById('undo-btn')?.addEventListener('click', () => { if (state.currentPageId) executeUndo(state.currentPageId); });
document.getElementById('redo-btn')?.addEventListener('click', () => { if (state.currentPageId) executeRedo(state.currentPageId); });

document.addEventListener('keydown', (e) => {
    if (selectedBlocks.size > 0 && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        clearBlockSelection();
    }

    if (selectedBlocks.size > 0 && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const blocks = getFlatBlockElements();
        const selectedArray = blocks.filter(b => selectedBlocks.has(b.dataset.id));
        if (selectedArray.length === 0) return;

        const firstIdx = blocks.indexOf(selectedArray[0]);
        const lastIdx = blocks.indexOf(selectedArray[selectedArray.length - 1]);

        if (e.key === 'ArrowUp') {
            if (lastIdx > blockSelectionStartIdx) {
                const target = blocks[lastIdx];
                target.classList.remove('selected-block');
                selectedBlocks.delete(target.dataset.id);
            } else if (firstIdx > 0) {
                const target = blocks[firstIdx - 1];
                target.classList.add('selected-block');
                selectedBlocks.add(target.dataset.id);
            }
        } else if (e.key === 'ArrowDown') {
            if (firstIdx < blockSelectionStartIdx) {
                const target = blocks[firstIdx];
                target.classList.remove('selected-block');
                selectedBlocks.delete(target.dataset.id);
            } else if (lastIdx < blocks.length - 1) {
                const target = blocks[lastIdx + 1];
                target.classList.add('selected-block');
                selectedBlocks.add(target.dataset.id);
            }
        }
        return;
    }

    if (e.key === 'Escape') {
        if (selectedBlocks.size > 0) {
            clearBlockSelection();
            return;
        }
        document.getElementById('search-overlay')?.classList.add('hidden');
        document.getElementById('floating-menu')?.classList.add('hidden');
        document.getElementById('overlay')?.classList.add('hidden');
        document.getElementById('link-overlay')?.classList.add('hidden');
        document.getElementById('ext-link-overlay')?.classList.add('hidden');
        document.getElementById('settings-overlay')?.classList.add('hidden');
        closeSlashMenu();
        document.getElementById('context-menu')?.classList.add('hidden');
        return;
    }

    if ((e.key === 'Backspace' || e.key === 'Delete') && selectedBlocks.size > 0) {
        e.preventDefault();
        deleteSelectedBlocks();
        return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        const inEditor = e.target.closest('#editor');
        if (inEditor || selectedBlocks.size > 0) {
            const now = Date.now();
            const activeBlock = document.activeElement.closest('.block-wrapper');
            
            if (now - lastCtrlATime < 500 || (!activeBlock && selectedBlocks.size === 0)) {
                e.preventDefault();
                window.getSelection().removeAllRanges();
                const blocks = getFlatBlockElements();
                clearBlockSelection(false);
                blocks.forEach(b => {
                    b.classList.add('selected-block');
                    selectedBlocks.add(b.dataset.id);
                });
            } else {
                if (selectedBlocks.size > 0) clearBlockSelection();
            }
            lastCtrlATime = now;
        }
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
        e.preventDefault();
        if (e.shiftKey) executeRedo(state.currentPageId);
        else executeUndo(state.currentPageId);
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        if (e.target.tagName === 'INPUT') return;
        e.preventDefault(); executeRedo(state.currentPageId);
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault(); openSearchModal();
    }
});

// ================= サイドバー・ツリー描画 =================
const sidebar = document.getElementById('sidebar'), sidebarOverlay = document.getElementById('sidebar-overlay'), treeEl = document.getElementById('tree'), editorEl = document.getElementById('editor'), pageTitleEl = document.getElementById('page-title');
let contextMenuTargetId = null;
const contextMenuEl = document.getElementById('context-menu');
// モバイル導線 (#6)：右クリックと同じメニューを、画面内に収まる位置で開く共通処理。
// メニューは幅約 160px・高さ約 170px のため、はみ出す場合は左上へ寄せる。
function openContextMenu(pageId, pageX, pageY) {
    if (!contextMenuEl) return;
    contextMenuTargetId = pageId;
    const menuW = 170, menuH = 180;
    const maxX = window.scrollX + window.innerWidth - menuW;
    const maxY = window.scrollY + window.innerHeight - menuH;
    contextMenuEl.style.left = `${Math.max(window.scrollX + 8, Math.min(pageX, maxX))}px`;
    contextMenuEl.style.top = `${Math.max(window.scrollY + 8, Math.min(pageY, maxY))}px`;
    contextMenuEl.classList.remove('hidden');
}
// 長押しでメニューを開いた直後に続く click でページが開かないようにするための抑止フラグ
let suppressTreeClickId = null;

// ---- ページ並び順（#3）用ヘルパー ----
let draggedPageId = null;
// 同じ親を持つ兄弟ページの id 一覧を sortOrder 順で返す
function getSiblingIds(parentId) {
    const ids = parentId === null
        ? [...state.rootPages]
        : Object.values(state.pages).filter(p => p.parentId === parentId).map(p => p.id);
    return ids.sort((a, b) => (state.pages[a]?.sortOrder ?? 0) - (state.pages[b]?.sortOrder ?? 0));
}
// 兄弟の順序をローカルに反映してサーバーへ送る（失敗時は次回読込でサーバー順に戻る）
async function applySiblingOrder(parentId, orderedIds) {
    orderedIds.forEach((pid, i) => { if (state.pages[pid]) state.pages[pid].sortOrder = i; });
    if (parentId === null) state.rootPages = [...orderedIds];
    renderTree();
    try {
        await apiFetch('/api/pages/reorder', { method: 'POST', body: JSON.stringify({ parentId: parentId || null, orderedIds }) });
    } catch (e) { console.error('Reorder error:', e); }
}
// 新規ページの初期 sortOrder（同じ親の末尾）
function nextSortOrder(parentId) { return getSiblingIds(parentId).length; }

// 深い階層の現在地 (#8)：ページを開くとき、その祖先をすべて展開対象に入れる。
// ロックされた祖先は renderTree 側で展開が抑止されるため、ロック中は子孫が
// 見えないままになり、解除後の openPage 再呼出で初めて展開される（安全側の挙動）。
function expandAncestors(pageId) {
    let cur = state.pages[pageId]?.parentId;
    while (cur) {
        if (!state.expandedNodes.includes(cur)) state.expandedNodes.push(cur);
        cur = state.pages[cur]?.parentId;
    }
}

function renderTree() {
    if(!treeEl) return;
    // ツリーのスクロール位置を保持する（R2-3）：再描画で innerHTML を作り直すと
    // スクロールが先頭に戻ってしまうため、描画後に復元する。
    const treeScroller = document.querySelector('.tree-container');
    const prevScrollTop = treeScroller ? treeScroller.scrollTop : 0;
    treeEl.innerHTML = '';
    // 現在ページの祖先集合（ハイライト用）。深い階層でも現在地の経路が分かる。
    const ancestorIds = new Set();
    let ancestorCur = state.pages[state.currentPageId]?.parentId;
    while (ancestorCur) {
        ancestorIds.add(ancestorCur);
        ancestorCur = state.pages[ancestorCur]?.parentId;
    }
    // 兄弟は sortOrder 順に表示する（同値の場合は API 返却順＝作成順を保つ安定ソート）。
    const sortSiblingIds = (ids) => [...ids].sort((a, b) => (state.pages[a]?.sortOrder ?? 0) - (state.pages[b]?.sortOrder ?? 0));
    const buildTree = (pageIds, container, level) => {
        pageIds.forEach(id => {
            const page = state.pages[id]; if (!page) return;
            const children = sortSiblingIds(Object.values(state.pages).filter(p => p.parentId === id).map(p => p.id));
            const item = document.createElement('div');
            item.className = `tree-item ${state.currentPageId === id ? 'active' : ''} ${ancestorIds.has(id) ? 'ancestor' : ''}`;
            item.dataset.pageId = id;
            item.style.paddingLeft = `${16 + level * 16}px`;
            
            const lockedBy = isPageLocked(id);
            const isUnlocked = !lockedBy || lockedBy.isUnlockedSession;
            const isExpanded = isUnlocked && state.expandedNodes.includes(id);
            
            const toggle = document.createElement('div'); toggle.className = 'tree-toggle';
            toggle.innerHTML = children.length > 0 ? (isExpanded ? '▼' : '▶') : '•';
            // キーボード操作 (R2-5)：子を持つ場合のみ展開トグルをフォーカス可能にし、
            // Enter/Space でマウスと同じ展開・折りたたみを行う（子なしの「•」は操作対象外）。
            if (children.length > 0) {
                toggle.setAttribute('role', 'button');
                toggle.tabIndex = 0;
                toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
                toggle.setAttribute('aria-label', '子ページの展開・折りたたみ');
                toggle.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle.click(); }
                });
            }
            
            const title = document.createElement('div'); title.className = 'tree-title';
            let titleText = page.title || '無題';
            if (page.isLocked) {
                const icon = page.isUnlockedSession ? '🔓' : '🔒';
                titleText = `${icon} ${titleText}`;
            }
            title.textContent = titleText;
            // 深い階層の現在地 (#8)：長いタイトルは省略表示になるため、全文をツールチップで見せる
            title.title = page.title || '無題';

            // モバイル導線 (#6)：右クリックできない環境でも同じメニューを開ける「…」ボタン。
            // ボタン自体の click はバブリングを止め、ページを開かないようにする。
            const menuBtn = document.createElement('button');
            menuBtn.type = 'button';
            menuBtn.className = 'tree-item-menu';
            menuBtn.textContent = '⋮';
            menuBtn.setAttribute('aria-label', 'ページメニュー');
            menuBtn.title = 'ページメニュー';
            menuBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const rect = menuBtn.getBoundingClientRect();
                openContextMenu(id, window.scrollX + rect.left, window.scrollY + rect.bottom);
            });

            item.append(toggle, title, menuBtn);
            
            // 並び替え：同じ親を持つ兄弟間でのドラッグ＆ドロップ（#3）。
            // 親をまたぐ移動は対象外とし、ドロップ先が別親の場合は受け付けない。
            item.draggable = true;
            item.addEventListener('dragstart', (e) => {
                draggedPageId = id;
                e.dataTransfer.effectAllowed = 'move';
                try { e.dataTransfer.setData('text/plain', id); } catch (_) {}
                item.classList.add('dragging');
            });
            item.addEventListener('dragend', () => {
                item.classList.remove('dragging');
                document.querySelectorAll('.drop-before, .drop-after').forEach(el => el.classList.remove('drop-before', 'drop-after'));
                draggedPageId = null;
            });
            item.addEventListener('dragover', (e) => {
                if (!draggedPageId || draggedPageId === id) return;
                const dragged = state.pages[draggedPageId];
                if (!dragged || dragged.parentId !== page.parentId) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const rect = item.getBoundingClientRect();
                const after = (e.clientY - rect.top) > rect.height / 2;
                item.classList.toggle('drop-after', after);
                item.classList.toggle('drop-before', !after);
            });
            item.addEventListener('dragleave', () => item.classList.remove('drop-before', 'drop-after'));
            item.addEventListener('drop', (e) => {
                e.preventDefault();
                item.classList.remove('drop-before', 'drop-after');
                if (!draggedPageId || draggedPageId === id) return;
                const dragged = state.pages[draggedPageId];
                if (!dragged || dragged.parentId !== page.parentId) return;
                const rect = item.getBoundingClientRect();
                const after = (e.clientY - rect.top) > rect.height / 2;
                const siblings = getSiblingIds(page.parentId);
                const from = siblings.indexOf(draggedPageId);
                let to = siblings.indexOf(id) + (after ? 1 : 0);
                if (from < to) to--;
                if (from < 0 || from === to) return;
                siblings.splice(from, 1);
                siblings.splice(to, 0, draggedPageId);
                applySiblingOrder(page.parentId, siblings);
            });
            
            // モバイル導線 (#6)：長押し（約600ms・ほぼ静止）でも同じメニューを開く。
            // 移動したらキャンセルするのでスクロールと競合しない。長押し後に来る
            // click は suppressTreeClickId で抑止し、ページを開かないようにする。
            let longPressTimer = null, longPressX = 0, longPressY = 0;
            const clearLongPress = () => { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } };
            item.addEventListener('touchstart', (e) => {
                if (e.touches.length !== 1) return;
                clearLongPress();
                longPressX = e.touches[0].pageX; longPressY = e.touches[0].pageY;
                longPressTimer = setTimeout(() => {
                    longPressTimer = null;
                    suppressTreeClickId = id;
                    openContextMenu(id, longPressX, longPressY);
                }, 600);
            }, { passive: true });
            item.addEventListener('touchmove', (e) => {
                if (!longPressTimer || e.touches.length !== 1) return;
                if (Math.abs(e.touches[0].pageX - longPressX) > 12 || Math.abs(e.touches[0].pageY - longPressY) > 12) clearLongPress();
            }, { passive: true });
            item.addEventListener('touchend', clearLongPress);
            item.addEventListener('touchcancel', clearLongPress);

            item.onclick = (e) => {
                if (suppressTreeClickId === id) { suppressTreeClickId = null; return; }
                if(e.target === toggle && children.length > 0) {
                    const isHidden = childContainer.classList.contains('hidden');
                    if (isHidden) {
                        const lockedBy = isPageLocked(id);
                        if (lockedBy && !lockedBy.isUnlockedSession) {
                            e.stopPropagation();
                            showPasswordModal(lockedBy.id, () => {
                                if (!state.expandedNodes.includes(id)) state.expandedNodes.push(id);
                                saveData(); renderTree();
                            });
                            return;
                        }
                        childContainer.classList.remove('hidden'); toggle.innerHTML = '▼';
                        toggle.setAttribute('aria-expanded', 'true');
                        if (!state.expandedNodes.includes(id)) state.expandedNodes.push(id);
                    } else {
                        childContainer.classList.add('hidden'); toggle.innerHTML = '▶';
                        toggle.setAttribute('aria-expanded', 'false');
                        state.expandedNodes = state.expandedNodes.filter(n => n !== id);
                    }
                    saveData(); e.stopPropagation(); return;
                }
                openPage(id);
            };
            item.oncontextmenu = (e) => {
                e.preventDefault(); e.stopPropagation();
                openContextMenu(id, e.pageX, e.pageY);
            };
            container.appendChild(item);

            const childContainer = document.createElement('div');
            childContainer.className = `tree-children ${isExpanded ? '' : 'hidden'}`;
            if (children.length > 0) buildTree(children, childContainer, level + 1);
            container.appendChild(childContainer);
        });
    };
    buildTree(sortSiblingIds(state.rootPages), treeEl, 0);
    document.getElementById('btn-home').classList.toggle('active', state.currentPageId === 'home');
    if (treeScroller) treeScroller.scrollTop = prevScrollTop;
}

// タイトル入力時のツリー更新（R2-3）：毎キーストロークの renderTree() 全再描画をやめ、
// 該当ノードのタイトル表示だけを更新する（スクロール位置・展開状態・ドラッグ状態に影響しない）。
function updateTreeTitle(pageId) {
    const titleEl = treeEl?.querySelector(`.tree-item[data-page-id="${pageId}"] .tree-title`);
    if (!titleEl) return;
    const page = state.pages[pageId];
    if (!page) return;
    let titleText = page.title || '無題';
    if (page.isLocked) titleText = `${page.isUnlockedSession ? '🔓' : '🔒'} ${titleText}`;
    titleEl.textContent = titleText;
    titleEl.title = page.title || '無題';
}

document.getElementById('sidebar-toggle-btn').addEventListener('click', () => { sidebar.classList.add('open'); sidebarOverlay.classList.add('active'); });
sidebarOverlay.addEventListener('click', () => { sidebar.classList.remove('open'); sidebarOverlay.classList.remove('active'); });

document.getElementById('add-page-btn').addEventListener('click', async () => {
    const id = generateId(); 
    const newPage = { 
        id, 
        title: '', 
        parentId: null, 
        sortOrder: nextSortOrder(null),
        blocks: [{ id: generateId(), type: 'p', content: '', children: [] }] 
    };
    state.pages[id] = newPage;
    state.rootPages.push(id); 
    await createPageInApi(newPage);
    saveData(); 
    renderTree(); 
    openPage(id); 
    setTimeout(() => pageTitleEl.focus(), 10);
});

document.getElementById('ctx-add-subpage')?.addEventListener('click', async () => {
    const childId = generateId();
    const childPage = { 
        id: childId, 
        title: '', 
        parentId: contextMenuTargetId, 
        sortOrder: nextSortOrder(contextMenuTargetId),
        blocks: [{ id: generateId(), type: 'p', content: '', children: [] }] 
    };
    state.pages[childId] = childPage;
    if(!state.expandedNodes.includes(contextMenuTargetId)) state.expandedNodes.push(contextMenuTargetId);
    await createPageInApi(childPage);
    saveData(); 
    renderTree(); 
    openPage(childId); 
    setTimeout(() => pageTitleEl?.focus(), 10);
});

document.getElementById('ctx-move-up')?.addEventListener('click', () => {
    contextMenuEl?.classList.add('hidden');
    const page = state.pages[contextMenuTargetId]; if (!page) return;
    const siblings = getSiblingIds(page.parentId);
    const idx = siblings.indexOf(contextMenuTargetId);
    if (idx <= 0) return;
    [siblings[idx - 1], siblings[idx]] = [siblings[idx], siblings[idx - 1]];
    applySiblingOrder(page.parentId, siblings);
});

document.getElementById('ctx-move-down')?.addEventListener('click', () => {
    contextMenuEl?.classList.add('hidden');
    const page = state.pages[contextMenuTargetId]; if (!page) return;
    const siblings = getSiblingIds(page.parentId);
    const idx = siblings.indexOf(contextMenuTargetId);
    if (idx < 0 || idx >= siblings.length - 1) return;
    [siblings[idx], siblings[idx + 1]] = [siblings[idx + 1], siblings[idx]];
    applySiblingOrder(page.parentId, siblings);
});

document.getElementById('ctx-delete-page')?.addEventListener('click', async () => {
    contextMenuEl?.classList.add('hidden');
    if(await showConfirm("このページをゴミ箱に移動しますか？（サブページも一緒に移動します。ゴミ箱から復元できます）")) {
        (async () => {
            // 子孫はサーバー側でまとめてゴミ箱へ移動するので、DELETE は1回だけ送る
            try {
                await apiFetch(`/api/pages/${contextMenuTargetId}`, { method: 'DELETE' });
            } catch (err) {
                console.error('Server delete error:', err);
            }
            // フロント側では対象サブツリー全体を state から除去する
            const collectSubtree = (id, acc) => {
                acc.push(id);
                Object.values(state.pages).filter(p => p.parentId === id).forEach(child => collectSubtree(child.id, acc));
                return acc;
            };
            const removedIds = collectSubtree(contextMenuTargetId, []);
            const wasCurrentOpen = removedIds.includes(state.currentPageId);
            removedIds.forEach(id => {
                delete state.pages[id];
                state.rootPages = state.rootPages.filter(rid => rid !== id);
                state.expandedNodes = state.expandedNodes.filter(rid => rid !== id);
                state.recentPages = state.recentPages.filter(rid => rid !== id);
            });
            await saveData();
            if(wasCurrentOpen) openPage('home');
            else renderTree();
        })();
    }
});

// ================= ゴミ箱 =================

async function openTrashModal() {
    const overlay = document.getElementById('trash-overlay');
    const listEl = document.getElementById('trash-list');
    if (!overlay || !listEl) return;
    overlay.classList.remove('hidden');
    listEl.innerHTML = '<div class="trash-empty">読み込み中…</div>';
    try {
        const pages = await apiFetch('/api/pages?includeDeleted=true');
        const trashed = pages.filter(p => p.deleted_at);
        // 削除日時の新しい順に表示
        trashed.sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at));
        renderTrashList(trashed);
    } catch (e) {
        console.error('Trash load error:', e);
        listEl.innerHTML = '<div class="trash-empty">ゴミ箱の読み込みに失敗しました</div>';
    }
}

function renderTrashList(trashed) {
    const listEl = document.getElementById('trash-list');
    if (!listEl) return;
    // R2-6: ゴミ箱の有効期限（削除から30日で自動完全削除）の通知と手動パージ。
    const notice = document.createElement('div');
    notice.className = 'trash-notice';
    notice.textContent = 'ゴミ箱のページは削除から30日後に自動で完全削除されます。残しておきたいページは期限までに復元してください。';
    if (trashed.length === 0) {
        listEl.innerHTML = '';
        listEl.appendChild(notice);
        const empty = document.createElement('div');
        empty.className = 'trash-empty';
        empty.textContent = 'ゴミ箱は空です';
        listEl.appendChild(empty);
        return;
    }
    listEl.innerHTML = '';
    listEl.appendChild(notice);
    const purgeBtn = document.createElement('button');
    purgeBtn.className = 'trash-purge-btn';
    purgeBtn.textContent = '期限切れ（30日経過）を今すぐ削除';
    purgeBtn.addEventListener('click', async () => {
        if(!(await showConfirm("削除から30日を経過したゴミ箱ページをすべて完全に削除しますか？この操作は元に戻せません。", { danger: true }))) return;
        try {
            const result = await apiFetch('/api/pages/trash/purge', { method: 'POST' });
            showToast(`${result.purged}件の期限切れページを削除しました`, { type: 'success' });
            openTrashModal();
        } catch (e) {
            console.error('Trash purge error:', e);
            showToast('期限切れページの削除に失敗しました', { type: 'error' });
        }
    });
    listEl.appendChild(purgeBtn);
    trashed.forEach(page => {
        const row = document.createElement('div');
        row.className = 'trash-row';
        const deletedDate = page.deleted_at ? new Date(page.deleted_at).toLocaleString('ja-JP') : '';
        // 有効期限：削除日時＋30日。残り7日以内は警告表示。
        const deletedAt = page.deleted_at ? new Date(page.deleted_at) : null;
        const expiryAt = deletedAt ? new Date(deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000) : null;
        const daysLeft = expiryAt ? Math.ceil((expiryAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000)) : null;
        if (daysLeft !== null && daysLeft <= 7) row.classList.add('trash-expiring');
        const expiryText = expiryAt
            ? (daysLeft <= 0 ? '期限切れ（次回定期実行で自動削除されます）' : `自動削除: ${expiryAt.toLocaleString('ja-JP')}（あと${daysLeft}日）`)
            : '';
        const info = document.createElement('div');
        info.className = 'trash-info';
        const titleEl = document.createElement('div');
        titleEl.className = 'trash-title';
        titleEl.textContent = page.title || '無題';
        const dateEl = document.createElement('div');
        dateEl.className = 'trash-date';
        dateEl.textContent = `削除: ${deletedDate} ／ ${expiryText}`;
        info.appendChild(titleEl);
        info.appendChild(dateEl);
        const restoreBtn = document.createElement('button');
        restoreBtn.className = 'trash-restore-btn';
        restoreBtn.textContent = '復元';
        restoreBtn.addEventListener('click', async () => {
            try {
                await apiFetch(`/api/pages/${page.id}/restore`, { method: 'POST' });
                await loadDataFromApi();
                renderTree();
                openTrashModal();
            } catch (e) {
                console.error('Restore error:', e);
                showToast('復元に失敗しました', { type: 'error' });
            }
        });
        const permanentBtn = document.createElement('button');
        permanentBtn.className = 'trash-permanent-btn';
        permanentBtn.textContent = '完全に削除';
        permanentBtn.addEventListener('click', async () => {
            if(!(await showConfirm("このページを完全に削除しますか？この操作は元に戻せません。", { danger: true }))) return;
            try {
                await apiFetch(`/api/pages/${page.id}/permanent`, { method: 'DELETE' });
                openTrashModal();
            } catch (e) {
                console.error('Permanent delete error:', e);
                showToast('完全削除に失敗しました', { type: 'error' });
            }
        });
        row.appendChild(info);
        row.appendChild(restoreBtn);
        row.appendChild(permanentBtn);
        listEl.appendChild(row);
    });
}

document.getElementById('trash-btn')?.addEventListener('click', openTrashModal);
document.getElementById('trash-close-btn')?.addEventListener('click', () => {
    document.getElementById('trash-overlay')?.classList.add('hidden');
});
document.addEventListener('click', (e) => { if (!e.target.closest('#context-menu')) contextMenuEl?.classList.add('hidden'); });

function updateBreadcrumb(pageId) {
    const breadcrumbEl = document.getElementById('breadcrumb');
    if (pageId === 'home') { breadcrumbEl.innerHTML = ''; return; }
    
    let path = [], currentId = pageId;
    while (currentId) { const p = state.pages[currentId]; if (!p) break; path.unshift(p); currentId = p.parentId; }
    breadcrumbEl.innerHTML = '';
    path.forEach((p, i) => {
        const span = document.createElement('span'); span.className = 'breadcrumb-item'; span.textContent = p.title || '無題'; span.onclick = () => openPage(p.id);
        breadcrumbEl.appendChild(span);
        if (i < path.length - 1) { const sep = document.createElement('span'); sep.className = 'breadcrumb-separator'; sep.textContent = '/'; breadcrumbEl.appendChild(sep); }
    });
}

function trackRecentPage(id) {
    if (!state.recentPages) state.recentPages = [];
    state.recentPages = state.recentPages.filter(pid => pid !== id);
    state.recentPages.unshift(id);
    if(state.recentPages.length > 12) state.recentPages.pop();
    saveData();
}

function renderHome() {
    const container = document.getElementById('home-recent-pages');
    container.innerHTML = '';
    const showLocked = localStorage.getItem('motion_show_locked_in_home') === 'true';
    
    let displayPages = [];
    if (state.recentPages) {
        state.recentPages.forEach(pid => {
            if (state.pages[pid]) {
                const lockedBy = isPageLocked(pid);
                if (lockedBy && !showLocked) return;
                displayPages.push(state.pages[pid]);
            }
        });
    }

    if (displayPages.length === 0) {
        container.innerHTML = '<div style="color:var(--text-muted); font-size:14px;">履歴はありません</div>';
        return;
    }

    displayPages.forEach(p => {
        const card = document.createElement('div');
        card.className = 'recent-page-card';
        // M-01: titles are untrusted data — never interpolate into innerHTML.
        card.innerHTML = `<svg class="icon"><use href="#icon-page"></use></svg> <span></span>`;
        card.querySelector('span').textContent = p.title || '無題';
        if (p.isLocked) {
            card.insertAdjacentHTML('beforeend', `<svg class="icon" style="margin-left:auto; width:14px; height:14px;"><use href="#icon-lock"></use></svg>`);
        }
        card.onclick = () => openPage(p.id);
        container.appendChild(card);
    });
}

document.getElementById('btn-home').addEventListener('click', () => openPage('home'));


async function openPage(id, isHistoryBack = false) {
    // 深い階層の現在地 (#8)：開くページの祖先を自動展開し、ツリー上で現在地が見えるようにする
    if (id !== 'home' && state.pages[id]) expandAncestors(id);
    if (id === 'home') {
        state.currentPageId = 'home';
        document.getElementById('editor-wrapper').classList.add('hidden');
        document.getElementById('empty-state').classList.add('hidden');
        document.getElementById('inline-loading').classList.add('hidden');
        document.getElementById('home-wrapper').classList.remove('hidden');
        document.getElementById('mobile-topbar-title').textContent = 'Motion';
        
        document.title = 'Motion'; // タブ名を更新
        // 履歴を更新（サブディレクトリ配置を考慮し pathname を使用）
        if (!isHistoryBack) history.pushState({ pageId: 'home' }, '', window.location.pathname);
        
        renderTree(); renderHome(); updateBreadcrumb('home');
        if (window.innerWidth <= 1024) { sidebar.classList.remove('open'); sidebarOverlay.classList.remove('active'); }
        return;
    }

    const lockedBy = isPageLocked(id);
    if (lockedBy && !lockedBy.isUnlockedSession) {
        showPasswordModal(lockedBy.id, () => {
            if (!state.expandedNodes.includes(lockedBy.id)) {
                state.expandedNodes.push(lockedBy.id);
                saveData();
            }
            openPage(id, isHistoryBack); // 再帰呼び出し時もフラグを引き継ぐ
        }); 
        return; 
    }
    
    const page = state.pages[id];

    document.getElementById('empty-state').classList.add('hidden'); 
    document.getElementById('home-wrapper').classList.add('hidden');
    
    // まだ読み込まれていない場合のみローディングUIを出す
    if (page.blocks === null) {
        document.getElementById('editor-wrapper').classList.add('hidden');
        // ローディング表示（#16）：開くページのタイトルを先に表示し、取得完了まで何を開いているか分かるようにする
        document.getElementById('inline-loading-title').textContent = page.title || '無題';
        document.getElementById('mobile-topbar-title').textContent = page.title || '無題';
        document.getElementById('inline-loading').classList.remove('hidden');
        
        if (page.id) {
            try {
                const doc = await apiFetch(`/api/pages/${page.id}`);
                let parsedBlocks = doc.blocks;
                if (typeof parsedBlocks === 'string') {
                    try { parsedBlocks = JSON.parse(parsedBlocks); } catch (err) { parsedBlocks = []; }
                }
                if (!Array.isArray(parsedBlocks)) {
                    parsedBlocks = [{ id: generateId(), type: 'p', content: '', children: [] }];
                }
                page.blocks = parsedBlocks;
                // 楽観ロック (#5)：読込時点の updated_at を保持する
                if (doc.updated_at) page.updatedAt = doc.updated_at;
                // R2-9：読込時点の revision も保持し、次回保存から整数比較で競合検出する
                if (typeof doc.revision === 'number') page.revision = doc.revision;
            } catch (err) {
                console.error("Failed to load blocks:", err);
                page.blocks = [{ id: generateId(), type: 'p', content: '読み込みエラーが発生しました。', children: [] }];
            }
        } else {
            page.blocks = [{ id: generateId(), type: 'p', content: '', children: [] }];
        }
    }

    document.getElementById('inline-loading').classList.add('hidden');
    document.getElementById('editor-wrapper').classList.remove('hidden');

    trackRecentPage(id);
    state.currentPageId = id; renderTree(); updateBreadcrumb(id);
    
    pageTitleEl.textContent = page.title || '';
    document.getElementById('mobile-topbar-title').textContent = page.title || '無題';
    
    document.title = `${page.title || '無題'} - Motion`; // タブ名を更新
    // URLを更新
    if (!isHistoryBack) history.pushState({ pageId: id }, '', `${window.location.pathname}?page=${id}`);
    
    const lockBtn = document.getElementById('lock-btn');
    if (page.isLocked) { lockBtn.classList.add('locked'); document.getElementById('lock-text').textContent = 'ロックを解除'; }
    else { lockBtn.classList.remove('locked'); document.getElementById('lock-text').textContent = 'ロック'; }
    
    if(!historyStack[id] && !restoreUndoHistory(id)) pushHistory(id);
    renderEditor(page);
    updateUndoButtons();
    if (window.innerWidth <= 1024) { sidebar.classList.remove('open'); sidebarOverlay.classList.remove('active'); }

    prefetchChildren(id);
    const newUrl = id === 'home' ? '/' : `/?page=${id}`;
    // 現在のURLと異なる場合のみ pushState を実行
    if (window.location.pathname + window.location.search !== newUrl) {
        history.pushState({ pageId: id }, '', newUrl);
    }
}

async function prefetchChildren(parentId) {
    const children = Object.values(state.pages).filter(p => p.parentId === parentId);
    const toFetch = children.filter(p => p.blocks === null && p.id);
    
    if (toFetch.length === 0) return;

    const promises = toFetch.map(async (page) => {
        try {
            const doc = await apiFetch(`/api/pages/${page.id}`);
            let parsedBlocks = doc.blocks;
            if (typeof parsedBlocks === 'string') {
                try { parsedBlocks = JSON.parse(parsedBlocks); } catch (err) { parsedBlocks = []; }
            }
            if (!Array.isArray(parsedBlocks)) {
                parsedBlocks = [{ id: generateId(), type: 'p', content: '', children: [] }];
            }
            page.blocks = parsedBlocks;
            // 楽観ロック (#5)：読込時点の updated_at を保持する
            if (doc.updated_at) page.updatedAt = doc.updated_at;
            // R2-9：読込時点の revision も保持する
            if (typeof doc.revision === 'number') page.revision = doc.revision;
        } catch(e) {
            console.warn('Prefetch failed for:', page.id, e);
        }
    });

    Promise.allSettled(promises);
}

let titleDebounceTimer = null;
pageTitleEl.addEventListener('input', (e) => {
    const val = e.target.textContent;
    state.pages[state.currentPageId].title = val; 
    document.getElementById('mobile-topbar-title').textContent = val || '無題';
    document.title = `${val || '無題'} - Motion`; // ★追加：ブラウザのタブ名も同期
    updateTreeTitle(state.currentPageId);
    updateBreadcrumb(state.currentPageId);
    document.querySelectorAll(`.block-content[data-link-id="${state.currentPageId}"]`).forEach(el => { el.textContent = `📄 ${val || '無題'}`; });

    clearTimeout(titleDebounceTimer);
    titleDebounceTimer = setTimeout(async () => {
        await saveData();
    }, 200);
});

pageTitleEl.addEventListener('keydown', (e) => {
    // IME と Enter の競合 (#9)：変換確定の Enter ではフォーカス移動しない
    if (e.isComposing) return;
    if (e.key === 'Enter') { 
        e.preventDefault(); 
        const firstBlock = document.querySelector('#editor .block-content'); 
        if (firstBlock) {
            firstBlock.focus();
            if (firstBlock.contentEditable === "true") {
                setCaretPosition(firstBlock, 0);
            }
        }
    }
});

const overlayIds = ['overlay', 'search-overlay', 'link-overlay', 'ext-link-overlay', 'settings-overlay', 'trash-overlay'];
overlayIds.forEach(id => {
    document.getElementById(id)?.addEventListener('click', e => {
        if (e.target.id === id) {
            if (id === 'overlay') document.getElementById('modal-cancel')?.click();
            else if (id === 'link-overlay') document.getElementById('link-cancel')?.click();
            else if (id === 'ext-link-overlay') document.getElementById('ext-link-cancel')?.click();
            else if (id === 'settings-overlay') document.getElementById('settings-close')?.click();
            else e.target.classList.add('hidden');
        }
    });
});

function showPasswordModal(lockParentId, onSuccess) {
    const overlay = document.getElementById('overlay'), modalPass = document.getElementById('modal-pass');
    overlay.classList.remove('hidden'); 
    modalPass.value = ''; 
    modalPass.focus();
    
    document.getElementById('modal-submit').onclick = async () => {
        const pass = modalPass.value;
        const parentPage = state.pages[lockParentId];

        // M-03 以降、サーバーは password_hash を返さないため手元では照合できない
        // （旧実装は null と比較することになり、再読込後は正しいパスワードでも必ず不一致だった）。
        // 照合はサーバー側 (POST /api/pages/:id/verify-password) で行い、ok/ng だけを受け取る。
        try {
            const result = await apiFetch(`/api/pages/${lockParentId}/verify-password`, { method: 'POST', body: JSON.stringify({ password: pass }) });
            if (result && result.ok) {
                parentPage.isUnlockedSession = true;
                modalPass.value = '';
                overlay.classList.add('hidden');
                if(onSuccess) onSuccess();
            } else {
                showToast("パスワードが間違っています。", { type: 'error' });
                modalPass.value = '';
                modalPass.focus();
            }
        } catch (e) {
            showToast(e.message || "パスワードの確認に失敗しました。", { type: 'error' });
            modalPass.value = '';
            modalPass.focus();
        }
    };
}

document.getElementById('modal-cancel')?.addEventListener('click', () => {
    document.getElementById('overlay').classList.add('hidden');
    
    // キャンセル時は、現在実際に描画されているページIDに合わせてURLを修正する
    const currentId = state.currentPageId || 'home';
    if (currentId === 'home') {
        history.replaceState({ pageId: 'home' }, '', window.location.pathname);
    } else {
        history.replaceState({ pageId: currentId }, '', `${window.location.pathname}?page=${currentId}`);
    }
    
    // アプリを開いて最初にアクセスしたURLがロックされており、キャンセルした場合のフェイルセーフ
    if (!state.currentPageId) {
        openPage('home', true);
    }
});
document.getElementById('lock-btn')?.addEventListener('click', async () => {
    const page = state.pages[state.currentPageId];
    if (page.isLocked) {
        if(await showConfirm("パスワード保護を解除しますか？")) {
            page.isLocked = false; page.password = null; page.isUnlockedSession = false;
            saveEditorState(true); openPage(state.currentPageId);
        }
    } else {
        const pass = prompt("このページをロックするためのパスワードを入力してください:");
        if (pass) {
            page.isLocked = true;
            page.password = CryptoJS.SHA256(pass).toString();
            page.isUnlockedSession = false;
            saveEditorState(true); 
            const currentId = state.currentPageId; state.currentPageId = null;
            document.getElementById('editor-wrapper').classList.add('hidden'); document.getElementById('empty-state').classList.remove('hidden');
            state.expandedNodes = state.expandedNodes.filter(id => !isPageLocked(id));
            saveData().then(() => { renderTree(); openPage(currentId); });
        }
    }
});

// ================= エディタ描画と保存 =================
function renderEditor(page) {
    editorEl.innerHTML = ''; 
    let blocks = page.blocks;
    if (!blocks || !Array.isArray(blocks) || blocks.length === 0) {
        blocks = [{ id: generateId(), type: 'p', content: '', children: [] }];
        page.blocks = blocks;
    }
    renderBlocks(blocks, editorEl); 
    reinitSortables();
}

function renderBlocks(blockArray, container) {
    blockArray.forEach(blockData => {
        const wrapper = document.createElement('div'); 
        wrapper.className = 'block-wrapper'; 
        wrapper.dataset.id = blockData.id; 
        wrapper.dataset.type = blockData.type || 'p';
        if(blockData.checked) wrapper.classList.add('checked'); 
        if(blockData.toggleOpen) wrapper.classList.add('open');

        const main = document.createElement('div'); 
        main.className = 'block-main';
        
        main.innerHTML = `<div class="drag-handle" onmouseup="if(!window.isDraggingBlock) showBlockMenu(event, this)"><svg class="icon"><use href="#icon-grip"></use></svg></div>`;
        // キーボード操作 (R2-5)：ドラッグハンドルをフォーカス可能にし、Enter/Space で
        // マウスと同じブロックメニューを開く（ドラッグ自体のキーボード操作は対象外）。
        const dragHandle = main.querySelector('.drag-handle');
        if (dragHandle) {
            dragHandle.setAttribute('role', 'button');
            dragHandle.tabIndex = 0;
            dragHandle.setAttribute('aria-label', 'ブロックメニューを開く');
            dragHandle.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!window.isDraggingBlock) showBlockMenu(e, dragHandle); }
            });
        }

        if (blockData.type === 'todo') {
            const cb = document.createElement('div');
            cb.className = 'todo-checkbox';
            cb.setAttribute('role', 'checkbox');
            cb.tabIndex = 0;
            cb.setAttribute('aria-checked', blockData.checked ? 'true' : 'false');
            cb.setAttribute('aria-label', 'タスクの完了状態を切り替える');
            const toggleTodo = () => { wrapper.classList.toggle('checked'); cb.setAttribute('aria-checked', wrapper.classList.contains('checked') ? 'true' : 'false'); saveEditorState(true); };
            cb.onclick = toggleTodo;
            cb.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleTodo(); }
            });
            main.appendChild(cb);
        }
        if (blockData.type === 'toggle') {
            const tg = document.createElement('div');
            tg.className = 'toggle-icon';
            tg.innerHTML = '<svg class="icon"><use href="#icon-toggle"></use></svg>';
            tg.setAttribute('role', 'button');
            tg.tabIndex = 0;
            tg.setAttribute('aria-expanded', blockData.toggleOpen ? 'true' : 'false');
            tg.setAttribute('aria-label', '折りたたみリストを開く・閉じる');
            const toggleToggle = () => { wrapper.classList.toggle('open'); tg.setAttribute('aria-expanded', wrapper.classList.contains('open') ? 'true' : 'false'); saveEditorState(true); };
            tg.onclick = toggleToggle;
            tg.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleToggle(); }
            });
            main.appendChild(tg);
        }

        const content = document.createElement('div'); 
        content.className = 'block-content'; 
        content.dataset.placeholder = "'/' または MarkDown記法 (#, [], >)";
        
        if (blockData.type === 'page_link') {
            content.contentEditable = "false"; 
            content.tabIndex = 0; 
            content.dataset.linkId = blockData.content;
            const target = state.pages[blockData.content];
            content.textContent = target ? `📄 ${target.title || '無題'}` : `📄 削除されたページ`;
            if(target) content.onclick = () => openPage(blockData.content);
            content.addEventListener('keydown', handleNonTextKeydown);
        } else if (blockData.type === 'image') {
            content.contentEditable = "false"; 
            content.tabIndex = 0;
            if (blockData.fileId) content.dataset.fileId = blockData.fileId;
            // M-01: build the <img> with DOM APIs (no attribute interpolation)
            // and allow only http/https, data:image, or same-origin relative URLs.
            const imgUrl = typeof blockData.content === 'string' ? blockData.content.trim() : '';
            if (/^(https?:\/\/|data:image\/|\/(?!\/))/i.test(imgUrl)) {
                const img = document.createElement('img');
                img.src = imgUrl;
                img.alt = '画像';
                content.appendChild(img);
            } else {
                content.textContent = '[画像を表示できません]';
            }
            content.onclick = () => content.focus();
            content.addEventListener('keydown', handleNonTextKeydown);
        }else if (blockData.type === 'table') {
            content.contentEditable = "false"; 
            content.tabIndex = 0;
            
            let tData = { widths: [], rows: [["", ""], ["", ""]] };
            try { 
                if (blockData.content) {
                    const parsed = JSON.parse(blockData.content);
                    if (Array.isArray(parsed)) tData.rows = parsed; 
                    else if (parsed.rows) tData = parsed; 
                }
            } catch(e) {
                if (blockData.content) tData.rows[0][0] = blockData.content;
            }
            if (!Array.isArray(tData.rows) || tData.rows.length === 0) tData.rows = [["", ""], ["", ""]];
            if (!tData.widths) tData.widths = [];

            let activeCell = { r: 0, c: 0 };

            const renderTable = (data) => {
                content.innerHTML = '';
                const table = document.createElement('table');
                table.className = 'motion-table';
                data.rows.forEach((row, rIdx) => {
                    const tr = document.createElement('tr');
                    row.forEach((cell, cIdx) => {
                        const td = document.createElement('td');
                        td.contentEditable = "true";
                        td.innerHTML = cell;
                        
                        if (rIdx === 0 && data.widths[cIdx]) td.style.width = data.widths[cIdx];
                        
                        td.addEventListener('input', () => saveEditorState());
                        
                        td.addEventListener('focus', () => {
                            activeCell = { r: rIdx, c: cIdx };
                        });
                        
                        td.addEventListener('keydown', (e) => {
                            // IME と Enter の競合 (#9)：表セルは contentEditable のため、変換確定の
                            // Enter が改行挿入やセル移動にならないよう変換中は処理しない
                            if (e.isComposing) return;
                            if (['Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) {
                                e.stopPropagation();
                            }
                            
                            if (e.key === 'ArrowRight' && isCaretAtEnd(td)) {
                                e.preventDefault(); const nextTd = td.nextElementSibling;
                                if(nextTd) { nextTd.focus(); setCaretPosition(nextTd, 0); }
                            } else if (e.key === 'ArrowLeft' && isCaretAtStart(td)) {
                                e.preventDefault(); const prevTd = td.previousElementSibling;
                                if(prevTd) { prevTd.focus(); setCaretPosition(prevTd, prevTd.textContent.length); }
                            } else if (e.key === 'ArrowDown' && isCaretAtEnd(td)) {
                                const nextTr = tr.nextElementSibling;
                                if(nextTr && nextTr.children[cIdx]) { e.preventDefault(); nextTr.children[cIdx].focus(); setCaretPosition(nextTr.children[cIdx], 0); }
                            } else if (e.key === 'ArrowUp' && isCaretAtStart(td)) {
                                const prevTr = tr.previousElementSibling;
                                if(prevTr && prevTr.children[cIdx]) { e.preventDefault(); prevTr.children[cIdx].focus(); setCaretPosition(prevTr.children[cIdx], prevTr.children[cIdx].textContent.length); }
                            } else if (e.key === 'Enter') {
                                e.preventDefault(); document.execCommand('insertLineBreak'); saveEditorState(true);
                            }
                        });
                        tr.appendChild(td);
                    });
                    table.appendChild(tr);
                });

                const addRowUp = document.createElement('button'); addRowUp.textContent = '+ 上に行';
                addRowUp.onclick = () => { 
                    syncData();
                    const newRow = new Array(data.rows[0].length).fill('');
                    data.rows.splice(activeCell.r, 0, newRow);
                    activeCell.r = Math.min(activeCell.r + 1, data.rows.length - 1); 
                    renderTable(data); saveEditorState(true); 
                };

                const addColLeft = document.createElement('button'); addColLeft.textContent = '+ 左に列';
                addColLeft.onclick = () => { 
                    syncData();
                    data.rows.forEach(r => r.splice(activeCell.c, 0, '')); 
                    data.widths.splice(activeCell.c, 0, '');
                    activeCell.c = Math.min(activeCell.c + 1, data.rows[0].length - 1); 
                    renderTable(data); saveEditorState(true); 
                };

                table.addEventListener('mousemove', (e) => {
                    if (e.target.tagName === 'TD') {
                        const rect = e.target.getBoundingClientRect();
                        if (e.clientX > rect.right - 8) e.target.style.cursor = 'col-resize';
                        else e.target.style.cursor = 'text';
                    }
                });
                
                table.addEventListener('mousedown', (e) => {
                    if (e.target.tagName === 'TD') {
                        const rect = e.target.getBoundingClientRect();
                        if (e.clientX > rect.right - 8) {
                            e.preventDefault();
                            const resizingTd = e.target;
                            const startX = e.clientX;
                            const startWidth = rect.width;
                            const cellIndex = resizingTd.cellIndex;
                            const firstRowTd = table.rows[0].cells[cellIndex];
                            
                            const onMouseMove = (moveEvt) => {
                                const newWidth = Math.max(30, startWidth + (moveEvt.clientX - startX));
                                if (firstRowTd) firstRowTd.style.width = `${newWidth}px`;
                            };
                            const onMouseUp = () => {
                                document.removeEventListener('mousemove', onMouseMove);
                                document.removeEventListener('mouseup', onMouseUp);
                                saveEditorState();
                            };
                            document.addEventListener('mousemove', onMouseMove);
                            document.addEventListener('mouseup', onMouseUp);
                        }
                    }
                });

                const controls = document.createElement('div');
                controls.className = 'table-controls';
                controls.contentEditable = "false";
                
                const syncData = () => {
                    Array.from(table.rows).forEach((tr, rIdx) => {
                        Array.from(tr.cells).forEach((td, cIdx) => {
                            data.rows[rIdx][cIdx] = td.innerHTML;
                            if (rIdx === 0) data.widths[cIdx] = td.style.width || '';
                        });
                    });
                };

                const addRow = document.createElement('button'); addRow.textContent = '+ 下に行';
                addRow.onclick = () => { 
                    syncData();
                    const newRow = new Array(data.rows[0].length).fill('');
                    data.rows.splice(activeCell.r + 1, 0, newRow);
                    renderTable(data); saveEditorState(true); 
                };
                
                const addCol = document.createElement('button'); addCol.textContent = '+ 右に列';
                addCol.onclick = () => { 
                    syncData();
                    data.rows.forEach(r => r.splice(activeCell.c + 1, 0, '')); 
                    data.widths.splice(activeCell.c + 1, 0, '');
                    renderTable(data); saveEditorState(true); 
                };
                
                const delRow = document.createElement('button'); delRow.textContent = '→ 行を削除';
                delRow.onclick = () => { 
                    syncData();
                    if(data.rows.length > 1) { 
                        data.rows.splice(activeCell.r, 1); 
                        activeCell.r = Math.min(activeCell.r, data.rows.length - 1);
                        renderTable(data); saveEditorState(true); 
                    } 
                };
                
                const delCol = document.createElement('button'); delCol.textContent = '↓ 列を削除';
                delCol.onclick = () => { 
                    syncData();
                    if(data.rows[0].length > 1) { 
                        data.rows.forEach(r => r.splice(activeCell.c, 1)); 
                        data.widths.splice(activeCell.c, 1);
                        activeCell.c = Math.min(activeCell.c, data.rows[0].length - 1);
                        renderTable(data); saveEditorState(true); 
                    } 
                };
                
                controls.append(addRowUp, addRow, addColLeft, addCol, delRow, delCol);
                content.append(table, controls);
                
                setTimeout(() => {
                    if (content.contains(table)) {
                        const targetRow = table.rows[activeCell.r];
                        if (targetRow && targetRow.cells[activeCell.c]) {
                            targetRow.cells[activeCell.c].focus();
                        }
                    }
                }, 10);
            };
            
            renderTable(tData);
            content.addEventListener('keydown', handleNonTextKeydown);
        } else {
            content.contentEditable = "true";
            // M-01: sanitise at RENDER time with the same DOMPurify profile the
            // save path uses — API-written blocks bypass the save path, so
            // save-time-only sanitising is not sufficient.
            content.innerHTML = window.DOMPurify
                ? DOMPurify.sanitize(blockData.content || '', { ALLOWED_TAGS: ['a','br','b','strong','i','em','u','s','strike','span'], ALLOWED_ATTR: ['href','target','rel','style','class'] })
                : '';
            if (!window.DOMPurify) content.textContent = blockData.content || '';
            content.addEventListener('keydown', handleBlockKeydown); 
            content.addEventListener('input', handleBlockInput); 
            content.addEventListener('paste', handleBlockPaste);
        }
        main.appendChild(content); 
        wrapper.appendChild(main);
        
        const childrenContainer = document.createElement('div'); 
        childrenContainer.className = 'block-children';
        if (blockData.children && Array.isArray(blockData.children) && blockData.children.length > 0) {
            renderBlocks(blockData.children, childrenContainer);
        }
        wrapper.appendChild(childrenContainer); 
        container.appendChild(wrapper);
    });
}

function handleNonTextKeydown(e) {
    // IME と Enter の競合 (#9)：変換中は一切のキー操作を横取りしない（防御的）
    if (e.isComposing) return;
    const wrapper = e.target.closest('.block-wrapper');
    if (!wrapper) return;
    const contentEl = wrapper.querySelector('.block-content');

    if (e.key === 'Backspace' || e.key === 'Delete') { 
        e.preventDefault(); 
        const prev = wrapper.previousElementSibling; 

        if (wrapper.dataset.type === 'image') {
            const imgEl = wrapper.querySelector('img');
            const fileId = contentEl?.dataset.fileId;
            const imgUrl = imgEl ? imgEl.src : null;
            if (imgUrl || fileId) {
                deleteImageFromStorage(imgUrl, fileId);
            }
        }
        
        wrapper.remove(); 
        saveEditorState(true); 
        if (prev) { 
            const pc = prev.querySelector('.block-content'); 
            if (pc) { 
                pc.focus(); 
                if (pc.contentEditable === "true") setCaretPosition(pc, pc.textContent.length); 
            } 
        }
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault(); 
        const prev = wrapper.previousElementSibling;
        if (prev && prev.classList.contains('block-wrapper')) { 
            const pc = prev.querySelector('.block-content'); 
            if (pc) {
                pc.focus(); 
                if (pc.contentEditable === "true") setCaretPosition(pc, pc.textContent.length); 
            }
        } else {
            pageTitleEl.focus();
        }
    } else if (e.key === 'Enter') {
        e.preventDefault();
        const tempContainer = document.createElement('div');
        const newId = generateId();
        renderBlocks([{ id: newId, type: 'p', content: '', children: [] }], tempContainer);
        const newBlock = tempContainer.firstElementChild;
        wrapper.after(newBlock);
        
        const nc = newBlock.querySelector('.block-content');
        if (nc) nc.focus();
        
        saveEditorState(true);
        reinitSortables();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault(); 
        const next = wrapper.nextElementSibling;
        if (next && next.classList.contains('block-wrapper')) { 
            const nc = next.querySelector('.block-content'); 
            if (nc) {
                nc.focus(); 
                if (nc.contentEditable === "true") setCaretPosition(nc, 0); 
            }
        }
    }
}

function reinitSortables() {
    sortableInstances.forEach(s => s.destroy()); 
    sortableInstances = [];
    
    const initS = (el) => sortableInstances.push(new Sortable(el, { 
        group: 'shared', 
        handle: '.drag-handle', 
        delay: 350, 
        delayOnTouchOnly: true, 
        touchStartThreshold: 5, 
        animation: 150, 
        fallbackOnBody: true,
        fallbackTolerance: 3,
        onStart: () => { window.isDraggingBlock = true; }, 
        onEnd: () => { 
            setTimeout(() => { window.isDraggingBlock = false; }, 100); 
            saveEditorState(true); 
        } 
    }));
    
    if(editorEl) initS(editorEl); 
    document.querySelectorAll('#editor .block-children').forEach(el => initS(el));
}

function extractBlocks(container) {
    if(!container) return [];
    return Array.from(container.children).filter(el => el.classList.contains('block-wrapper')).map(wrapper => {
        const type = wrapper.dataset.type;
        const contentEl = wrapper.querySelector(':scope > .block-main > .block-content');
        const fileId = contentEl?.dataset.fileId || null;

        let content = '';
        if (type === 'page_link') content = contentEl?.dataset.linkId || '';
        else if (type === 'image') content = contentEl?.querySelector('img')?.src || '';
        else if (type === 'table') {
            const rows = [];
            const widths = [];
            wrapper.querySelectorAll('.motion-table tr').forEach((tr, rIdx) => {
                const r = [];
                tr.querySelectorAll('td').forEach((td, cIdx) => {
                    r.push(DOMPurify.sanitize(td.innerHTML, { ALLOWED_TAGS: ['br','b','i','u','s','span'] }));
                    if (rIdx === 0) widths.push(td.style.width || '');
                });
                rows.push(r);
            });
            content = JSON.stringify({ widths, rows });
        } else if (contentEl) {
            content = DOMPurify.sanitize(contentEl.innerHTML, { ALLOWED_TAGS: ['a','br','b','strong','i','em','u','s','strike','span'], ALLOWED_ATTR: ['href','target','rel','style','class'] });
        }
        return { 
            id: wrapper.dataset.id, 
            type, 
            content, 
            fileId, 
            checked: wrapper.classList.contains('checked'), 
            toggleOpen: wrapper.classList.contains('open'), 
            children: extractBlocks(wrapper.querySelector(':scope > .block-children')) 
        };
    });
}

let saveDebounceTimer = null;
function saveEditorState(isStructuralChange = false) {
    if (!state.currentPageId || !editorEl) return;
    const page = state.pages[state.currentPageId];
    const executeSave = async () => {
        page.blocks = extractBlocks(editorEl);
        if(isStructuralChange) pushHistory(state.currentPageId);
        updateUndoButtons();
        await saveData();
    };
    if (isStructuralChange) { clearTimeout(saveDebounceTimer); executeSave(); }
    else { 
        clearTimeout(saveDebounceTimer); 
        saveDebounceTimer = setTimeout(executeSave, 200); 
    }
}

function setCaretPosition(el, pos) {
    const range = document.createRange(); const sel = window.getSelection();
    let charIndex = 0, nodeStack = [el], node, found = false;
    if(pos === 0) { range.setStart(el, 0); range.collapse(true); sel.removeAllRanges(); sel.addRange(range); return; }
    while (!found && (node = nodeStack.pop())) {
        if (node.nodeType === 3) {
            const nextCharIndex = charIndex + node.length;
            if (pos <= nextCharIndex) { range.setStart(node, pos - charIndex); found = true; }
            charIndex = nextCharIndex;
        } else {
            let i = node.childNodes.length; while (i--) nodeStack.push(node.childNodes[i]);
        }
    }
    range.collapse(true); sel.removeAllRanges(); sel.addRange(range);
}

function insertNodeAtCaret(node) {
    const sel = window.getSelection(); if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0); range.deleteContents();
    const lastNode = node.nodeType === 11 ? node.lastChild : node;
    range.insertNode(node);
    if (lastNode) { range.setStartAfter(lastNode); range.collapse(true); sel.removeAllRanges(); sel.addRange(range); }
}

function getVisibleContents() { 
    return Array.from(document.querySelectorAll('#editor .block-content')).filter(el => el.getBoundingClientRect().height > 0); 
}

const slashMenuEl = document.getElementById('slash-menu');
let slashQuery = null, slashTargetBlock = null;

// ================= ブロック境界の正確な判定関数 =================
function isCaretAtStart(el) {
    const sel = window.getSelection(); if (!sel.rangeCount) return false;
    const range = sel.getRangeAt(0); const preRange = document.createRange();
    preRange.selectNodeContents(el); preRange.setEnd(range.startContainer, range.startOffset);
    const tmp = document.createElement('div'); tmp.appendChild(preRange.cloneContents());
    return tmp.textContent.length === 0 && tmp.querySelector('img, br') === null;
}

function isCaretAtEnd(el) {
    const sel = window.getSelection(); if (!sel.rangeCount) return false;
    const range = sel.getRangeAt(0); const postRange = document.createRange();
    postRange.selectNodeContents(el); postRange.setStart(range.endContainer, range.endOffset);
    const tmp = document.createElement('div'); tmp.appendChild(postRange.cloneContents());
    return tmp.textContent.length === 0 && tmp.querySelector('img, br') === null;
}

function isBlockEmpty(el) {
    return el.textContent.length === 0 && el.querySelector('img') === null;
}

function handleBlockKeydown(e) {
    if (e.isComposing) return;
    
    if (slashMenuEl && !slashMenuEl.classList.contains('hidden')) {
        if (e.key === 'ArrowUp') { e.preventDefault(); navigateSlashMenu(-1); return; }
        if (e.key === 'ArrowDown') { e.preventDefault(); navigateSlashMenu(1); return; }
        if (e.key === 'Enter') { e.preventDefault(); const selected = slashMenuEl.querySelector('.selected'); if(selected) selected.click(); return; }
    }

    const contentEl = e.target; const wrapper = contentEl.closest('.block-wrapper');
    
    const isCollapsed = window.getSelection().isCollapsed;
    const empty = isBlockEmpty(contentEl);
    const atStart = empty || isCaretAtStart(contentEl);
    const atEnd = empty || isCaretAtEnd(contentEl);

    if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        const allContents = getVisibleContents();
        const idx = allContents.indexOf(contentEl);
        let targetIdx = -1;

        if ((e.key === 'ArrowUp' || e.key === 'ArrowLeft') && atStart && idx > 0) {
            targetIdx = idx - 1;
        } else if ((e.key === 'ArrowDown' || e.key === 'ArrowRight') && atEnd && idx < allContents.length - 1) {
            targetIdx = idx + 1;
        }

        if (targetIdx !== -1) {
            e.preventDefault();
            const currentBlock = wrapper;
            const targetBlock = allContents[targetIdx].closest('.block-wrapper');
            const blocks = getFlatBlockElements();
            
            blockSelectionStartIdx = blocks.indexOf(currentBlock);
            
            window.getSelection().removeAllRanges();
            clearBlockSelection(false);
            
            currentBlock.classList.add('selected-block');
            selectedBlocks.add(currentBlock.dataset.id);
            targetBlock.classList.add('selected-block');
            selectedBlocks.add(targetBlock.dataset.id);
            return;
        }
    }

    if (e.key === 'Tab') {
        e.preventDefault();
        if (e.shiftKey) {
            const parentChildren = wrapper.parentElement;
            if (parentChildren.classList.contains('block-children')) {
                parentChildren.closest('.block-wrapper').after(wrapper);
                contentEl.focus(); saveEditorState(true); reinitSortables();
            }
        } else {
            const prev = wrapper.previousElementSibling;
            if (prev && prev.classList.contains('block-wrapper') && prev.dataset.type !== 'page_link' && prev.dataset.type !== 'image') {
                prev.querySelector(':scope > .block-children').appendChild(wrapper);
                if (prev.dataset.type === 'toggle') prev.classList.add('open');
                contentEl.focus(); saveEditorState(true); reinitSortables();
            }
        }
        return;
    }

    if (e.key === 'Enter') {
        if (e.shiftKey) { 
            e.preventDefault(); 
            document.execCommand('insertLineBreak'); 
            saveEditorState(true); 
            return; 
        }
        e.preventDefault();
        
        const isEmpty = contentEl.textContent.trim() === '';

        if (isEmpty && wrapper.dataset.type !== 'p') {
            wrapper.dataset.type = 'p';
            const mainEl = wrapper.querySelector(':scope > .block-main');
            
            mainEl?.querySelector('.todo-checkbox')?.remove();
            mainEl?.querySelector('.toggle-icon')?.remove();
            wrapper.classList.remove('checked', 'open');
            
            saveEditorState(true);
            return;
        }

        if (isEmpty) {
            const parentChildren = wrapper.parentElement;
            if (parentChildren && parentChildren.classList.contains('block-children')) {
                const parentWrapper = parentChildren.closest('.block-wrapper');
                if (parentWrapper) {
                    parentWrapper.after(wrapper);
                    contentEl.focus();
                    saveEditorState(true);
                    reinitSortables();
                    return;
                }
            }
        }

        const range = window.getSelection().getRangeAt(0);
        const preRange = document.createRange(); preRange.selectNodeContents(contentEl); preRange.setEnd(range.startContainer, range.startOffset);
        const postRange = document.createRange(); postRange.selectNodeContents(contentEl); postRange.setStart(range.endContainer, range.endOffset);
        
        const div1 = document.createElement('div'); div1.appendChild(preRange.cloneContents());
        const div2 = document.createElement('div'); div2.appendChild(postRange.cloneContents());
        
        contentEl.innerHTML = div1.innerHTML;
        const tempContainer = document.createElement('div');
        renderBlocks([{ id: generateId(), type: wrapper.dataset.type === 'todo' ? 'todo' : 'p', content: div2.innerHTML, children: [] }], tempContainer);
        const newEl = tempContainer.firstElementChild;
        
        if (wrapper.dataset.type === 'toggle' && wrapper.classList.contains('open')) {
            wrapper.querySelector(':scope > .block-children').prepend(newEl);
        } else { wrapper.after(newEl); }
        newEl.querySelector('.block-content').focus();
        saveEditorState(true); reinitSortables();
    } 
    else if (e.key === 'Backspace' && isCollapsed && atStart) {
        e.preventDefault();
        
        if (wrapper.dataset.type !== 'p' && wrapper.dataset.type !== 'page_link' && wrapper.dataset.type !== 'image') {
            wrapper.dataset.type = 'p';
            const mainEl = wrapper.querySelector(':scope > .block-main');
            
            mainEl?.querySelector('.todo-checkbox')?.remove();
            mainEl?.querySelector('.toggle-icon')?.remove();
            wrapper.classList.remove('checked', 'open');
            
            saveEditorState(true);
            return;
        }

        const allContents = getVisibleContents(); const idx = allContents.indexOf(contentEl);
        if (idx > 0) {
            const prevContent = allContents[idx - 1]; const prevWrapper = prevContent.closest('.block-wrapper');
            if (prevWrapper.dataset.type !== 'page_link' && prevWrapper.dataset.type !== 'image') {
                const prevLen = prevContent.textContent.length;
                if (contentEl.innerHTML !== '') prevContent.innerHTML += contentEl.innerHTML; 
                const myChildren = wrapper.querySelector(':scope > .block-children');
                if (myChildren) while(myChildren.firstChild) wrapper.after(myChildren.firstChild);
                wrapper.remove(); prevContent.focus(); setCaretPosition(prevContent, prevLen);
                saveEditorState(true); closeSlashMenu();
            } else {
                if (prevWrapper.dataset.type === 'image') {
                    const imgEl = prevWrapper.querySelector('img');
                    const fileId = prevWrapper.querySelector('.block-content')?.dataset.fileId;
                    deleteImageFromStorage(imgEl?.src, fileId);
                }
                prevWrapper.remove(); 
                saveEditorState(true); 
            }
        }
    }
    else if (e.key === 'Delete' && isCollapsed && atEnd) {
        e.preventDefault();
        const currentLen = contentEl.textContent.length;
        const allContents = getVisibleContents(); const idx = allContents.indexOf(contentEl);
        if (idx < allContents.length - 1) {
            const nextContent = allContents[idx + 1]; const nextWrapper = nextContent.closest('.block-wrapper');
            if (nextWrapper.dataset.type !== 'page_link' && nextWrapper.dataset.type !== 'image') {
                if (nextContent.innerHTML !== '') contentEl.innerHTML += nextContent.innerHTML;
                const nextChildren = nextWrapper.querySelector(':scope > .block-children');
                if (nextChildren) while(nextChildren.firstChild) nextWrapper.after(nextChildren.firstChild);
                nextWrapper.remove(); setCaretPosition(contentEl, currentLen);
                saveEditorState(true); closeSlashMenu();
            } else {
                if (nextWrapper.dataset.type === 'image') {
                    const imgEl = nextWrapper.querySelector('img');
                    const fileId = nextWrapper.querySelector('.block-content')?.dataset.fileId;
                    deleteImageFromStorage(imgEl?.src, fileId);
                }
                nextWrapper.remove(); 
                saveEditorState(true); 
            }
        }
    }
    else if (e.key === 'ArrowUp') {
        if (atStart) {
            const allContents = getVisibleContents(); 
            const idx = allContents.indexOf(contentEl);
            if (idx > 0) {
                e.preventDefault(); 
                const prev = allContents[idx - 1]; 
                prev.focus(); 
                if (prev.contentEditable === "true") setCaretPosition(prev, prev.textContent.length);
            } else if (idx === 0) {
                e.preventDefault();
                pageTitleEl.focus();
            }
        }
    }
    else if (e.key === 'ArrowDown') {
        if (atEnd) {
            const allContents = getVisibleContents(); 
            const idx = allContents.indexOf(contentEl);
            if (idx < allContents.length - 1) {
                e.preventDefault(); 
                const next = allContents[idx + 1]; 
                next.focus(); 
                if (next.contentEditable === "true") setCaretPosition(next, 0);
            }
        }
    }
}

function handleBlockPaste(e) {
    const clipboardData = e.clipboardData || window.clipboardData;
    
    const motionData = clipboardData.getData('application/x-motion-blocks');
    if (motionData) {
        e.preventDefault();
        try {
            const blocksData = JSON.parse(motionData);
            const newBlocks = regenerateBlockIds(blocksData);
            
            const targetWrapper = e.target.closest('.block-wrapper');
            if (targetWrapper) {
                const tempContainer = document.createElement('div');
                renderBlocks(newBlocks, tempContainer);
                
                const fragment = document.createDocumentFragment();
                while(tempContainer.firstChild) {
                    fragment.appendChild(tempContainer.firstChild);
                }
                
                const contentEl = targetWrapper.querySelector('.block-content');
                if (targetWrapper.dataset.type === 'p' && contentEl && contentEl.textContent.trim() === '') {
                    targetWrapper.replaceWith(fragment);
                } else {
                    targetWrapper.after(fragment);
                }
                
                saveEditorState(true);
                reinitSortables();
                return;
            }
        } catch(err) {
            console.error("Structured paste error", err);
        }
    }

    const items = clipboardData.items;
    for (let i = 0; i < items.length; i++) {
        if (items[i].type.indexOf('image') !== -1) {
            e.preventDefault();
            const file = items[i].getAsFile();
            const wrapper = e.target.closest('.block-wrapper');
            if (file && wrapper) uploadAndInsertImage(file, wrapper);
            return;
        }
    }

    e.preventDefault();
    const pastedText = clipboardData.getData('text/plain');
    const sel = window.getSelection();
    const isUrl = /^https?:\/\//i.test(pastedText.trim());

    if (!sel.isCollapsed && isUrl) {
        const a = document.createElement('a');
        a.href = pastedText.trim(); a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = sel.toString();
        insertNodeAtCaret(a);
    } else {
        document.execCommand('insertText', false, pastedText);
    }
    saveEditorState(true);
}

document.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (a && a.href) window.open(a.href, '_blank', 'noopener,noreferrer');
});

// ================= スラッシュコマンド =================
function handleBlockInput(e) {
    const text = e.target.textContent; const wrapper = e.target.closest('.block-wrapper');
    const mdMatch = text.match(/^(#{1,3}|\[\]|>)( |\u00A0)$/);
    if (mdMatch && wrapper.dataset.type === 'p') {
        let matchedType = null;
        if (mdMatch[1] === '#') matchedType = 'h1'; else if (mdMatch[1] === '##') matchedType = 'h2'; else if (mdMatch[1] === '###') matchedType = 'h3';
        else if (mdMatch[1] === '[]') matchedType = 'todo'; else if (mdMatch[1] === '>') matchedType = 'toggle';
        
        if (matchedType) {
            const temp = document.createElement('div');
            const extracted = { id: wrapper.dataset.id, type: matchedType, content: '', children: [] };
            if (matchedType === 'toggle') { extracted.toggleOpen = true; extracted.children = [{id: generateId(), type: 'p', content: '', children: []}]; }
            renderBlocks([extracted], temp);
            const newEl = temp.firstElementChild;
            wrapper.replaceWith(newEl); newEl.querySelector(':scope > .block-main > .block-content').focus();
            saveEditorState(true); reinitSortables(); closeSlashMenu(); return;
        }
    }

    const match = text.match(/(^|\s)\/([^\/]*)$/);
    if (match) { slashQuery = match[2].toLowerCase(); slashTargetBlock = wrapper; showSlashMenu(e.target); }
    else { closeSlashMenu(); }
    saveEditorState(); 
}

function showSlashMenu(el) {
    if(!slashMenuEl) return;
    slashMenuEl.innerHTML = '';
    const filtered = COMMANDS.filter(cmd => !slashQuery || cmd.keys.some(k => k.toLowerCase().includes(slashQuery)));
    if (filtered.length === 0) { closeSlashMenu(); return; }
    
    filtered.forEach((cmd, i) => {
        const div = document.createElement('div'); div.className = `slash-item ${i===0?'selected':''}`;
        div.innerHTML = `<div style="font-weight:500;">${cmd.label}</div><div style="font-size:12px;color:gray;">${cmd.desc}</div>`;
        div.onclick = () => executeCommand(cmd.id); slashMenuEl.appendChild(div);
    });
    const rect = el.getBoundingClientRect(); 
    slashMenuEl.style.top = `${rect.bottom + window.scrollY}px`; slashMenuEl.style.left = `${rect.left + window.scrollX}px`; 
    slashMenuEl.classList.remove('hidden');
}

function navigateSlashMenu(dir) {
    if(!slashMenuEl) return; const items = Array.from(slashMenuEl.children); if(items.length === 0) return;
    let idx = items.findIndex(i => i.classList.contains('selected'));
    if(idx !== -1) items[idx].classList.remove('selected');
    idx = (idx + dir + items.length) % items.length;
    items[idx].classList.add('selected');
}
function closeSlashMenu() { slashMenuEl?.classList.add('hidden'); slashQuery = null; slashTargetBlock = null; }

let savedCaretRange = null, pendingExtLinkBlock = null;

function executeCommand(cmdId) {
    if (!slashTargetBlock) return;
    const targetBlock = slashTargetBlock; const contentEl = targetBlock.querySelector('.block-content');
    contentEl.textContent = contentEl.textContent.substring(0, contentEl.textContent.lastIndexOf('/'));
    contentEl.focus(); setCaretPosition(contentEl, contentEl.textContent.length);
    savedCaretRange = window.getSelection().getRangeAt(0).cloneRange();
    closeSlashMenu();

    if (cmdId === 'image') {
        pendingImageTargetBlock = targetBlock;
        document.getElementById('image-upload-input').click();
    } else if (cmdId === 'link') {
        pendingExtLinkBlock = targetBlock; 
        document.getElementById('ext-link-title').value = ''; document.getElementById('ext-link-url').value = '';
        document.getElementById('ext-link-overlay').classList.remove('hidden');
        setTimeout(() => document.getElementById('ext-link-url').focus(), 10);
    } else if (cmdId === 'linkpage') {
        const linkSelect = document.getElementById('link-select');
        linkSelect.innerHTML = '';
        Object.values(state.pages).forEach(p => {
            if(p.id !== state.currentPageId) { 
                const opt = document.createElement('option');
                opt.value = p.id; opt.textContent = p.title || '無題'; linkSelect.appendChild(opt);
            }
        });
        document.getElementById('link-overlay').classList.remove('hidden');
        pendingExtLinkBlock = targetBlock;
    } else if (cmdId === 'page') {
        const childId = generateId();
        const childPage = { 
            id: childId, 
            title: '', 
            parentId: state.currentPageId, 
            blocks: [{ id: generateId(), type: 'p', content: '', children:[] }], 
            isLocked: false 
        };
        state.pages[childId] = childPage;

        (async () => {
            await createPageInApi(childPage);
            const temp = document.createElement('div'); 
            renderBlocks([{id: targetBlock.dataset.id, type: 'page_link', content: childId, children:[]}], temp);
            targetBlock.replaceWith(temp.firstElementChild);
            saveEditorState(true); 
            renderTree(); 
            openPage(childId); 
            setTimeout(() => pageTitleEl.focus(), 10);
        })();
    } else {
        const temp = document.createElement('div'); 
        const extracted = { id: targetBlock.dataset.id, type: cmdId, content: contentEl.innerHTML, children:[] };
        if (cmdId === 'toggle') { extracted.toggleOpen = true; extracted.children = [{id: generateId(), type: 'p', content: '', children: []}]; }
        renderBlocks([extracted], temp);
        const newEl = temp.firstElementChild;
        targetBlock.replaceWith(newEl); newEl.querySelector(':scope > .block-main > .block-content').focus();
        saveEditorState(true); reinitSortables();
    }
}

// ================= ブロックオプションメニュー =================
let blockMenuTarget = null;
const blockMenuEl = document.getElementById('block-menu');

function showBlockMenu(e, handleEl) {
    e.stopPropagation();
    e.preventDefault();
    blockMenuTarget = handleEl.closest('.block-wrapper');
    if (!blockMenuTarget || !blockMenuEl) return;

   
    blockMenuEl.classList.remove('hidden');

    const rect = handleEl.getBoundingClientRect();
    const menuRect = blockMenuEl.getBoundingClientRect();

    let top = rect.bottom + window.scrollY;
    let left = rect.left + window.scrollX;

    if (rect.bottom + menuRect.height > window.innerHeight) {
        top = rect.top + window.scrollY - menuRect.height;
    }

    if (left + menuRect.width > window.innerWidth + window.scrollX) {
        left = window.innerWidth + window.scrollX - menuRect.width - 10;
    }

    if (top < window.scrollY) {
        top = window.scrollY + 10;
    }

    blockMenuEl.style.top = `${top}px`;
    blockMenuEl.style.left = `${left}px`;
}

// キーボード操作 (R2-5)：div 実装のメニュー項目（コンテキストメニュー／ブロックメニュー）も
// Enter/Space で実行できるようにする。静的 HTML のため読み込み時に一度だけ付与する。
// （ドラッグハンドルからキーボードで開いたブロックメニューを、キーボードだけで操作可能にするため）
document.querySelectorAll('#context-menu .menu-item, #block-menu .menu-item').forEach((menuItem) => {
    menuItem.setAttribute('role', 'menuitem');
    menuItem.tabIndex = 0;
    menuItem.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); menuItem.click(); }
    });
});

function executeBlockMenu(action) {
    if (!blockMenuTarget) return;
    const contentEl = blockMenuTarget.querySelector('.block-content');
    
    if (action === 'delete') {
        if (blockMenuTarget.dataset.type === 'image') {
            const imgEl = blockMenuTarget.querySelector('img');
            const fileId = contentEl?.dataset.fileId;
            deleteImageFromStorage(imgEl?.src, fileId);
        }
        blockMenuTarget.remove();
        saveEditorState(true);
    } else if (action === 'copy') {
        const textToCopy = contentEl ? contentEl.innerText : '';
        navigator.clipboard.writeText(textToCopy);
    } else if (action === 'duplicate') {
        const cloned = blockMenuTarget.cloneNode(true);
        cloned.dataset.id = generateId();
        blockMenuTarget.after(cloned);
        saveEditorState(true);
        reinitSortables();
    } else {
        const temp = document.createElement('div');
        const extracted = { id: blockMenuTarget.dataset.id, type: action, content: contentEl ? contentEl.innerHTML : '', children: [] };
        
        if (action === 'toggle') {
            extracted.toggleOpen = true; 
            extracted.children = [{id: generateId(), type: 'p', content: '', children: []}];
        }
        const currentChildren = extractBlocks(blockMenuTarget.querySelector(':scope > .block-children'));
        if (currentChildren.length > 0) extracted.children = currentChildren;

        renderBlocks([extracted], temp);
        const newEl = temp.firstElementChild;
        blockMenuTarget.replaceWith(newEl);
        
        const newContent = newEl.querySelector(':scope > .block-main > .block-content');
        if (newContent) newContent.focus();
        
        saveEditorState(true);
        reinitSortables();
    }
    
    blockMenuEl.classList.add('hidden');
    blockMenuTarget = null;
}

document.addEventListener('click', (e) => {
    if (e.target.closest('.drag-handle')) return;

    if (blockMenuEl && !blockMenuEl.classList.contains('hidden')) {
        if (!e.target.closest('#block-menu')) {
            blockMenuEl.classList.add('hidden');
        }
    }
});

document.getElementById('ext-link-cancel')?.addEventListener('click', () => {
    document.getElementById('ext-link-overlay').classList.add('hidden');
    if(pendingExtLinkBlock && savedCaretRange) {
        pendingExtLinkBlock.querySelector('.block-content')?.focus();
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(savedCaretRange);
    }
});
document.getElementById('ext-link-submit')?.addEventListener('click', () => {
    let title = document.getElementById('ext-link-title').value || 'Link';
    let url = document.getElementById('ext-link-url').value;
    if(!url) return;
    if (!url.startsWith('http://') && !url.startsWith('https://')) url = 'https://' + url;
    document.getElementById('ext-link-overlay').classList.add('hidden');
    if (pendingExtLinkBlock && savedCaretRange) {
        pendingExtLinkBlock.querySelector('.block-content')?.focus();
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(savedCaretRange);
        const aTag = document.createElement('a');
        aTag.href = url; aTag.target = "_blank"; aTag.rel = "noopener noreferrer"; aTag.textContent = title;
        insertNodeAtCaret(aTag); insertNodeAtCaret(document.createTextNode('\u00A0'));
        saveEditorState(true); pendingExtLinkBlock = null; 
    }
});
document.getElementById('link-cancel')?.addEventListener('click', () => {
    document.getElementById('link-overlay').classList.add('hidden');
    pendingExtLinkBlock?.querySelector('.block-content')?.focus();
});
document.getElementById('link-submit')?.addEventListener('click', () => {
    const selectedId = document.getElementById('link-select')?.value;
    if(selectedId && pendingExtLinkBlock) {
        const temp = document.createElement('div'); 
        renderBlocks([{id: pendingExtLinkBlock.dataset.id, type: 'page_link', content: selectedId, children:[]}], temp);
        pendingExtLinkBlock.replaceWith(temp.firstElementChild);
        saveEditorState(true); renderTree(); reinitSortables();
    }
    document.getElementById('link-overlay').classList.add('hidden');
});

// ================= リッチテキスト Floating Menu =================
const floatMenu = document.getElementById('floating-menu');
document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        if (editorEl.contains(range.commonAncestorContainer)) {
            const rect = range.getBoundingClientRect();
            floatMenu.style.top = `${rect.top + window.scrollY - 40}px`;
            floatMenu.style.left = `${rect.left + window.scrollX + (rect.width/2) - (floatMenu.offsetWidth/2)}px`;
            floatMenu.classList.remove('hidden'); return;
        }
    }
    floatMenu.classList.add('hidden');
});

floatMenu.addEventListener('mousedown', (e) => {
    e.preventDefault(); 
    const btn = e.target.closest('button[data-cmd]');
    if (!btn) return;
    const cmd = btn.dataset.cmd, val = btn.dataset.val || null;
    document.execCommand(cmd, false, val);
    saveEditorState(); floatMenu.classList.add('hidden');
});

// ================= 全文検索・設定等のその他のUI =================
document.getElementById('search-btn').addEventListener('click', openSearchModal);
function openSearchModal() {
    const searchOverlay = document.getElementById('search-overlay'), searchInput = document.getElementById('search-input'), resultsEl = document.getElementById('search-results');
    searchOverlay.classList.remove('hidden'); searchInput.value = ''; resultsEl.innerHTML = ''; searchInput.focus();
    
    const escapeHtml = (t) => t.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const highlightMatch = (text, query) => {
        const safe = escapeHtml(text);
        if (!query) return safe;
        const pattern = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return safe.replace(new RegExp(pattern, 'gi'), '<mark>$&</mark>');
    };
    // ローカル検索（読み込み済みページ対象。即時表示用）
    const renderResults = (q) => {
        resultsEl.innerHTML = '';
        const includeLocked = localStorage.getItem('motion_search_locked') === 'true';

        Object.values(state.pages).forEach(p => {
            if (!includeLocked && isPageLocked(p.id)) return;

            let match = false; let snippet = '';

            if ((p.title||'無題').toLowerCase().includes(q)) match = true;
            else {
                const searchBlocks = (blocks) => {
                    for(let b of blocks) {
                        if(b.content && typeof b.content==='string' && b.type!=='image' && b.type!=='page_link') {
                            const text = b.content.replace(/<[^>]+>/g, '').toLowerCase();
                            if(text.includes(q)) { match = true; snippet = text.substring(Math.max(0, text.indexOf(q)-15), text.indexOf(q)+20) + '...'; return; }
                        }
                        if(b.children) searchBlocks(b.children);
                    }
                };
                if(Array.isArray(p.blocks)) searchBlocks(p.blocks);
            }
            if(match) {
                const div = document.createElement('div'); div.className = 'search-item';
                div.innerHTML = `<strong>${highlightMatch(p.title||'無題', q)}</strong><br><span style="font-size:12px;color:var(--text-muted);">${highlightMatch(snippet, q)}</span>`;
                div.onclick = () => { searchOverlay.classList.add('hidden'); openPage(p.id); };
                resultsEl.appendChild(div);
            }
        });
    };
    let searchServerTimer = null;
    searchInput.oninput = (e) => {
        const q = e.target.value.toLowerCase(); resultsEl.innerHTML = '';
        if(!q) return;
        renderResults(q);
        // サーバー検索（R2-2）：一覧 API は blocks を含まないため、未読込ページの本文は
        // ローカル検索で拾えない。サーバー結果の blocks をキャッシュして再描画し、漏れを補う。
        // 編集中の現行ページの blocks は上書きしない（未保存の編集を守る）。
        clearTimeout(searchServerTimer);
        searchServerTimer = setTimeout(async () => {
            const currentQ = searchInput.value;
            if (!currentQ || currentQ.toLowerCase() !== q) return;
            try {
                const rows = await apiFetch(`/api/pages/search?q=${encodeURIComponent(currentQ)}`);
                let updated = false;
                rows.forEach(r => {
                    if (r.id === state.currentPageId) return;
                    const p = state.pages[r.id];
                    if (p && Array.isArray(r.blocks)) { p.blocks = r.blocks; updated = true; }
                });
                if (updated && searchInput.value.toLowerCase() === q) renderResults(q);
            } catch (err) {
                // サーバー検索に失敗した場合はローカル結果のままにする
            }
        }, 250);
    };
}
document.getElementById('settings-btn').addEventListener('click', () => document.getElementById('settings-overlay').classList.remove('hidden'));
document.getElementById('settings-close').addEventListener('click', () => document.getElementById('settings-overlay').classList.add('hidden'));

document.querySelectorAll('.settings-tab').forEach(tab => {
    tab.onclick = () => {
        document.querySelectorAll('.settings-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-pane').forEach(p => p.classList.add('hidden'));
        tab.classList.add('active'); document.getElementById('tab-' + tab.dataset.tab).classList.remove('hidden');
    };
});

document.getElementById('btn-import')?.addEventListener('click', () => document.getElementById('file-import')?.click());
document.getElementById('file-import')?.addEventListener('change', async (e) => {
    const file = e.target.files[0]; if (!file) return;
    const reader = new FileReader();
    
    reader.onload = async (event) => {
        try {
            const imported = JSON.parse(event.target.result);
            if(imported && imported.pages) {
                showToast("バックエンドへのインポートを開始します。完了するまでブラウザを閉じないでください...", { type: 'info', duration: 0 });
                for (const key of Object.keys(imported.pages)) {
                    const page = imported.pages[key];
                    const existing = state.pages[page.id];
                    if (existing && existing.id) {
                        await saveDataToApi(page);
                    } else {
                        await createPageInApi(page);
                    }
                }
                const uiState = {
                    expandedNodes: imported.expandedNodes || [],
                    recentPages: imported.recentPages || []
                };
                localStorage.setItem('motion_ui_state', JSON.stringify(uiState));
                showToast("復元が完了しました。ページを再読み込みします。", { type: 'success' });
                location.reload();
            }
        } catch (err) {
            showToast("インポートに失敗しました: " + err.message, { type: 'error' });
            console.error(err);
        }
    };
    reader.readAsText(file);
});

document.getElementById('btn-reset')?.addEventListener('click', async () => {
    if(await showConfirm("【警告】全データを消去します。\nこの操作はバックエンド上のあなたのデータも完全に削除します。よろしいですか？", { danger: true })) {
        try {
            if (currentUser) {
                const pages = await apiFetch('/api/pages');
                for (const doc of pages) {
                    await apiFetch(`/api/pages/${doc.id}`, { method: 'DELETE' });
                }
            }
            localStorage.clear();
            await callLogoutEndpoint();
            location.reload();
        } catch (err) {
            showToast("リセット失敗: " + err.message, { type: 'error' });
        }
    }
});

document.getElementById('editor-bottom-padding')?.addEventListener('click', () => {
    if (state.currentPageId === 'home') return;
    const all = getVisibleContents();
    if(all.length > 0) {
        const last = all[all.length-1];
        if(last.textContent !== '') {
            const temp = document.createElement('div'); renderBlocks([{id: generateId(), type:'p', content:'', children:[]}], temp);
            editorEl.appendChild(temp.firstElementChild); getVisibleContents().pop().focus(); saveEditorState(true); reinitSortables();
        } else last.focus();
    }
});

document.getElementById('modal-pass')?.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('modal-submit')?.click(); }
});
document.getElementById('ext-link-url')?.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('ext-link-submit')?.click(); }
});
document.getElementById('ext-link-title')?.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('ext-link-submit')?.click(); }
});
document.getElementById('link-select')?.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('link-submit')?.click(); }
});
document.getElementById('search-input')?.addEventListener('keydown', (e) => {
    // IME と Enter の競合 (#9)：検索語の変換確定 Enter で先頭結果を開かない
    if (e.isComposing) return;
    if (e.key === 'Enter') {
        e.preventDefault();
        const firstResult = document.querySelector('#search-results .search-item');
        if (firstResult) firstResult.click();
    }
});

// ================= APIキー管理（設定モーダル） =================
function formatApiKeyDate(value) {
    if (!value) return '未使用';
    const d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleString('ja-JP');
}

async function loadApiKeys() {
    const listEl = document.getElementById('apikey-list');
    if (!listEl) return;
    listEl.innerHTML = '<p style="font-size:13px; color:var(--text-muted);">読み込み中...</p>';
    try {
        const keys = await apiFetch('/api/api-keys');
        if (!Array.isArray(keys) || keys.length === 0) {
            listEl.innerHTML = '<p style="font-size:13px; color:var(--text-muted);">まだAPIキーがありません。</p>';
            return;
        }
        listEl.innerHTML = '';
        keys.forEach(k => {
            const revoked = !!k.revoked_at;
            const row = document.createElement('div');
            row.style.cssText = 'padding:10px 12px; border:1px solid var(--border); border-radius:6px; margin-bottom:8px;' + (revoked ? ' opacity:0.55;' : '');
            const nameEl = document.createElement('div');
            nameEl.style.cssText = 'font-weight:600; font-size:14px;';
            nameEl.textContent = k.name || '名称未設定';
            const metaEl = document.createElement('div');
            metaEl.style.cssText = 'font-size:12px; color:var(--text-muted); margin-top:4px;';
            metaEl.textContent = 'スコープ: ' + ((k.scopes || []).join(', ') || '-') + ' / 発行: ' + formatApiKeyDate(k.created_at) + ' / 最終利用: ' + formatApiKeyDate(k.last_used_at) + (revoked ? ' / 失効: ' + formatApiKeyDate(k.revoked_at) : '');
            row.appendChild(nameEl);
            row.appendChild(metaEl);
            if (!revoked) {
                const btn = document.createElement('button');
                btn.className = 'danger-btn';
                btn.textContent = '失効させる';
                btn.style.cssText = 'margin-top:8px; padding:4px 10px; font-size:12px;';
                btn.addEventListener('click', async () => {
                    if (!(await showConfirm('このAPIキーを失効させますか？このキーを使っているエージェントは即座にアクセスできなくなります。', { danger: true }))) return;
                    btn.disabled = true;
                    try {
                        await apiFetchWithStepUp('/api/api-keys/' + k.id + '/revoke', { method: 'POST' });
                        await loadApiKeys();
                    } catch (err) {
                        showToast('失効に失敗しました: ' + err.message, { type: 'error' });
                        btn.disabled = false;
                    }
                });
                row.appendChild(btn);
            } else {
                const st = document.createElement('div');
                st.style.cssText = 'font-size:12px; color:#d93025; margin-top:4px; font-weight:600;';
                st.textContent = '失効済み';
                row.appendChild(st);
            }
            listEl.appendChild(row);
        });
    } catch (err) {
        listEl.innerHTML = '';
        const p = document.createElement('p');
        p.style.cssText = 'font-size:13px; color:#d93025;';
        p.textContent = 'APIキーの取得に失敗しました: ' + err.message;
        listEl.appendChild(p);
    }
}

document.querySelector('.settings-tab[data-tab="apikeys"]')?.addEventListener('click', loadApiKeys);

document.getElementById('btn-issue-apikey')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-issue-apikey');
    const nameInput = document.getElementById('input-apikey-name');
    btn.disabled = true;
    try {
        const created = await apiFetchWithStepUp('/api/api-keys', { method: 'POST', body: JSON.stringify({ name: nameInput.value || '' }) });
        const val = document.getElementById('issued-apikey-value');
        val.value = created.apiKey || '';
        document.getElementById('apikey-issued-box').classList.remove('hidden');
        nameInput.value = '';
        await loadApiKeys();
    } catch (err) {
        showToast('APIキーの発行に失敗しました: ' + err.message, { type: 'error' });
    } finally {
        btn.disabled = false;
    }
});

document.getElementById('btn-copy-apikey')?.addEventListener('click', async () => {
    const val = document.getElementById('issued-apikey-value');
    if (!val.value) return;
    try {
        await navigator.clipboard.writeText(val.value);
        showToast('APIキーをコピーしました', { type: 'success' });
    } catch (e) {
        val.select();
        document.execCommand('copy');
    }
});

// ================= シークレット暗号化／復号（設定モーダル） =================
// 暗号文はサーバーに保存されない（変換のみ）。平文は localStorage 等に残さず、
// 復号結果は約10秒で自動的に消去する。設定モーダルを閉じたときも消去する。
let secretPlaintextTimer = null;

function clearDecryptedSecret() {
    const out = document.getElementById('secret-decrypt-output');
    if (out) out.value = '';
    if (secretPlaintextTimer) { clearTimeout(secretPlaintextTimer); secretPlaintextTimer = null; }
}

document.getElementById('settings-close')?.addEventListener('click', clearDecryptedSecret);

document.getElementById('btn-secret-encrypt')?.addEventListener('click', async () => {
    const input = document.getElementById('secret-encrypt-input');
    const output = document.getElementById('secret-encrypt-output');
    const btn = document.getElementById('btn-secret-encrypt');
    if (!input.value) { showToast('暗号化するテキストを入力してください', { type: 'error' }); return; }
    btn.disabled = true;
    try {
        const res = await apiFetch('/api/secrets/encrypt', { method: 'POST', body: JSON.stringify({ plaintext: input.value }) });
        output.value = res.ciphertext || '';
        input.value = '';
    } catch (err) {
        showToast('暗号化に失敗しました: ' + err.message, { type: 'error' });
    } finally {
        btn.disabled = false;
    }
});

document.getElementById('btn-secret-decrypt')?.addEventListener('click', async () => {
    const input = document.getElementById('secret-decrypt-input');
    const btn = document.getElementById('btn-secret-decrypt');
    if (!input.value.trim()) { showToast('暗号文を貼り付けてください', { type: 'error' }); return; }
    btn.disabled = true;
    try {
        const res = await apiFetchWithStepUp('/api/secrets/decrypt', { method: 'POST', body: JSON.stringify({ ciphertext: input.value.trim() }) });
        clearDecryptedSecret();
        document.getElementById('secret-decrypt-output').value = res.plaintext || '';
        secretPlaintextTimer = setTimeout(clearDecryptedSecret, 10000);
        showToast('復号しました（平文は約10秒で自動的に消えます）', { type: 'success' });
    } catch (err) {
        showToast('復号に失敗しました: ' + err.message, { type: 'error' });
    } finally {
        btn.disabled = false;
    }
});

async function copySecretField(inputId, doneMessage) {
    const val = document.getElementById(inputId);
    if (!val || !val.value) return;
    try {
        await navigator.clipboard.writeText(val.value);
        showToast(doneMessage, { type: 'success' });
    } catch (e) {
        val.select();
        document.execCommand('copy');
    }
}

document.getElementById('btn-secret-encrypt-copy')?.addEventListener('click', () => copySecretField('secret-encrypt-output', '暗号文をコピーしました'));
document.getElementById('btn-secret-decrypt-copy')?.addEventListener('click', () => copySecretField('secret-decrypt-output', '平文をコピーしました'));

// ================= 管理者用 =================
// 登録はメール確認制に移行したため、管理者による承認は不要になった。
document.querySelector('.settings-tab[data-tab="admin"]')?.addEventListener('click', async () => {
    const listContainer = document.getElementById('admin-pending-users-list');
    if (!listContainer) return;

    listContainer.innerHTML = '<p style="font-size:13px; color:var(--text-muted);">登録はメール確認制に移行しました。新規ユーザーは確認メールのリンクで本登録するため、管理者による承認は不要です。</p>';
});

document.addEventListener('click', (e) => {
    const btn = e.target.closest('.toggle-password-btn');
    if (!btn) return;

    const targetId = btn.getAttribute('data-target');
    const inputEl = document.getElementById(targetId);
    const iconUseEl = btn.querySelector('use');
    if (!inputEl) return;

    if (inputEl.style.webkitTextSecurity !== undefined && inputEl.style.webkitTextSecurity !== '') {
        if (inputEl.style.webkitTextSecurity === 'disc') {
            inputEl.style.webkitTextSecurity = 'none';
            iconUseEl.setAttribute('href', '#icon-eye-off');
            btn.title = 'パスワードを隠す';
        } else {
            inputEl.style.webkitTextSecurity = 'disc';
            iconUseEl.setAttribute('href', '#icon-eye');
            btn.title = 'パスワードを表示';
        }
    } else {
        if (inputEl.type === 'password') {
            inputEl.type = 'text';
            iconUseEl.setAttribute('href', '#icon-eye-off');
            btn.title = 'パスワードを隠す';
        } else {
            inputEl.type = 'password';
            iconUseEl.setAttribute('href', '#icon-eye');
            btn.title = 'パスワードを表示';
        }
    }
});

// ================= マウスドラッグでの複数選択機能 =================
document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#editor')) {
        clearBlockSelection();
        return;
    }
    const block = e.target.closest('.block-wrapper');
    if (block && !e.shiftKey) {
        if (selectedBlocks.size > 0) clearBlockSelection();
        blockSelectionStartIdx = getFlatBlockElements().indexOf(block);
        isBlockSelecting = true;
    }
});

document.addEventListener('mousemove', (e) => {
    if (!isBlockSelecting || blockSelectionStartIdx === -1) return;
    if ((e.buttons & 1) === 0) {
        isBlockSelecting = false;
        return;
    }

    const block = e.target.closest('.block-wrapper');
    if (block) {
        const blocks = getFlatBlockElements();
        const currentIdx = blocks.indexOf(block);
        
        if (currentIdx !== -1 && currentIdx !== blockSelectionStartIdx) {
            window.getSelection().removeAllRanges();
            
            const start = Math.min(blockSelectionStartIdx, currentIdx);
            const end = Math.max(blockSelectionStartIdx, currentIdx);
            
            clearBlockSelection(false); 
            for (let i = start; i <= end; i++) {
                blocks[i].classList.add('selected-block');
                selectedBlocks.add(blocks[i].dataset.id);
            }
        }
    }
});

document.addEventListener('mouseup', () => { isBlockSelecting = false; });

// ================= 構造化コピー＆カット =================
function handleClipboard(e, isCut) {
    if (selectedBlocks.size > 0) {
        e.preventDefault();
        const extracted = [];
        const blocks = getFlatBlockElements();
        
        blocks.forEach(b => {
            if (selectedBlocks.has(b.dataset.id)) {
                const parentWrapper = b.parentElement.closest('.block-wrapper');
                if (!parentWrapper || !selectedBlocks.has(parentWrapper.dataset.id)) {
                    extracted.push(extractSingleBlock(b));
                }
            }
        });

        const motionData = JSON.stringify(extracted);
        const markdownText = convertBlocksToMarkdown(extracted);

        e.clipboardData.setData('application/x-motion-blocks', motionData);
        e.clipboardData.setData('text/plain', markdownText);
        
        if (isCut) deleteSelectedBlocks();
    }
}
document.addEventListener('copy', (e) => handleClipboard(e, false));
document.addEventListener('cut', (e) => handleClipboard(e, true));

// ================= スワイプでのサイドバー開閉機能 =================
let touchStartX = 0;
let touchEndX = 0;

document.addEventListener('touchstart', e => {
    touchStartX = e.changedTouches[0].screenX;
}, { passive: true });

document.addEventListener('touchend', e => {
    touchEndX = e.changedTouches[0].screenX;
    handleSwipe();
}, { passive: true });

function handleSwipe() {
    const swipeThreshold = 50; 
    const isMobile = window.innerWidth <= 768;
    
    if (!isMobile) return;

    if (touchEndX - touchStartX > swipeThreshold) {
        if (touchStartX < 50) {
            sidebar.classList.add('open');
            sidebarOverlay.classList.add('active');
        }
    } 
    else if (touchStartX - touchEndX > swipeThreshold) {
        if (sidebar.classList.contains('open')) {
            sidebar.classList.remove('open');
            sidebarOverlay.classList.remove('active');
        }
    }
}

// ================= モバイルツールバー制御 =================
let lastActiveContentEl = null;

document.addEventListener('focusin', (e) => {
    if (e.target && e.target.classList && e.target.classList.contains('block-content')) {
        lastActiveContentEl = e.target;
    }
});

document.querySelectorAll('.m-tool-btn').forEach(btn => {
    const handleToolbarTap = (e) => {
        e.preventDefault(); 
        
        const action = btn.dataset.action;
        if (action === 'menu') {
            openMobileBottomSheet();
        } else {
            mobileToolbarCmd(action, action);
        }
    };
    btn.addEventListener('mousedown', handleToolbarTap);
    btn.addEventListener('touchstart', handleToolbarTap, { passive: false });
});

function mobileToolbarCmd(action, type) {
    if (!lastActiveContentEl) return;
    const wrapper = lastActiveContentEl.closest('.block-wrapper');
    if (!wrapper) return;

    if (action === 'image') {
        pendingImageTargetBlock = wrapper;
        document.getElementById('image-upload-input').click();
    } else if (['bold', 'italic'].includes(action)) {
        document.execCommand(action, false, null);
        saveEditorState();
    } else {
        const temp = document.createElement('div');
        const content = lastActiveContentEl.innerHTML || '';
        const extracted = { id: wrapper.dataset.id, type: type, content: content, children: [] };
        
        if (type === 'toggle') { 
            extracted.toggleOpen = true; 
            extracted.children = [{id: generateId(), type: 'p', content: '', children: []}]; 
        }

        renderBlocks([extracted], temp);
        const newEl = temp.firstElementChild;
        wrapper.replaceWith(newEl);
        
        const newContent = newEl.querySelector('.block-content');
        if (newContent) {
            newContent.focus();
            if (newContent.contentEditable === "true") {
                setCaretPosition(newContent, newContent.textContent.length);
            }
        }
        
        saveEditorState(true);
        reinitSortables();
    }
}

if (window.visualViewport) {
    const updateViewportPos = () => {
        const vv = window.visualViewport;
        if (!vv || window.innerWidth > 1024) return;
        
        const tb = document.getElementById('mobile-toolbar');
        if (tb) {
            const topPos = vv.offsetTop + vv.height - 50; 
            tb.style.top = `${topPos > 0 ? topPos : 0}px`;
        }

        // サイドバー（ドロワー）も表示領域に追随させ、フッターが画面外に落ちないようにする
        const sidebarEl = document.getElementById('sidebar');
        if (sidebarEl) {
            sidebarEl.style.top = `${vv.offsetTop}px`;
            sidebarEl.style.height = `${vv.height}px`;
        }

        const sheetOverlay = document.getElementById('mobile-bottom-sheet-overlay');
        if (sheetOverlay) {
            sheetOverlay.style.top = `${vv.offsetTop}px`;
            sheetOverlay.style.height = `${vv.height}px`;
        }
    };

    window.visualViewport.addEventListener('resize', updateViewportPos);
    window.visualViewport.addEventListener('scroll', updateViewportPos);
    setTimeout(updateViewportPos, 100);
}

// ================= ボトムシートメニュー =================
const sheetOverlay = document.getElementById('mobile-bottom-sheet-overlay');
const sheetContent = document.getElementById('mobile-sheet-content');

function openMobileBottomSheet() {
    if (!lastActiveContentEl || !sheetOverlay || !sheetContent) return;
    const wrapper = lastActiveContentEl.closest('.block-wrapper');
    if (!wrapper) return;
    
    slashTargetBlock = wrapper;
    
    sheetContent.innerHTML = '';
    COMMANDS.forEach(cmd => {
        const item = document.createElement('div');
        item.className = 'sheet-item';
        item.innerHTML = `<div class="sheet-item-title">${cmd.label}</div><div class="sheet-item-desc">${cmd.desc}</div>`;
        
        let startX = 0;
        let startY = 0;
        let isSwiping = false;

        item.addEventListener('touchstart', (e) => {
            if (e.touches.length > 0) {
                startX = e.touches[0].clientX;
                startY = e.touches[0].clientY;
                isSwiping = false;
            }
        }, { passive: true });

        item.addEventListener('touchmove', (e) => {
            if (e.touches.length > 0) {
                const moveX = Math.abs(e.touches[0].clientX - startX);
                const moveY = Math.abs(e.touches[0].clientY - startY);
                if (moveX > 8 || moveY > 8) {
                    isSwiping = true;
                }
            }
        }, { passive: true });

        const handleItemTap = (e) => {
            if (isSwiping) return;
            e.preventDefault(); 
            closeMobileBottomSheet();
            executeMobileCommand(cmd.id);
        };
        
        item.addEventListener('mousedown', handleItemTap);
        item.addEventListener('touchend', (e) => {
            if (!isSwiping) handleItemTap(e);
        });

        sheetContent.appendChild(item);
    });
    
    sheetOverlay.classList.remove('hidden');
}

function closeMobileBottomSheet() {
    if (sheetOverlay) sheetOverlay.classList.add('hidden');
}

if (sheetOverlay) {
    sheetOverlay.addEventListener('mousedown', (e) => {
        if (e.target === sheetOverlay) {
            e.preventDefault();
            closeMobileBottomSheet();
        }
    });
    sheetOverlay.addEventListener('touchstart', (e) => {
        if (e.target === sheetOverlay) {
            e.preventDefault();
            closeMobileBottomSheet();
        }
    }, { passive: false });
}

const closeSheetBtn = document.getElementById('close-sheet-btn');
if (closeSheetBtn) {
    closeSheetBtn.addEventListener('click', closeMobileBottomSheet);
}

function executeMobileCommand(cmdId) {
    if (!slashTargetBlock) return;
    const targetBlock = slashTargetBlock;
    const contentEl = targetBlock.querySelector('.block-content');
    
    contentEl.focus(); 
    setCaretPosition(contentEl, contentEl.textContent.length);
    
    const sel = window.getSelection();
    if (sel.rangeCount > 0) {
        savedCaretRange = sel.getRangeAt(0).cloneRange();
    }

    if (cmdId === 'image') {
        pendingImageTargetBlock = targetBlock;
        document.getElementById('image-upload-input').click();
    } else if (cmdId === 'link') {
        pendingExtLinkBlock = targetBlock; 
        document.getElementById('ext-link-title').value = ''; document.getElementById('ext-link-url').value = '';
        document.getElementById('ext-link-overlay').classList.remove('hidden');
        setTimeout(() => document.getElementById('ext-link-url').focus(), 10);
    } else if (cmdId === 'linkpage') {
        const linkSelect = document.getElementById('link-select');
        linkSelect.innerHTML = '';
        Object.values(state.pages).forEach(p => {
            if(p.id !== state.currentPageId) { 
                const opt = document.createElement('option');
                opt.value = p.id; opt.textContent = p.title || '無題'; linkSelect.appendChild(opt);
            }
        });
        document.getElementById('link-overlay').classList.remove('hidden');
        pendingExtLinkBlock = targetBlock;
    } else if (cmdId === 'page') {
        const childId = generateId();
        const childPage = { 
            id: childId, 
            title: '', 
            parentId: state.currentPageId, 
            blocks: [{ id: generateId(), type: 'p', content: '', children:[] }], 
            isLocked: false 
        };
        state.pages[childId] = childPage;

        (async () => {
            await createPageInApi(childPage);
            const temp = document.createElement('div'); 
            renderBlocks([{id: targetBlock.dataset.id, type: 'page_link', content: childId, children:[]}], temp);
            targetBlock.replaceWith(temp.firstElementChild);
            saveEditorState(true); 
            renderTree(); 
            openPage(childId); 
            setTimeout(() => pageTitleEl.focus(), 10);
        })();
    } else {
        const temp = document.createElement('div'); 
        const extracted = { id: targetBlock.dataset.id, type: cmdId, content: contentEl.innerHTML, children:[] };
        if (cmdId === 'toggle') { extracted.toggleOpen = true; extracted.children = [{id: generateId(), type: 'p', content: '', children: []}]; }
        renderBlocks([extracted], temp);
        const newEl = temp.firstElementChild;
        targetBlock.replaceWith(newEl); newEl.querySelector(':scope > .block-main > .block-content').focus();
        saveEditorState(true); reinitSortables();
    }
}

// ================= 全部入りZIPエクスポート処理 (K8s API仕様) =================
document.getElementById('btn-export')?.addEventListener('click', async (e) => {
    const btn = e.target;
    const originalText = btn.textContent;
    btn.textContent = "エクスポート実行中...";
    btn.disabled = true;

    try {
        await exportAllDataAndImages();
    } catch (err) {
        showToast("エラーが発生しました: " + err.message, { type: 'error' });
        console.error("Export Error:", err);
    } finally {
        btn.textContent = originalText;
        btn.disabled = false;
    }
});

async function exportAllDataAndImages() {
    showToast("バックエンドから全データを取得・統合してZIP化します。\nデータ量によって数十秒かかる場合があります。このままお待ちください...", { type: 'info', duration: 0 });
    
    const zip = new JSZip();
    let exportData = JSON.parse(JSON.stringify(state));
    
    // バックエンドからすべてのページ情報（メタデータ）を取得
    const allPages = await apiFetch('/api/pages');

    // 不足しているブロックデータをひとつずつ取得して補完
    for (const doc of allPages) {
        let page = exportData.pages[doc.id];
        
        if (!page) {
            exportData.pages[doc.id] = {
                id: doc.id,
                title: doc.title || '',
                parentId: doc.parent_id || null,
                blocks: null,
                isLocked: doc.is_locked || false,
                password: doc.password_hash || null
            };
            page = exportData.pages[doc.id];
        }

        if (!page.blocks || page.blocks === null || page.blocks.length === 0) {
            try {
                const fullDoc = await apiFetch(`/api/pages/${doc.id}`);
                let parsedBlocks = fullDoc.blocks;
                
                let parseAttempts = 0;
                while (typeof parsedBlocks === 'string' && parseAttempts < 5) {
                    try { parsedBlocks = JSON.parse(parsedBlocks); } catch (e) { break; }
                    parseAttempts++;
                }
                page.blocks = Array.isArray(parsedBlocks) ? parsedBlocks : (parsedBlocks ? [parsedBlocks] : []);
            } catch (err) {
                console.warn(`ページ（ID: ${doc.id}）の取得に失敗しました。`);
            }
        }
        delete page.isUnlockedSession;
    }

    let jsonString = JSON.stringify(exportData, null, 2);

    // 文字列全体から「アップロード画像のファイル名」を全て抽出
    // パターン: /uploads/img_xxxxx.jpg
    const fileIdRegex = /\/uploads\/(img_[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)/g;
    const matches = [...jsonString.matchAll(fileIdRegex)];
    const fileNames = [...new Set(matches.map(m => m[1]))];

    console.log(`抽出された画像ファイル: ${fileNames.length}件`, fileNames);

    const imgFolder = zip.folder("images");
    for (const fileName of fileNames) {
        try {
            const response = await fetch(`${API_BASE}/uploads/${fileName}`, { credentials: 'same-origin' });
            if (!response.ok) throw new Error(`HTTPエラー: ${response.status}`);
            
            const blob = await response.blob();
            imgFolder.file(fileName, blob);
            
        } catch (error) {
            console.warn(`画像（${fileName}）の取得に失敗しました。スキップします。`, error);
        }
    }

    // JSON文字列の中にある「/uploads/xxx」を全て「images/xxx」に一括置換
    const replaceRegex = /https?:\/\/[^"'\\]+\/uploads\/(img_[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)/g;
    jsonString = jsonString.replace(replaceRegex, 'images/$1');

    zip.file("motion_backup.json", jsonString);

    const zipBlob = await zip.generateAsync({ type: "blob" });
    const downloadLink = document.createElement("a");
    downloadLink.href = URL.createObjectURL(zipBlob);
    downloadLink.download = `motion_backup_${new Date().toISOString().slice(0,10)}.zip`;
    downloadLink.click();
    
    showToast(`エクスポートが完了しました！\n画像 ${fileNames.length} 枚をZIPに格納しました。`, { type: 'success' });
}
// =========================================================
async function fetchTotalMediaSize() {
    const imageUrls = new Set();

    // 1. 全ページから画像URLを抽出
    Object.values(state.pages).forEach(page => {
        const searchBlocks = (blocks) => {
            if (!Array.isArray(blocks)) return;
            for (let b of blocks) {
                if (b.type === 'image' && b.content) {
                    imageUrls.add(b.content);
                }
                if (b.children) searchBlocks(b.children);
            }
        };
        
        let parsedBlocks = page.blocks;
        if (typeof parsedBlocks === 'string') {
            try { parsedBlocks = JSON.parse(parsedBlocks); } catch (e) { parsedBlocks = []; }
        }
        searchBlocks(parsedBlocks);
    });

    // 2. HEADリクエストで各画像の容量を取得
    const promises = Array.from(imageUrls).map(async (url) => {
        try {
            const fetchUrl = url.startsWith('http') ? url : `${API_BASE}${url}`;
            const res = await fetch(fetchUrl, { method: 'HEAD' });
            if (res.ok) {
                const len = res.headers.get('content-length');
                if (len) return parseInt(len, 10);
            }
        } catch(e) {
            console.warn('サイズ取得エラー:', url);
        }
        return 0;
    });

    // 3. 全ての容量を合算
    const sizes = await Promise.all(promises);
    return sizes.reduce((sum, size) => sum + size, 0);
}
// ブラウザの戻る/進むイベントを検知
window.addEventListener('popstate', (e) => {
    const urlParams = new URLSearchParams(window.location.search);
    const pageId = urlParams.get('page') || 'home';
    
    if (pageId !== 'home' && !state.pages[pageId]) {
        // 履歴上のページが既に削除されている場合はホームへ
        openPage('home', true);
        return;
    }
    openPage(pageId, true);
});

// ================= ラウンド3 #1: トースト通知・確認ダイアログ =================
// Gemini 3.1 Pro 生成コードをレビューし、Motion の既存モーダル構造
// （#overlay + .modal カード）に合わせて調整したもの。
function showToast(message, options = {}) {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const type = options.type || 'info';
    const duration = options.duration !== undefined ? options.duration : (type === 'error' ? 6000 : 4000);

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');

    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    toast.appendChild(textSpan);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'toast-close';
    closeBtn.innerHTML = '&times;';
    closeBtn.setAttribute('aria-label', '閉じる');
    closeBtn.onclick = () => removeToast(toast);
    toast.appendChild(closeBtn);

    // 最大4件まで（古いものから押し出す）
    while (container.children.length >= 4) {
        container.removeChild(container.firstChild);
    }

    container.appendChild(toast);

    requestAnimationFrame(() => {
        toast.classList.add('show');
    });

    if (duration > 0) {
        setTimeout(() => {
            if (toast.parentElement) removeToast(toast);
        }, duration);
    }

    function removeToast(el) {
        el.classList.remove('show');
        // transitionend が来ない環境（reduced-motion 等）でも消えるよう保険をかける
        let removed = false;
        const doRemove = () => {
            if (!removed && el.parentElement) { removed = true; el.remove(); }
        };
        el.addEventListener('transitionend', doRemove);
        setTimeout(doRemove, 400);
    }
}

let currentConfirmResolver = null;
let confirmPreviousFocus = null;

function showConfirm(message, options = {}) {
    return new Promise((resolve) => {
        if (currentConfirmResolver) {
            currentConfirmResolver(false); // 既に開いていたら前のものをキャンセル扱いにする
        }

        currentConfirmResolver = resolve;
        confirmPreviousFocus = document.activeElement;

        const overlay = document.getElementById('confirm-overlay');
        const msgEl = document.getElementById('confirm-message');
        const cancelBtn = document.getElementById('confirm-cancel');
        const okBtn = document.getElementById('confirm-ok');

        msgEl.textContent = message;
        cancelBtn.textContent = options.cancelLabel || 'キャンセル';
        okBtn.textContent = options.okLabel || 'OK';

        if (options.danger) {
            okBtn.classList.add('danger');
        } else {
            okBtn.classList.remove('danger');
        }

        const cleanupAndResolve = (result) => {
            overlay.classList.add('hidden');
            overlay.removeEventListener('keydown', keydownHandler);
            overlay.removeEventListener('click', backdropHandler);
            if (confirmPreviousFocus && confirmPreviousFocus.focus) confirmPreviousFocus.focus();
            currentConfirmResolver = null;
            resolve(result);
        };

        const keydownHandler = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                cleanupAndResolve(false);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                cleanupAndResolve(true);
            }
        };

        const backdropHandler = (e) => {
            if (e.target === overlay) {
                cleanupAndResolve(false);
            }
        };

        okBtn.onclick = () => cleanupAndResolve(true);
        cancelBtn.onclick = () => cleanupAndResolve(false);

        overlay.addEventListener('keydown', keydownHandler);
        overlay.addEventListener('click', backdropHandler);
        overlay.classList.remove('hidden');

        if (options.danger) {
            cancelBtn.focus();
        } else {
            okBtn.focus();
        }
    });
}

// ================= 認証基盤の拡張（2026-11-16: パスキー / メール認証 / step-up） =================
// マイボードで動作確認済みの方式を Motion に移植したもの。
// クライアントの WebAuthn はライブラリを使わずネイティブ API + base64url 変換で実装する。

function b64urlToBuffer(value) {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
}

function bufferToB64url(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    bytes.forEach(b => { binary += String.fromCharCode(b); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function credentialToJSON(cred) {
    if (!cred) return null;
    const result = {
        id: cred.id,
        rawId: bufferToB64url(cred.rawId),
        type: cred.type,
        response: {},
        authenticatorAttachment: cred.authenticatorAttachment || undefined,
        clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    };
    const r = cred.response;
    if (r.clientDataJSON) result.response.clientDataJSON = bufferToB64url(r.clientDataJSON);
    if (r.attestationObject) result.response.attestationObject = bufferToB64url(r.attestationObject);
    if (r.authenticatorData) result.response.authenticatorData = bufferToB64url(r.authenticatorData);
    if (r.signature) result.response.signature = bufferToB64url(r.signature);
    if (r.userHandle) result.response.userHandle = bufferToB64url(r.userHandle);
    const transports = typeof r.getTransports === 'function' ? r.getTransports() : undefined;
    if (transports) result.response.transports = transports;
    return result;
}

function prepareCreationOptions(options) {
    const o = { ...options };
    o.challenge = b64urlToBuffer(options.challenge);
    o.user = { ...options.user, id: b64urlToBuffer(options.user.id) };
    if (Array.isArray(options.excludeCredentials)) {
        o.excludeCredentials = options.excludeCredentials.map(c => ({ ...c, id: b64urlToBuffer(c.id) }));
    }
    return o;
}

function prepareRequestOptions(options) {
    const o = { ...options };
    o.challenge = b64urlToBuffer(options.challenge);
    if (Array.isArray(options.allowCredentials)) {
        o.allowCredentials = options.allowCredentials.map(c => ({ ...c, id: b64urlToBuffer(c.id) }));
    }
    return o;
}

// ---- 汎用入力ダイアログ（step-up / メール入力 / パスキー名などに使う） ----
function showAuthDialog({ title, message, fields = [], submitLabel = 'OK', extraLabel = null }) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.id = 'auth-dialog-overlay';
        overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.4); backdrop-filter:blur(8px); display:flex; align-items:center; justify-content:center; z-index:400000;';
        const modal = document.createElement('div');
        modal.className = 'modal';
        modal.style.cssText = 'width:400px; max-width:92vw;';
        const h = document.createElement('h3');
        h.textContent = title;
        modal.appendChild(h);
        if (message) {
            const p = document.createElement('p');
            p.className = 'modal-desc';
            p.style.textAlign = 'left';
            p.textContent = message;
            modal.appendChild(p);
        }
        const inputs = {};
        fields.forEach(f => {
            const input = document.createElement('input');
            input.type = f.type || 'text';
            input.placeholder = f.placeholder || '';
            if (f.autocomplete) input.autocomplete = f.autocomplete;
            input.style.cssText = 'width:100%; padding:8px; border-radius:4px; border:1px solid var(--border); background:var(--bg-hover); color:var(--text-main); margin-top:8px; box-sizing:border-box;';
            modal.appendChild(input);
            inputs[f.id] = input;
        });
        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex; gap:8px; margin-top:16px;';
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'cancel-btn';
        cancelBtn.textContent = 'キャンセル';
        cancelBtn.style.flex = '1';
        const submitBtn = document.createElement('button');
        submitBtn.className = 'primary-btn';
        submitBtn.textContent = submitLabel;
        submitBtn.style.flex = '1';
        btnRow.appendChild(cancelBtn);
        btnRow.appendChild(submitBtn);
        let extraBtn = null;
        if (extraLabel) {
            extraBtn = document.createElement('button');
            extraBtn.className = 'cancel-btn';
            extraBtn.textContent = extraLabel;
            extraBtn.style.flex = '1';
            btnRow.appendChild(extraBtn);
        }
        modal.appendChild(btnRow);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        const close = (result) => { overlay.remove(); resolve(result); };
        cancelBtn.onclick = () => close(null);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
        submitBtn.onclick = () => {
            const values = {};
            Object.entries(inputs).forEach(([id, el]) => { values[id] = el.value; });
            close({ action: 'submit', values });
        };
        if (extraBtn) extraBtn.onclick = () => close({ action: 'extra', values: {} });
        const first = Object.values(inputs)[0];
        if (first) first.focus();
    });
}

// ---- step-up 認証（再認証） ----
// パスワード再入力をまず試し、パスワードログイン無効化済みの場合はパスキー方式に切り替える。
async function ensureStepUp() {
    const result = await showAuthDialog({
        title: '再認証',
        message: 'この操作には再認証が必要です。現在のパスワードを入力してください。パスキー登録済みの場合はパスキーでも再認証できます。',
        fields: [{ id: 'password', type: 'password', placeholder: '現在のパスワード', autocomplete: 'current-password' }],
        submitLabel: 'パスワードで認証',
        extraLabel: 'パスキーで認証',
    });
    if (!result) return false;
    try {
        if (result.action === 'submit') {
            if (!result.values.password) { showToast('パスワードを入力してください', { type: 'error' }); return false; }
            await apiFetch('/api/auth/stepup/password', { method: 'POST', body: JSON.stringify({ password: result.values.password }) });
            return true;
        }
        // パスキー方式
        const options = await apiFetch('/api/auth/stepup/passkey/options', { method: 'POST', body: '{}' });
        const cred = await navigator.credentials.get({ publicKey: prepareRequestOptions(options) });
        await apiFetch('/api/auth/stepup/passkey/verify', { method: 'POST', body: JSON.stringify({ response: credentialToJSON(cred) }) });
        return true;
    } catch (e) {
        if (e && e.name === 'NotAllowedError') return false;
        showToast('再認証に失敗しました: ' + (e.message || e), { type: 'error' });
        return false;
    }
}

// step_up_required を受けたら再認証して1回だけ再試行する apiFetch ラッパー
async function apiFetchWithStepUp(endpoint, options = {}) {
    try {
        return await apiFetch(endpoint, options);
    } catch (e) {
        if (e.code !== 'step_up_required') throw e;
        if (!(await ensureStepUp())) throw e;
        return await apiFetch(endpoint, options);
    }
}

// ---- パスキーログイン（ログイン画面） ----
let conditionalAbortController = null;

function abortConditionalPasskeyLogin() {
    if (conditionalAbortController) {
        try { conditionalAbortController.abort(); } catch (e) { /* ignore */ }
        conditionalAbortController = null;
    }
}

async function passkeyLoginFlow(mediation) {
    const options = await apiFetch('/api/auth/passkeys/login/options', { method: 'POST', body: '{}' });
    const requestOptions = { publicKey: prepareRequestOptions(options) };
    if (mediation) {
        conditionalAbortController = new AbortController();
        requestOptions.mediation = mediation;
        requestOptions.signal = conditionalAbortController.signal;
    }
    const cred = await navigator.credentials.get(requestOptions);
    if (!cred) throw new Error('パスキーが選択されませんでした');
    const res = await apiFetch('/api/auth/passkeys/login/verify', { method: 'POST', body: JSON.stringify({ response: credentialToJSON(cred) }) });
    currentUser = res.user;
    location.reload();
}

async function startConditionalPasskeyLogin() {
    try {
        if (!window.PublicKeyCredential || !PublicKeyCredential.isConditionalMediationAvailable) return;
        const available = await PublicKeyCredential.isConditionalMediationAvailable();
        if (!available) return;
        await passkeyLoginFlow('conditional');
    } catch (e) {
        // ユーザーがキャンセルした・未登録などの場合は静かに終わる（通常ログインを妨げない）
    }
}

function setupAuthExtraButtons() {
    const form = document.getElementById('auth-form');
    if (!form || document.getElementById('btn-passkey-login')) return;
    const passkeyBtn = document.createElement('button');
    passkeyBtn.type = 'button';
    passkeyBtn.id = 'btn-passkey-login';
    passkeyBtn.className = 'cancel-btn';
    passkeyBtn.textContent = 'パスキーでログイン';
    passkeyBtn.style.cssText = 'width:100%; margin-top:8px;';
    passkeyBtn.onclick = async () => {
        abortConditionalPasskeyLogin();
        passkeyBtn.disabled = true;
        try {
            await passkeyLoginFlow();
        } catch (e) {
            if (e && e.name !== 'NotAllowedError' && e.name !== 'AbortError') {
                showToast('パスキーログインに失敗しました: ' + (e.message || e), { type: 'error' });
            }
        } finally {
            passkeyBtn.disabled = false;
        }
    };
    form.appendChild(passkeyBtn);

    const forgotBtn = document.createElement('button');
    forgotBtn.type = 'button';
    forgotBtn.id = 'btn-forgot-password';
    forgotBtn.className = 'cancel-btn';
    forgotBtn.textContent = 'パスワードを忘れた方';
    forgotBtn.style.cssText = 'width:100%; margin-top:8px;';
    forgotBtn.onclick = async () => {
        const emailInput = document.getElementById('auth-username');
        const result = await showAuthDialog({
            title: 'パスワード再設定',
            message: '登録メールアドレスを入力してください。再設定用のリンクを送信します。',
            fields: [{ id: 'email', type: 'email', placeholder: 'メールアドレス', autocomplete: 'email' }],
            submitLabel: '送信する',
        });
        if (!result || result.action !== 'submit') return;
        const email = (result.values.email || (emailInput ? emailInput.value : '')).trim();
        if (!email) return showToast('メールアドレスを入力してください', { type: 'error' });
        try {
            await apiFetch('/api/auth/password/reset-request', { method: 'POST', body: JSON.stringify({ email }) });
            showToast('再設定メールを送信しました（登録がある場合）。メール内のリンクから再設定してください。', { type: 'success', duration: 9000 });
        } catch (e) {
            showToast('送信に失敗しました: ' + e.message, { type: 'error' });
        }
    };
    form.appendChild(forgotBtn);
}

// ---- メールリンク（本人確認 / パスワード再設定）の画面 ----
function showTokenLinkForm(kind, token) {
    const authOverlay = document.getElementById('login-overlay');
    if (!authOverlay) return;
    document.getElementById('sidebar')?.classList.add('hidden');
    document.getElementById('main')?.classList.add('hidden');

    const formContainer = document.querySelector('.login-form-container .modal');
    if (!formContainer) return;
    const isReset = kind === 'reset';
    formContainer.innerHTML = `
        <h3>${isReset ? 'パスワード再設定' : '本登録（パスワード設定）'}</h3>
        <p style="font-size:14px; color:var(--text-main); margin:16px 0; line-height:1.6;">
            ${isReset ? '新しいパスワードを設定してください。再設定すると、他のセッションとパスキーはすべて無効化されます（APIキーは無効化されません）。' : 'パスワードを設定すると本登録が完了します。'}
        </p>
        <input type="password" id="token-link-password" placeholder="新しいパスワード（12文字以上）" autocomplete="new-password" style="width:100%; padding:8px; border-radius:4px; border:1px solid var(--border); background:var(--bg-hover); color:var(--text-main); margin-bottom:8px; box-sizing:border-box;">
        <input type="password" id="token-link-password-confirm" placeholder="新しいパスワード（確認用）" autocomplete="new-password" style="width:100%; padding:8px; border-radius:4px; border:1px solid var(--border); background:var(--bg-hover); color:var(--text-main); margin-bottom:8px; box-sizing:border-box;">
        <button type="button" id="token-link-submit" class="primary-btn" style="width:100%;">${isReset ? 'パスワードを再設定する' : '本登録を完了する'}</button>
    `;
    authOverlay.classList.remove('hidden');

    document.getElementById('token-link-submit').onclick = async () => {
        const pass = document.getElementById('token-link-password').value;
        const confirm = document.getElementById('token-link-password-confirm').value;
        if (pass.length < 12) return showToast('パスワードは12文字以上で設定してください', { type: 'error' });
        if (pass !== confirm) return showToast('パスワードと確認用パスワードが一致しません', { type: 'error' });
        try {
            if (isReset) {
                await apiFetch('/api/auth/password/reset', { method: 'POST', body: JSON.stringify({ token, new_password: pass }) });
                await callLogoutEndpoint();
                showToast('パスワードを再設定しました。新しいパスワードでログインしてください。', { type: 'success', duration: 9000 });
            } else {
                await apiFetch('/api/auth/verify', { method: 'POST', body: JSON.stringify({ token, password: pass }) });
                showToast('本登録が完了しました。ログインしてください。', { type: 'success', duration: 9000 });
            }
            history.replaceState(null, '', window.location.pathname);
            setTimeout(() => location.reload(), 800);
        } catch (e) {
            showToast('エラー: ' + e.message, { type: 'error' });
        }
    };
}

// ---- 設定モーダル: パスワード変更 ----
document.getElementById('btn-change-password')?.addEventListener('click', async () => {
    const currentEl = document.getElementById('input-current-password');
    const newEl = document.getElementById('input-new-password');
    const confirmEl = document.getElementById('input-confirm-new-password');
    const current = currentEl.value;
    const next = newEl.value;
    const confirm = confirmEl.value;
    if (!current || !next) return showToast('現在のパスワードと新しいパスワードを入力してください', { type: 'error' });
    if (next.length < 12) return showToast('新しいパスワードは12文字以上で設定してください', { type: 'error' });
    if (next !== confirm) return showToast('新しいパスワードと確認用が一致しません', { type: 'error' });
    const btn = document.getElementById('btn-change-password');
    btn.disabled = true;
    try {
        const res = await apiFetch('/api/auth/password/change', {
            method: 'POST',
            body: JSON.stringify({ current_password: current, new_password: next }),
        });
        // 新しい JWT はバックエンドが Cookie をローテーションして返すため保存処理は不要
        currentEl.value = ''; newEl.value = ''; confirmEl.value = '';
        showToast('パスワードを変更しました（他のセッションはログアウトされました）', { type: 'success' });
    } catch (e) {
        showToast('パスワード変更に失敗しました: ' + e.message, { type: 'error' });
    } finally {
        btn.disabled = false;
    }
});

// ---- 設定モーダル: パスキー管理 ----
async function loadPasskeySection() {
    const listEl = document.getElementById('passkey-list');
    if (!listEl) return;
    try {
        const [keys, me] = await Promise.all([
            apiFetch('/api/auth/passkeys'),
            apiFetch('/api/auth/me'),
        ]);
        const toggle = document.getElementById('toggle-password-login-disabled');
        if (toggle) {
            toggle.checked = !!me.password_login_disabled;
            toggle.onchange = async () => {
                const desired = toggle.checked;
                try {
                    await apiFetchWithStepUp('/api/auth/settings/password-login', { method: 'POST', body: JSON.stringify({ disabled: desired }) });
                    showToast(desired ? 'パスワードログインを無効化しました' : 'パスワードログインを有効化しました', { type: 'success' });
                } catch (e) {
                    toggle.checked = !desired;
                    showToast('設定に失敗しました: ' + e.message, { type: 'error' });
                }
            };
        }
        if (!Array.isArray(keys) || keys.length === 0) {
            listEl.innerHTML = '<p style="font-size:13px; color:var(--text-muted);">まだパスキーが登録されていません。</p>';
            return;
        }
        listEl.innerHTML = '';
        keys.forEach(k => {
            const row = document.createElement('div');
            row.style.cssText = 'padding:10px 12px; border:1px solid var(--border); border-radius:6px; margin-bottom:8px;';
            const nameEl = document.createElement('div');
            nameEl.style.cssText = 'font-weight:600; font-size:14px;';
            nameEl.textContent = k.name || '名称未設定';
            const metaEl = document.createElement('div');
            metaEl.style.cssText = 'font-size:12px; color:var(--text-muted); margin-top:4px;';
            metaEl.textContent = '登録: ' + formatApiKeyDate(k.created_at) + ' / 最終利用: ' + formatApiKeyDate(k.last_used_at);
            const delBtn = document.createElement('button');
            delBtn.className = 'danger-btn';
            delBtn.textContent = '削除';
            delBtn.style.cssText = 'margin-top:8px; padding:4px 10px; font-size:12px;';
            delBtn.addEventListener('click', async () => {
                if (!(await showConfirm('このパスキーを削除しますか？', { danger: true }))) return;
                delBtn.disabled = true;
                try {
                    await apiFetchWithStepUp('/api/auth/passkeys/' + k.id, { method: 'DELETE' });
                    showToast('パスキーを削除しました', { type: 'success' });
                    await loadPasskeySection();
                } catch (e) {
                    showToast('削除に失敗しました: ' + e.message, { type: 'error' });
                    delBtn.disabled = false;
                }
            });
            row.appendChild(nameEl);
            row.appendChild(metaEl);
            row.appendChild(delBtn);
            listEl.appendChild(row);
        });
    } catch (e) {
        listEl.innerHTML = '';
        const p = document.createElement('p');
        p.style.cssText = 'font-size:13px; color:#d93025;';
        p.textContent = 'パスキーの取得に失敗しました: ' + e.message;
        listEl.appendChild(p);
    }
}

document.getElementById('btn-add-passkey')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-add-passkey');
    btn.disabled = true;
    try {
        const options = await apiFetchWithStepUp('/api/auth/passkeys/register/options', { method: 'POST', body: '{}' });
        const cred = await navigator.credentials.create({ publicKey: prepareCreationOptions(options) });
        if (!cred) throw new Error('パスキーが作成されませんでした');
        const nameResult = await showAuthDialog({
            title: 'パスキーの名前',
            message: 'このパスキーの名前を入力してください（例: iPhone、指紋キー）。空欄の場合はメールアドレスが使われます。',
            fields: [{ id: 'name', type: 'text', placeholder: 'パスキーの名前（任意）' }],
            submitLabel: '登録する',
        });
        const name = nameResult && nameResult.action === 'submit' ? (nameResult.values.name || undefined) : undefined;
        await apiFetch('/api/auth/passkeys/register/verify', {
            method: 'POST',
            body: JSON.stringify({ response: credentialToJSON(cred), name }),
        });
        showToast('パスキーを登録しました', { type: 'success' });
        await loadPasskeySection();
    } catch (e) {
        if (e && e.name !== 'NotAllowedError' && e.name !== 'AbortError') {
            showToast('パスキーの登録に失敗しました: ' + (e.message || e), { type: 'error' });
        }
    } finally {
        btn.disabled = false;
    }
});

// ---- 設定モーダル: 全セッション失効 ----
document.getElementById('btn-revoke-sessions')?.addEventListener('click', async () => {
    if (!(await showConfirm('他のすべてのセッション（端末）をログアウトさせますか？この端末はログインしたままになります。', { danger: true }))) return;
    try {
        await apiFetchWithStepUp('/api/auth/revoke-sessions', { method: 'POST', body: '{}' });
        // この端末用の新しい JWT は Cookie でローテーション済み
        showToast('他のセッションをすべて失効させました', { type: 'success' });
    } catch (e) {
        showToast('失効に失敗しました: ' + e.message, { type: 'error' });
    }
});
