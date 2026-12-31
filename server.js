import { createServer } from 'http';
import https from 'https';
import { createReadStream } from 'fs';
import { promises as fs } from 'fs';
import { join, resolve, extname, dirname, sep } from 'path';
import { fileURLToPath } from 'url';
import { createSongStore } from './songstore.js';
import { createLogger, newRequestId } from './logger.js';
import { pinyin } from 'pinyin-pro';

const httpLog = createLogger('http');
const scanLog = createLogger('scan');
const appLog = createLogger('server');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ========== 集中配置 ==========
const CONFIG = {
    PORT: 18250,
    MUSIC_DIR: join(__dirname, 'music'),
    // 本地数据目录：歌曲元数据库 + 封面缓存（首次启动自动创建）
    DB_FILE: join(__dirname, 'data', 'library.db'),
    COVER_DIR: join(__dirname, 'data', 'covers'),
    // 允许的静态文件
    STATIC_ALLOWED: new Set(['favicon.svg', 'index.html', 'new_play.html', 'new_style.css', 'new_script.js']),
    // 音频扩展名
    AUDIO_EXTS: new Set(['.mp3', '.aac', '.flac', '.wav', '.ogg', '.m4a', '.wma']),
    // MIME 映射
    MIME_MAP: {
        '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
        '.flac': 'audio/flac', '.m4a': 'audio/m4a', '.aac': 'audio/aac',
        '.wma': 'audio/x-ms-wma', '.html': 'text/html;charset=utf-8',
        '.js': 'application/javascript;charset=utf-8',
        '.css': 'text/css;charset=utf-8', '.svg': 'image/svg+xml'
    },
    // Content-Security-Policy
    CSP: 'default-src \'self\'; script-src \'self\' \'unsafe-inline\' \'unsafe-eval\' https:; connect-src \'self\' https:; img-src \'self\' data: blob: https:; style-src \'self\' \'unsafe-inline\' https:; font-src \'self\' https:; media-src \'self\' blob: data:',
    // 定时增量同步间隔（毫秒）
    SCAN_INTERVAL_MS: 1 * 60 * 1000,  // 1 分钟
    // /api/refresh 限流：防扫描被滥用打满 CPU（DoS）
    SCAN_MIN_INTERVAL_MS: 10 * 1000,  // 全局两次触发扫描的最小间隔
    SCAN_WINDOW_MS: 60 * 1000,        // 每 IP 限流统计窗口
    SCAN_MAX_PER_WINDOW: 4            // 每 IP 每窗口最多触发次数
};

// ========== 歌曲信息数据库（SQLite，落盘持久化）==========
// 所有歌曲元数据（ID3 / artist / title / duration / 格式 / 歌词）与 sha256、mtime 都先入库；
// API 请求只读库 / 读本地封面缓存，避免每次请求都解析音频文件造成卡顿。
const library = createSongStore({
    musicDir: CONFIG.MUSIC_DIR,
    dbFile: CONFIG.DB_FILE,
    coverDir: CONFIG.COVER_DIR,
    exts: CONFIG.AUDIO_EXTS
});

// ========== /api/refresh 限流（防扫描被滥用打满 CPU / DoS） ==========
const scanState = {
    lastTriggerAt: 0,
    attempts: new Map() // ip -> 触发时间戳数组（仅保留窗口内的记录）
};
function scanRateInfo(ip) {
    const now = Date.now();
    const stamps = (scanState.attempts.get(ip) || []).filter(t => now - t < CONFIG.SCAN_WINDOW_MS);
    scanState.attempts.set(ip, stamps);
    // 防止限流表无限增长：超出阈值时清理过期 IP
    if (scanState.attempts.size > 1000) {
        for (const [key, list] of scanState.attempts) {
            if (!list.length || now - list[list.length - 1] > CONFIG.SCAN_WINDOW_MS) {
                scanState.attempts.delete(key);
            }
        }
    }
    return stamps;
}

// ========== 统一路径安全校验 ==========
function validatePath(baseDir, subPath) {
    if (!subPath) return null;
    // 解码 URL 编码（非法编码如 %zz 会导致 URIError，按非法路径处理）
    let decoded = subPath;
    if (subPath.includes('%')) {
        try {
            decoded = decodeURIComponent(subPath);
        } catch {
            return null;
        }
    }
    // 禁止路径穿越
    if (/^\.\./.test(decoded) || /\/\.\./.test(decoded)) return null;
    const base = resolve(baseDir);
    const resolved = resolve(join(base, decoded));
    // 目录边界校验：必须等于根目录或以「根目录 + 分隔符」开头，
    // 避免 /music 与 /music-other 这类前缀相同的兄弟目录被误判为合法
    if (resolved !== base && !resolved.startsWith(base + sep)) return null;
    return resolved;
}

