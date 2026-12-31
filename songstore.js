// ========== 歌曲信息 SQLite 元数据库（Node 内置 node:sqlite，零额外依赖）==========
// 核心思路：
//   1. 扫描时一次性解析 ID3/格式信息 + 计算 sha256，写入 SQLite（含 mtime/size）；
//   2. 之后 /api/songs /api/meta /api/lyrics /api/cover 全部直接读库 / 读本地缓存，
//      不再为每次请求反复解析音频文件；
//   3. 增量同步：mtime + size 未变化的歌曲直接沿用库中记录，只有新增 / 变化 / 删除才动文件。
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'crypto';
import { promises as fsp, createReadStream, mkdirSync } from 'fs';
import { extname, join } from 'path';
import { parseFile } from 'music-metadata';
import { createLogger } from './logger.js';

const storeLog = createLogger('store');

// 外部 LRC 的常见命名变体（用于扫描时发现伴唱文件）
const LRC_SUFFIXES = ['', '_歌词', '-歌词', '_lrc', '-lrc', '_lyric', '-lyric', '_lyrics', '-lyrics'];
const LRC_EXTENSIONS = ['.lrc', '.LRC'];
// 首次导入 / 增量重解析的并发数
const PARSE_CONCURRENCY = 4;

export function createSongStore({ musicDir, dbFile, coverDir, exts }) {
    mkdirSync(coverDir, { recursive: true });
    const db = new DatabaseSync(dbFile);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(`CREATE TABLE IF NOT EXISTS songs (
        relpath     TEXT PRIMARY KEY,          -- 相对 music 目录路径（根目录下直接是文件名）
        folder      TEXT NOT NULL,             -- 分组键（根目录为 '.'，兼容旧 API）
        filename    TEXT NOT NULL,
        mtime_ms    INTEGER NOT NULL,          -- 文件修改时间（ms）
        size        INTEGER NOT NULL,          -- 文件大小（字节）
        sha256      TEXT,                      -- 文件内容 SHA-256
        artist      TEXT,
        title       TEXT,
        duration    REAL,
        codec       TEXT,
        container   TEXT,
        sample_rate INTEGER,
        bitrate     INTEGER,
        album       TEXT,                      -- 专辑名（音乐标签）
        track_no    INTEGER,                   -- 音轨号（音乐标签）
        genre       TEXT,                      -- 风格（音乐标签，取第一项）
        year        INTEGER,                   -- 年份（音乐标签）
        lyrics      TEXT,                      -- 歌词全文（内嵌或外部 LRC）
        lyrics_src  TEXT,                      -- 'embedded' | 'lrc' | NULL
        lrc_relpath TEXT,                      -- 外部 .lrc 相对路径（当来源为 lrc 时）
        lrc_mtime_ms INTEGER,                  -- 外部 .lrc 的 mtime，用于校验失效
        lrc_size    INTEGER,                   -- 外部 .lrc 的大小，配合 mtime 校验
        cover_mime  TEXT,                      -- NULL=未知；''=已确认无封面；非空=已有封面缓存
        parsed_at   TEXT,
        meta_rev    INTEGER NOT NULL DEFAULT 1 -- 解析版本：1=旧库待回填 2=已含 album/track_no/genre/year
    );`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_songs_folder ON songs(folder);');
    // 老库升级：补齐缺失列（幂等，重复启动安全）
    const tblCols = new Set(
        db.prepare('SELECT name FROM pragma_table_info(\'songs\')').all().map(c => c.name)
    );
    const migrateCols = {
        album: 'TEXT',
        track_no: 'INTEGER',
        genre: 'TEXT',
        year: 'INTEGER',
        meta_rev: 'INTEGER NOT NULL DEFAULT 1',
        lrc_size: 'INTEGER'
    };
    for (const [name, ddl] of Object.entries(migrateCols)) {
        if (!tblCols.has(name)) db.exec(`ALTER TABLE songs ADD COLUMN ${name} ${ddl}`);
    }

    const stmtRow = db.prepare('SELECT * FROM songs WHERE relpath = ?');
    const stmtLight = db.prepare('SELECT relpath, folder, filename, mtime_ms, size, meta_rev, lyrics, lyrics_src, lrc_relpath, lrc_mtime_ms, lrc_size FROM songs');
    const stmtFolder = db.prepare('SELECT folder, filename FROM songs ORDER BY folder, filename');
    const stmtUpsert = db.prepare(`INSERT INTO songs (
            relpath, folder, filename, mtime_ms, size, sha256,
            artist, title, album, track_no, genre, year,
            duration, codec, container, sample_rate, bitrate,
            lyrics, lyrics_src, lrc_relpath, lrc_mtime_ms, lrc_size, cover_mime, parsed_at, meta_rev
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(relpath) DO UPDATE SET
            folder = excluded.folder,
            filename = excluded.filename,
            mtime_ms = excluded.mtime_ms,
            size = excluded.size,
            sha256 = excluded.sha256,
            artist = excluded.artist,
            title = excluded.title,
            album = excluded.album,
            track_no = excluded.track_no,
            genre = excluded.genre,
            year = excluded.year,
            duration = excluded.duration,
            codec = excluded.codec,
            container = excluded.container,
            sample_rate = excluded.sample_rate,
            bitrate = excluded.bitrate,
            lyrics = excluded.lyrics,
            lyrics_src = excluded.lyrics_src,
            lrc_relpath = excluded.lrc_relpath,
            lrc_mtime_ms = excluded.lrc_mtime_ms,
            lrc_size = excluded.lrc_size,
            cover_mime = NULL,                -- 内容变化后封面状态未知，按需重新确认
            parsed_at = excluded.parsed_at,
            meta_rev = excluded.meta_rev`);
    const stmtDel = db.prepare('DELETE FROM songs WHERE relpath = ?');
    const stmtSetCover = db.prepare('UPDATE songs SET cover_mime = ? WHERE relpath = ?');
    const stmtSetLyrics = db.prepare('UPDATE songs SET lyrics = ?, lyrics_src = ?, lrc_relpath = ?, lrc_mtime_ms = ?, lrc_size = ? WHERE relpath = ?');
    const stmtClearLyrics = db.prepare('UPDATE songs SET lyrics = NULL, lyrics_src = NULL, lrc_relpath = NULL, lrc_mtime_ms = NULL, lrc_size = NULL WHERE relpath = ?');
    // 老库元数据回填：文件未变化时只补齐标签字段，保留歌词 / 封面状态
    const stmtBackfill = db.prepare(`UPDATE songs SET
        artist = ?, title = ?, album = ?, track_no = ?, genre = ?, year = ?,
        duration = ?, codec = ?, container = ?, sample_rate = ?, bitrate = ?,
        parsed_at = ?, meta_rev = 2
        WHERE relpath = ?`);

    let syncing = false;

    // ---------- 基础工具 ----------
    const sha256File = async filePath => {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(filePath)) hash.update(chunk);
        return hash.digest('hex');
    };

    const MAX_LRC_SIZE = 2 * 1024 * 1024;
    const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
    const GBK_DECODER = new TextDecoder('gb18030');
    // 读取外部 LRC：UTF-8（含 BOM）优先，GBK/GB18030 兜底，避免中文歌词乱码
    const readLrcText = async (abs) => {
        const buf = await fsp.readFile(abs);
        let text;
        try { text = UTF8_DECODER.decode(buf); }
        catch { text = GBK_DECODER.decode(buf); }
        return text.replace(/^\uFEFF/, '');
    };
    // 归一化文件名：小写、全角转半角、去标点与空白，用于容错匹配
    const normalizeName = (name) => String(name || '')
        .replace(/^\uFEFF/, '')
        .toLowerCase()
        .replace(/[\uff01-\uff5e]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        .replace(/\.(lrc|mp3|flac|wav|ogg|m4a|aac|wma)$/i, '')
        .replace(/[_\-\s（）()[\]【】·.,，、]+/g, '');
    // 按目录缓存一次 readdir + LRC 的 mtime/size 签名
    const getDirIndex = (dirAbs, dirIndexCache) => {
        let cached = dirIndexCache.get(dirAbs);
        if (!cached) {
            cached = (async () => {
                let entries = [];
                try { entries = await fsp.readdir(dirAbs); } catch { /* 忽略读取失败 */ }
                const index = new Map(entries.map(e => [e.toLowerCase(), e]));
                const lrcs = [];
                let audioCount = 0;
                for (const name of entries) {
                    const ext = extname(name).toLowerCase();
                    if (LRC_EXTENSIONS.includes(ext)) {
                        try {
                            const st = await fsp.stat(join(dirAbs, name));
                            if (st.isFile() && st.size <= MAX_LRC_SIZE) {
                                lrcs.push({ name, mtimeMs: Math.round(st.mtimeMs), size: st.size });
                            }
                        } catch { /* 忽略 stat 失败 */ }
                    } else if (exts.has(ext)) audioCount++;
                }
                lrcs.sort((a, b) => a.name.localeCompare(b.name));
                const signature = lrcs.map(l => `${l.name}|${l.mtimeMs}|${l.size}`).join(';');
                return { index, lrcs, audioCount, signature };
            })();
            dirIndexCache.set(dirAbs, cached);
        }
        return cached;
    };
    // 在歌曲同目录寻找伴唱 LRC：精确后缀 → 归一化容错 → 单曲目录唯一 LRC 兜底
    const findLrcInIndex = (dirInfo, songName) => {
        const dot = songName.lastIndexOf('.');
        const base = dot > 0 ? songName.slice(0, dot) : songName;
        for (const suffix of LRC_SUFFIXES) {
            const key = `${base}${suffix}`.toLowerCase();
            for (const ext of LRC_EXTENSIONS) {
                const hit = dirInfo.index.get(key + ext.toLowerCase());
                if (hit) return hit;
            }
        }
        for (const l of dirInfo.lrcs) {
            const normLrc = normalizeName(l.name);
            for (const suffix of LRC_SUFFIXES) {
                if (normLrc === normalizeName(`${base}${suffix}`)) return l.name;
            }
        }
        if (dirInfo.lrcs.length === 1 && dirInfo.audioCount === 1) return dirInfo.lrcs[0].name;
        return null;
    };
    // 仅更新歌词字段（不重解析音频 / 不重算 sha256），供增量扫描与 /api/lyrics 自愈复用
    const resolveLyricsForSong = async (relpath, folder, filename, row, dirIndexCache) => {
        if (row.lyrics_src === 'embedded' && row.lyrics) return false; // 内嵌歌词优先
        const dirAbs = folder === '.' ? musicDir : join(musicDir, folder);
        const dirInfo = await getDirIndex(dirAbs, dirIndexCache);
        const lrcName = findLrcInIndex(dirInfo, filename);
        const lrc = lrcName ? dirInfo.lrcs.find(l => l.name === lrcName) : null;
        if (lrc) {
            const lrcRel = folder === '.' ? lrc.name : `${folder}/${lrc.name}`;
            if (row.lyrics_src === 'lrc' && row.lrc_relpath === lrcRel &&
                row.lrc_mtime_ms === lrc.mtimeMs && row.lrc_size === lrc.size && row.lyrics) return false;
            try {
                const text = await readLrcText(join(dirAbs, lrc.name));
                stmtSetLyrics.run(text, 'lrc', lrcRel, lrc.mtimeMs, lrc.size, relpath);
                return true;
            } catch { return false; }
        }
        if (row.lyrics_src === 'lrc') {
            stmtClearLyrics.run(relpath);
            return true;
        }
        return false;
    };

    // 解析单个音频：一次性拿到格式信息 + 内嵌歌词文本（封面按需另解析）
    const parseTrack = async abs => {
        const out = {
            failed: false,
            artist: null, title: null, album: null, track_no: null, genre: null, year: null,
            duration: null, codec: null, container: null,
            sample_rate: null, bitrate: null, embeddedLyrics: null
        };
        try {
            const md = await parseFile(abs, { skipCovers: true });
            const common = md.common, format = md.format;
            out.artist = common.artist || null;
            out.title = common.title || null;
            out.album = common.album || null;
            out.track_no = common.track?.no ?? null;
            const g = common.genre;
            out.genre = (Array.isArray(g) ? (g[0] ?? null) : g) || null;
            out.year = common.year ? Number(common.year) || null : null;
            out.duration = format.duration || null;
            out.codec = format.codec || null;
            out.container = format.container || null;
            out.sample_rate = format.sampleRate || null;
            out.bitrate = format.bitrate || null;
            const lyricItems = Array.isArray(common.lyrics) ? common.lyrics : [];
            const timed = lyricItems.find(l => /\[\d{1,3}:\d{1,2}/.test(l?.text || ''));
            const longest = lyricItems.map(l => l?.text || '').filter(Boolean).sort((a, b) => b.length - a.length)[0] || null;
            out.embeddedLyrics = timed?.text || longest;
        } catch (err) {
            storeLog.warn('元数据解析失败，仍保留文件条目', { file: abs }, err);
            out.failed = true;
        }
        return out;
    };

    // 解析 + 哈希 + 歌词搜集 + 入库（新增 / 变更 / 自愈统一走这里）
    async function inspectAndStore(abs, relpath, folder, filename, st, dirIndexCache) {
        const parsed = await parseTrack(abs);
        let sha256 = null;
        try { sha256 = await sha256File(abs); } catch (err) { storeLog.warn('sha256 计算失败', { file: abs }, err); }

        let lyrics = null, lyrics_src = null, lrc_relpath = null, lrc_mtime_ms = null, lrc_size = null;
        if (parsed.embeddedLyrics) {
            lyrics = parsed.embeddedLyrics;
            lyrics_src = 'embedded';
        } else {
            const dirAbs = folder === '.' ? musicDir : join(musicDir, folder);
            const dirInfo = await getDirIndex(dirAbs, dirIndexCache);
            const lrcName = findLrcInIndex(dirInfo, filename);
            const lrc = lrcName ? dirInfo.lrcs.find(l => l.name === lrcName) : null;
            if (lrc) {
                try {
                    lyrics = await readLrcText(join(dirAbs, lrc.name));
                    lyrics_src = 'lrc';
                    lrc_relpath = folder === '.' ? lrc.name : `${folder}/${lrc.name}`;
                    lrc_mtime_ms = lrc.mtimeMs;
                    lrc_size = lrc.size;
                } catch { /* 读取/匹配 LRC 失败则视为无外置歌词 */ }
            }
        }

        stmtUpsert.run(
            relpath, folder, filename, Math.round(st.mtimeMs), st.size, sha256,
            parsed.artist, parsed.title, parsed.album, parsed.track_no, parsed.genre, parsed.year,
            parsed.duration, parsed.codec, parsed.container, parsed.sample_rate, parsed.bitrate,
            lyrics, lyrics_src, lrc_relpath, lrc_mtime_ms, lrc_size,
            null, new Date().toISOString(), 2
        );
        return stmtRow.get(relpath);
    }

    // 返回“库中最新的记录”；若文件已变化/未入库，则就地单文件自愈一次
    async function ensureFresh(rel) {
        let st;
        try { st = await fsp.stat(join(musicDir, rel)); } catch { return null; }
        const row = stmtRow.get(rel);
        if (row && row.mtime_ms === Math.round(st.mtimeMs) && row.size === st.size) return { row, st };
        const slash = rel.lastIndexOf('/');
        const folder = slash <= 0 ? '.' : rel.slice(0, slash);
        const filename = slash <= 0 ? rel : rel.slice(slash + 1);
        const newRow = await inspectAndStore(join(musicDir, rel), rel, folder, filename, st, new Map());
        return { row: newRow, st };
    }

    // ---------- 主扫描（增量，与 /api/refresh、定时任务共用）----------
    // 并发调用共享同一扫描 promise：/api/refresh?wait=1 等待当前扫描完成而非立即返回
    let syncPromise = null;
    let scanProgress = { phase: 'idle', done: 0, total: 0 };
    const setProgress = (phase, done = 0, total = 0) => { scanProgress = { phase, done, total }; };
    async function sync() {
        if (syncPromise) return syncPromise;
        syncing = true;
        syncPromise = runSync();
        try {
            return await syncPromise;
        } finally {
            syncing = false;
            syncPromise = null;
        }
    }
    async function runSync() {
        const t0 = Date.now();
        let added = 0, updated = 0, removed = 0, unchanged, backfilled = 0, lyricsUpdated = 0;
        try {
            // 1) 遍历磁盘
            const disk = [];
            async function walk(dir, folder) {
                let items;
                try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
                const dirs = [];
                for (const ent of items) {
                    if (ent.isDirectory()) {
                        dirs.push(ent);
                    } else if (ent.isFile() && exts.has(extname(ent.name).toLowerCase())) {
                        const abs = join(dir, ent.name);
                        try {
                            const st = await fsp.stat(abs);
                            disk.push({
                                folder: folder || '.',
                                filename: ent.name,
                                relpath: folder ? `${folder}/${ent.name}` : ent.name,
                                abs,
                                mtimeMs: Math.round(st.mtimeMs),
                                size: st.size
                            });
                        } catch { /* stat 失败则跳过该文件 */ }
                    }
                }
                for (const d of dirs) {
                    await walk(join(dir, d.name), folder ? `${folder}/${d.name}` : d.name);
                }
            }
            await walk(musicDir, '');

            // 2) 对比库中记录
            const existing = new Map(stmtLight.all().map(r => [r.relpath, r]));
            const diskSet = new Set(disk.map(d => d.relpath));
            const removedRows = [];
            for (const [rel, row] of existing) {
                if (!diskSet.has(rel)) removedRows.push(row);
            }

            // 3) 待处理：全量入库 = 新增 + mtime/size 变化；
            //    轻量回填 = 文件未变但 meta_rev < 2 的旧库行；
            //    歌词刷新 = 音频未变但同目录 LRC 新增 / 修改 / 删除（仅 UPDATE 歌词列）
            const toParse = [];
            const toBackfill = [];
            const toLyrics = [];
            const dirIndexCache = new Map();
            for (const d of disk) {
                const row = existing.get(d.relpath);
                if (!row || row.mtime_ms !== d.mtimeMs || row.size !== d.size) {
                    toParse.push(d);
                    storeLog.trace('扫描决策', { relpath: d.relpath, kind: row ? 'full(变更)' : 'full(新增)' });
                } else if ((row.meta_rev ?? 0) < 2) {
                    toBackfill.push(d);
                    storeLog.trace('扫描决策', { relpath: d.relpath, kind: 'backfill' });
                } else {
                    const dirAbs = d.folder === '.' ? musicDir : join(musicDir, d.folder);
                    const dirInfo = await getDirIndex(dirAbs, dirIndexCache);
                    const lrcName = findLrcInIndex(dirInfo, d.filename);
                    const lrc = lrcName ? dirInfo.lrcs.find(l => l.name === lrcName) : null;
                    const lrcRel = lrc ? (d.folder === '.' ? lrc.name : `${d.folder}/${lrc.name}`) : null;
                    const same = row.lyrics_src === 'lrc' && lrc && row.lrc_relpath === lrcRel &&
                        row.lrc_mtime_ms === lrc.mtimeMs && row.lrc_size === lrc.size && !!row.lyrics;
                    const noLrcExpected = !lrc && row.lyrics_src !== 'lrc';
                    const embeddedKeep = row.lyrics_src === 'embedded' && !!row.lyrics;
                    if (!same && !noLrcExpected && !embeddedKeep) {
                        toLyrics.push(d);
                        storeLog.trace('扫描决策', { relpath: d.relpath, kind: 'lyrics' });
                    }
                }
            }
            unchanged = disk.length - toParse.length - toBackfill.length - toLyrics.length;

            // 4) 并发处理：全量入库 / 轻量回填 / 歌词刷新共用同一组 worker
            const tasks = [
                ...toParse.map(d => ({ d, kind: 'full' })),
                ...toBackfill.map(d => ({ d, kind: 'backfill' })),
                ...toLyrics.map(d => ({ d, kind: 'lyrics' }))
            ];
            let cursor = 0;
            setProgress('parse', 0, tasks.length);
            const worker = async () => {
                while (cursor < tasks.length) {
                    const { d, kind } = tasks[cursor++];
                    setProgress('parse', cursor, tasks.length);
                    try {
                        if (kind === 'full') {
                            await inspectAndStore(d.abs, d.relpath, d.folder, d.filename,
                                { mtimeMs: d.mtimeMs, size: d.size }, dirIndexCache);
                            if (existing.has(d.relpath)) updated++; else added++;
                        } else if (kind === 'lyrics') {
                            const row = stmtRow.get(d.relpath);
                            if (row && await resolveLyricsForSong(d.relpath, d.folder, d.filename, row, dirIndexCache)) {
                                lyricsUpdated++;
                            }
                        } else {
                            const parsed = await parseTrack(d.abs);
                            if (!parsed.failed) {
                                stmtBackfill.run(
                                    parsed.artist, parsed.title, parsed.album, parsed.track_no,
                                    parsed.genre, parsed.year, parsed.duration, parsed.codec,
                                    parsed.container, parsed.sample_rate, parsed.bitrate,
                                    new Date().toISOString(), d.relpath
                                );
                                backfilled++;
                            }
                        }
                    } catch (err) {
                        storeLog.error('扫描任务处理失败', { relpath: d.relpath, kind }, err);
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(PARSE_CONCURRENCY, tasks.length || 1) }, worker));

            // 5) 删除消失的文件记录，并清理其封面缓存
            setProgress('cleanup', 0, removedRows.length);
            db.exec('BEGIN');
            try {
                for (const row of removedRows) {
                    stmtDel.run(row.relpath);
                    removed++;
                }
                db.exec('COMMIT');
            } catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }

            // 6) 清理孤儿封面缓存（内容寻址，当前库中不存在的文件删除）
            try {
                const validSha = new Set();
                const rows = db.prepare('SELECT sha256 FROM songs WHERE sha256 IS NOT NULL').all();
                for (const r of rows) validSha.add(r.sha256);
                for (const name of await fsp.readdir(coverDir)) {
                    if (!validSha.has(name)) {
                        try { await fsp.unlink(join(coverDir, name)); } catch { /* 忽略清理失败 */ }
                    }
                }
            } catch { /* 封面目录不存在或读取失败时跳过清理 */ }

            db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            return {
                total: disk.length, added, updated, removed, unchanged, backfilled, lyricsUpdated,
                ms: Date.now() - t0
            };
        } catch (err) {
            storeLog.error('同步失败', { phase: scanProgress.phase, done: scanProgress.done, total: scanProgress.total }, err);
            return { error: err.message };
        } finally {
            setProgress('idle');
        }
    }

    // ---------- 对外 API ----------
    return {
        dbFile,
        isSyncing: () => syncing,
        getProgress: () => ({ scanning: syncing, ...scanProgress }),
        sync,

        // /api/songs 数据：{ folder: [文件名...] }，纯库读
        getSongsMap() {
            const map = {};
            for (const r of stmtFolder.all()) {
                (map[r.folder] ??= []).push(r.filename);
            }
            return map;
        },

        // /api/library —— 全库轻量元数据（不含歌词），供歌手/专辑浏览、重复检测、音质徽标
        getLibrary() {
            return db.prepare(`SELECT relpath, folder, filename, sha256,
                artist, title, album, track_no, genre, year,
                duration, codec, container, sample_rate, bitrate, size, parsed_at
                FROM songs ORDER BY folder, filename`).all();
        },

        // /api/meta —— 库读（含内容 SHA-256，供下载校验 / sha 分享链接使用）
        async getMeta(rel) {
            const fresh = await ensureFresh(rel);
            if (!fresh) return { artist: null, title: null, duration: null, codec: null, container: null, sample_rate: null, bitrate: null, filename: null, sha256: null };
            const row = fresh.row;
            return {
                artist: row.artist ?? null,
                title: row.title ?? null,
                duration: row.duration ?? null,
                codec: row.codec ?? null,
                container: row.container ?? null,
                sample_rate: row.sample_rate ?? null,
                bitrate: row.bitrate ?? null,
                filename: row.filename,
                sha256: row.sha256 ?? null
            };
        },

        // 按内容 SHA-256 反查歌曲（sha 分享链接打开时用于定位歌曲；
        // 相同内容的多份文件取排序后的第一份）
        lookupBySha(sha) {
            if (!sha || typeof sha !== 'string') return null;
            const row = db.prepare(
                'SELECT relpath, folder, filename, sha256, artist, title, duration FROM songs WHERE sha256 = ? ORDER BY folder, filename LIMIT 1'
            ).get(sha);
            return row || null;
        },

        // /api/lyrics —— 纯库读；LRC 新增/修改/删除时自愈回写，不依赖定时扫描
        async getLyrics(rel) {
            const fresh = await ensureFresh(rel);
            if (!fresh) return null;
            let row = fresh.row;
            if (row.lyrics_src === 'embedded' && row.lyrics) return row.lyrics;
            if (row.lyrics_src === 'lrc' && row.lrc_relpath) {
                const lrcPath = join(musicDir, row.lrc_relpath);
                let lst = null;
                try { lst = await fsp.stat(lrcPath); } catch { /* 文件已删除 */ }
                if (!lst || !lst.isFile()) {
                    stmtClearLyrics.run(rel);
                    row = stmtRow.get(rel);
                } else if (Math.round(lst.mtimeMs) !== row.lrc_mtime_ms || lst.size !== row.lrc_size) {
                    if (lst.size <= MAX_LRC_SIZE) {
                        try {
                            const text = await readLrcText(lrcPath);
                            stmtSetLyrics.run(text, 'lrc', row.lrc_relpath, Math.round(lst.mtimeMs), lst.size, rel);
                            row = stmtRow.get(rel);
                        } catch { /* 沿用库中歌词 */ }
                    }
                }
            } else if (!row.lyrics) {
                // 库中尚无歌词：现场在磁盘查找同名 LRC 并回写
                await resolveLyricsForSong(rel, row.folder, row.filename, row, new Map());
                row = stmtRow.get(rel);
            }
            return row.lyrics || null;
        },

        // /api/cover —— 读内容寻址缓存文件；首次才解析音频并落盘
        async getCover(rel) {
            const fresh = await ensureFresh(rel);
            if (!fresh) return null;
            const row = fresh.row;
            const cacheFile = row.sha256 ? join(coverDir, row.sha256) : null;

            if (cacheFile && row.cover_mime && row.cover_mime !== '') {
                try {
                    const st = await fsp.stat(cacheFile);
                    if (st.isFile() && st.size > 0) {
                        return { file: cacheFile, mime: row.cover_mime, size: st.size };
                    }
                } catch { /* 封面缓存缺失/损坏则重新解析 */ }
            }
            // 已确认无封面且文件未变 → 直接短路，避免反复解析
            if (row.cover_mime === '') return null;

            try {
                const md = await parseFile(join(musicDir, rel), { skipCovers: false });
                const pic = md.common.picture?.[0];
                if (!pic || !pic.data || pic.data.length === 0) {
                    if (cacheFile) stmtSetCover.run('', rel);
                    return null;
                }
                const mime = pic.format || 'image/jpeg';
                if (!cacheFile) return null; // sha 不可用则无法落盘（正常不会发生）
                await fsp.mkdir(coverDir, { recursive: true });
                await fsp.writeFile(cacheFile, pic.data);
                stmtSetCover.run(mime, rel);
                return { file: cacheFile, mime, size: pic.data.length };
            } catch (err) {
                storeLog.warn('封面解析失败', { rel }, err);
                if (cacheFile) stmtSetCover.run('', rel);
                return null;
            }
        },

        count() {
            return Number(db.prepare('SELECT COUNT(*) AS c FROM songs').get().c);
        }
    };
}