function safeMusicPath(folder, song) {
    if (!song) return null;
    // song 段安全 + 反穿越
    const filePath = validatePath(CONFIG.MUSIC_DIR, folder ? `${folder}/${song}` : song);
    if (!filePath) return null;
    // 额外校验：folder 中每段安全
    if (folder) {
        for (const part of folder.split('/')) {
            if (!part || part.includes('..') || part.includes('\\')) return null;
        }
    }
    return filePath;
}

function safeStaticPath(reqPath) {
    if (reqPath === '' || reqPath === 'new_play.html') return join(__dirname, 'index.html'); // '/' SPA 入口，兼容旧链接
    if (CONFIG.STATIC_ALLOWED.has(reqPath)) return join(__dirname, reqPath);
    return null;
}

// 为曲库行附上拼音检索串（全拼 + 首字母），供前端搜索；Map 缓存避免重复转换
function withSearchIndex(rows) {
    const pyCache = new Map();
    const toPy = (text) => {
        const s = String(text || '');
        if (!s) return '';
        if (!pyCache.has(s)) {
            const full = pinyin(s, { toneType: 'none', type: 'array' }).join('').toLowerCase();
            const initials = pinyin(s, { pattern: 'first', toneType: 'none', type: 'array' }).join('').toLowerCase();
            pyCache.set(s, `${full} ${initials}`);
        }
        return pyCache.get(s);
    };
    for (const row of rows) {
        row._search = [row.filename, row.title, row.artist, row.album, row.folder]
            .map(v => v == null ? '' : `${String(v).toLowerCase()} ${toPy(v)}`)
            .filter(Boolean)
            .join(' ');
    }
    return rows;
}

// ========== 响应头 ==========
const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS, HEAD',
    'Access-Control-Allow-Headers': '*'
};

const JSON_HEADER = { 'Content-Type': 'application/json' };

function setCommonHeaders(res) {
    for (const [k, v] of Object.entries(CORS_HEADERS)) {
        res.setHeader(k, v);
    }
    res.setHeader('Content-Security-Policy', CONFIG.CSP);
}

function sendJSON(res, code, data) {
    res.writeHead(code, JSON_HEADER);
    res.end(JSON.stringify(data));
}

// ========== 通用 HTTPS 代理 ==========
function proxyRequest(url, options, res) {
    return new Promise((resolvePromise, rejectPromise) => {
        https.get(url, { rejectUnauthorized: false, ...options }, proxyRes => {
            const headers = {};
            for (const [k, v] of Object.entries(proxyRes.headers)) {
                if (k.toLowerCase() !== 'set-cookie') headers[k] = v;
            }
            if (options.responseHeaders) Object.assign(headers, options.responseHeaders);
            res.writeHead(proxyRes.statusCode, headers);
            proxyRes.pipe(res);
            proxyRes.on('end', resolvePromise);
            proxyRes.on('error', rejectPromise);
        }).on('error', rejectPromise);
    });
}

// ========== Range 解析 ==========
function parseRange(range, size) {
    const m = range?.match(/bytes=(\d*)-(\d*)/);
    if (!m) return null;
    let [, s, e] = m;
    s = s === '' ? undefined : Number(s);
    e = e === '' ? undefined : Number(e);
    // 非法数字（如 bytes=abc-def）直接视为无 Range
    if ((s !== undefined && !Number.isInteger(s)) || (e !== undefined && !Number.isInteger(e))) return null;
    if (s === undefined && e === undefined) return null;
    if (s === undefined) { s = Math.max(0, size - e); e = size - 1; }
    else if (e === undefined || e >= size) e = size - 1; // 超出文件末尾时截断到末尾，而不是返回 416
    if (s >= size || s > e) return null;
    return { start: s, end: e, len: e - s + 1 };
}

// ========== 异步 sendFile ==========
async function sendFile(res, filePath, rangeHeader, method, req) {
    try {
        const st = await fs.stat(filePath);
        if (!st.isFile()) throw new Error('Not a file');
        const { size } = st;
        const mime = CONFIG.MIME_MAP[extname(filePath).toLowerCase()] || 'application/octet-stream';
        const isAudio = CONFIG.AUDIO_EXTS.has(extname(filePath).toLowerCase());

        const writeHead = (code, extraHeaders = {}) => {
            res.writeHead(code, {
                'Content-Type': mime,
                'Accept-Ranges': 'bytes',
                ...extraHeaders
            });
        };

        // HEAD 请求
        if (method === 'HEAD') {
            const r = isAudio ? parseRange(rangeHeader, size) : null;
            if (r) {
                writeHead(206, { 'Content-Length': r.len, 'Content-Range': `bytes ${r.start}-${r.end}/${size}` });
            } else {
                writeHead(200, { 'Content-Length': size });
            }
            return res.end();
        }

        // GET：无 Range 或非音频
        if (!isAudio || !rangeHeader) {
            writeHead(200, { 'Content-Length': size });
            const stream = createReadStream(filePath);
            stream.on('error', () => {
                if (!res.headersSent) res.writeHead(500).end('Stream Error');
                else res.end();
            });
            req.on('close', () => stream.destroy());
            return stream.pipe(res);
        }

        // 音频 Range 请求
        const r = parseRange(rangeHeader, size);
        if (!r) {
            return res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
        }
        writeHead(206, { 'Content-Length': r.len, 'Content-Range': `bytes ${r.start}-${r.end}/${size}` });
        const stream = createReadStream(filePath, { start: r.start, end: r.end });
        stream.on('error', () => {
            if (!res.headersSent) res.writeHead(500).end('Stream Error');
            else res.end();
        });
        req.on('close', () => stream.destroy());
        stream.pipe(res);
    } catch {
        if (!res.headersSent) res.writeHead(500).end('Internal Server Error');
    }
}

// ========== 日志 ==========
// 请求访问日志：reqId 串联、耗时、状态分级（>=500 error / >=400 warn / 封面与静态 debug / 其余 info）
function log(req, res, startTime, reqId) {
    const u = new URL(req.url, 'http://localhost');
    const pathname = u.pathname;
    const status = res.statusCode;
    const fields = {
        reqId,
        method: req.method,
        path: pathname,
        status,
        ms: Date.now() - startTime,
        ip: req.socket.remoteAddress || 'unknown'
    };
    const isCoverOrStatic = pathname === '/api/cover' || !pathname.startsWith('/api/');
    if (status >= 500) httpLog.error('请求失败', fields);
    else if (status >= 400) httpLog.warn('请求异常', fields);
    else if (isCoverOrStatic) httpLog.debug('静态/封面请求', fields);
    else httpLog.info('请求完成', fields);
}

// ========== API 辅助 ==========
function resolveSongParam(query) {
    const { folder = '', song } = query;
    if (!song) return null;
    const filePath = safeMusicPath(folder, song);
    if (!filePath) return null;
    return filePath;
}

// 将 URL 参数（folder='.' 表示根目录）映射为库中的 relpath
function relPathFromQuery(query) {
    const { folder = '', song } = query;
    if (!song) return null;
    const f = folder === '.' ? '' : folder;
    return f ? `${f}/${song}` : song;
}

// ========== 主服务器 ==========
const server = createServer(async (req, res) => {
    const startTime = Date.now();
    const reqId = newRequestId();
    res.on('finish', () => log(req, res, startTime, reqId));
    setCommonHeaders(res);
    httpLog.debug('收到请求', { reqId, method: req.method, url: req.url });
    setCommonHeaders(res);

    if (req.method === 'OPTIONS') return res.writeHead(204).end();

    const u = new URL(req.url, 'http://localhost');
    const { pathname } = u;
    const query = Object.fromEntries(u.searchParams.entries());

    try {
        // ---- /api/bootstrap（首屏聚合数据，配合 HTML preload 一次取回）----
        if (pathname === '/api/bootstrap') {
            return sendJSON(res, 200, {
                songs: library.getSongsMap(),
                library: withSearchIndex(library.getLibrary())
            });
        }

        // ---- /api/songs（读库，不再实时遍历磁盘/解析 ID3）----
        if (pathname === '/api/songs') {
            return sendJSON(res, 200, library.getSongsMap());
        }

        // ---- /api/library（全库轻量元数据，含拼音检索串）----
        if (pathname === '/api/library') {
            return sendJSON(res, 200, withSearchIndex(library.getLibrary()));
        }

        // ---- /api/refresh（触发增量扫描；限流防 DoS，实时进度见 /api/scan-progress）----
        if (pathname === '/api/refresh' && req.method === 'POST') {
            const ip = req.socket.remoteAddress || 'unknown';
            const now = Date.now();
            const stamps = scanRateInfo(ip);
            const reject = (seconds) => {
                httpLog.warn('刷新触发限流', { reqId, ip, retryAfter: seconds, path: pathname });
                return sendJSON(res, 429, {
                    status: 'rate_limited',
                    retryAfter: seconds,
                    message: `刷新过于频繁，请 ${seconds} 秒后再试`
                });
            };
            const sendDone = (result) => sendJSON(res, 200, {
                status: 'done',
                added: result.added ?? 0,
                updated: result.updated ?? 0,
                removed: result.removed ?? 0,
                total: result.total ?? 0,
                lyricsUpdated: result.lyricsUpdated ?? 0
            });
            const isSyncing = library.isSyncing();
            // 全局最小触发间隔（扫描进行中不拦截，允许查询 / 等待进度；冷却拒绝不计入窗口）
            if (!isSyncing && now - scanState.lastTriggerAt < CONFIG.SCAN_MIN_INTERVAL_MS) {
                return reject(Math.max(1, Math.ceil((scanState.lastTriggerAt + CONFIG.SCAN_MIN_INTERVAL_MS - now) / 1000)));
            }
            // 每 IP 窗口限流
            if (stamps.length >= CONFIG.SCAN_MAX_PER_WINDOW) {
                return reject(Math.max(1, Math.ceil((stamps[0] + CONFIG.SCAN_WINDOW_MS - now) / 1000)));
            }
            stamps.push(now);
            if (isSyncing) {
                // 并发共享同一扫描：wait=1 等待完成，否则立即返回当前进度
                if (query.wait === '1') {
                    const result = await library.sync();
                    return sendDone(result);
                }
                return sendJSON(res, 202, { status: 'scanning', progress: library.getProgress() });
            }
            scanState.lastTriggerAt = now;
            // wait=1：等待本次扫描完成后返回结果，前端才能立刻读到最新列表
            if (query.wait === '1') {
                const result = await library.sync();
                return sendDone(result);
            }
            library.sync().then(result => {
                if (result?.error) scanLog.error('同步出错', { trigger: 'manual' }, new Error(result.error));
                else scanLog.info('同步完成', {
                    trigger: 'manual', total: result.total, added: result.added, updated: result.updated,
                    removed: result.removed, unchanged: result.unchanged,
                    backfilled: result.backfilled || 0, lyricsUpdated: result.lyricsUpdated || 0, ms: result.ms
                });
            }).catch(err => scanLog.error('同步异常', { trigger: 'manual' }, err));
            return sendJSON(res, 202, { status: 'scanning', progress: library.getProgress() });
        }

        // ---- /api/scan-progress（只读扫描进度，供前端轮询，不受限流约束）----
        if (pathname === '/api/scan-progress' && req.method === 'GET') {
            return sendJSON(res, 200, library.getProgress());
        }

        // ---- /api/cover（读封面缓存文件；无缓存首次解析后落盘）----
        if (pathname === '/api/cover') {
            const fp = resolveSongParam(query);
            if (!fp) return sendJSON(res, 403, { error: 'Forbidden' });
            const cover = await library.getCover(relPathFromQuery(query));
            if (cover) {
                res.writeHead(200, {
                    'Content-Type': cover.mime,
                    'Content-Length': cover.size,
                    'Cache-Control': 'public, max-age=86400'
                });
                const stream = createReadStream(cover.file);
                stream.on('error', () => res.destroy());
                return stream.pipe(res);
            }
            return res.writeHead(404).end('No cover');
        }

        // ---- /api/by-sha（按文件内容 SHA-256 反查歌曲，供 sha 分享链接打开定位）----
        if (pathname === '/api/by-sha') {
            const sha = (query.sha || '').trim().toLowerCase();
            const hit = sha ? library.lookupBySha(sha) : null;
            if (!hit) return sendJSON(res, 404, { error: 'No song matches this sha256' });
            return sendJSON(res, 200, {
                folder: hit.folder,
                filename: hit.filename,
                relpath: hit.relpath,
                sha256: hit.sha256,
                artist: hit.artist,
                title: hit.title,
                duration: hit.duration
            });
        }

        // ---- /api/meta（读库）----
        if (pathname === '/api/meta') {
            const fp = resolveSongParam(query);
            if (!fp) return sendJSON(res, 403, { error: 'Forbidden' });
            return sendJSON(res, 200, await library.getMeta(relPathFromQuery(query)));
        }

        // ---- /api/lyrics（读库；外部 LRC 仅做一次 mtime 校验）----
        if (pathname === '/api/lyrics') {
            const fp = resolveSongParam(query);
            if (!fp) return sendJSON(res, 403, { error: 'Forbidden' });
            const lyrics = await library.getLyrics(relPathFromQuery(query));
            return sendJSON(res, 200, { lyrics });
        }

        // ---- Ionicons 本地资源（不再依赖外网 CDN，断网也能显示图标）----
        if (pathname.startsWith('/ionicons/')) {
            const rel = pathname.slice('/ionicons/'.length);
            const iconBase = join(__dirname, 'node_modules', 'ionicons', 'dist', 'ionicons');
            const fp = validatePath(iconBase, rel);
            if (!fp) return res.writeHead(403).end('Forbidden');
            return await sendFile(res, fp, req.headers.range, req.method, req);
        }

        // ---- GitHub commits 代理 ----
        if (pathname.startsWith('/api/commits')) {
            const qs = u.searchParams.toString();
            const target = `https://api.github.com/repos/EndlessPixel/simple-local-music-player/commits${qs ? '?' + qs : ''}`;
            try {
                await proxyRequest(target, {
                    headers: { 'User-Agent': 'simple-local-music-player', 'Accept': 'application/json' },
                    responseHeaders: JSON_HEADER
                }, res);
            } catch (err) {
                appLog.error('GitHub 代理失败', { reqId, target }, err);
                if (!res.headersSent) sendJSON(res, 500, { error: err.message });
            }
            return;
        }

        // ---- 音乐文件 ----
        const ext = extname(pathname).toLowerCase();
        if (CONFIG.AUDIO_EXTS.has(ext)) {
            const parts = pathname.slice(1).split('/');
            const song = parts.pop(), folder = parts.join('/');
            const fp = safeMusicPath(folder, song);
            if (!fp) return res.writeHead(403).end('Forbidden');
            return await sendFile(res, fp, req.headers.range, req.method, req);
        }

        // ---- 静态文件 ----
        const sp = safeStaticPath(pathname === '/' ? '' : pathname.slice(1));
        if (!sp) return res.writeHead(403).end('Forbidden');
        return await sendFile(res, sp, req.headers.range, req.method, req);

    } catch (err) {
        appLog.error('请求处理未捕获异常', { reqId, method: req.method, url: req.url }, err);
        if (!res.headersSent) sendJSON(res, 500, { error: 'Internal Server Error' });
        else res.end();
    }
});

// ========== 启动：首次同步入库后监听，之后按间隔增量同步 ==========
library.sync().then(result => {
    if (result?.error) {
        scanLog.error('启动同步失败', { dbFile: library.dbFile }, new Error(result.error));
    } else {
        scanLog.info('启动同步完成', {
            total: result.total, added: result.added, updated: result.updated,
            removed: result.removed, unchanged: result.unchanged,
            backfilled: result.backfilled || 0, lyricsUpdated: result.lyricsUpdated || 0, ms: result.ms
        });
        appLog.info('元数据库就绪', { dbFile: library.dbFile, records: library.count() });
    }
    server.listen(CONFIG.PORT, '0.0.0.0', () => {
        appLog.info('音乐服务已启动', { port: CONFIG.PORT, address: `http://localhost:${CONFIG.PORT}` });
        appLog.info('日志输出', { console: 'stdout/stderr（彩色）', file: 'data/logs/app-<日期>.log（NDJSON）', levelHint: '可用环境变量 LOG_LEVEL=debug|trace 调整详细程度' });
        // 每分钟做一次增量同步：只对新增 / mtime+size 变化的文件重新解析入库
        setInterval(() => {
            scanLog.debug('定时增量同步触发', { intervalMs: CONFIG.SCAN_INTERVAL_MS });
            library.sync().catch(err => scanLog.error('定时同步失败', {}, err));
        }, CONFIG.SCAN_INTERVAL_MS);
    });
}).catch(err => {
    scanLog.error('启动同步异常', {}, err);
    server.listen(CONFIG.PORT, '0.0.0.0', () => {
        appLog.warn('音乐服务已启动（跳过同步）', { port: CONFIG.PORT });
    });
});
