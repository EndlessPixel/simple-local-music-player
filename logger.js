// ========== 结构化日志模块（统一格式 / 级别分流 / 双输出，零外部依赖）==========
//
// 控制台格式（TTY 自动彩色，重定向自动去色，NO_COLOR=1 可强制关闭）：
//   [12-31 15:28:58.123] INFO  [http] 请求完成 ip=127.0.0.1 reqId=a3f2c1 method=POST path=/api/refresh status=202 ms=46
//   [12-31 15:29:01.234] ERROR [scan] 同步异常 msg=...（堆栈缩进展示）
//
// 文件格式：data/logs/app-YYYY-MM-DD.log，每行一个 JSON 对象（NDJSON），便于检索与采集：
//   {"ts":"2026-12-31T07:28:58.123Z","level":"info","module":"http","msg":"请求完成",
//    "reqId":"a3f2c1","ip":"127.0.0.1","method":"POST","path":"/api/refresh","status":202,"ms":46}
//   错误记录额外携带 err: { name, message, stack }
//
// 级别：trace < debug < info < warn < error，环境变量 LOG_LEVEL 控制（默认 info）。
// 分流：info 及以下 → stdout；warn/error → stderr；两类同时写入文件。
// 性能：低于当前级别的日志在格式化前直接返回（默认配置下 trace/debug 零成本）；
//       文件写入使用常驻 WriteStream 追加，按日期自动切换文件。
import { createWriteStream, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const LEVELS = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 };
const LEVEL_COLOR = { trace: '\x1b[90m', debug: '\x1b[36m', info: '\x1b[32m', warn: '\x1b[33m', error: '\x1b[31m\x1b[1m' };
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const RESET = '\x1b[0m';

const rootDir = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = process.env.LOG_DIR || join(rootDir, 'data', 'logs');
const envLevel = (process.env.LOG_LEVEL || 'info').toLowerCase();
const minLevel = LEVELS[envLevel] ?? LEVELS.info;
const colorEnabled = Boolean(process.stdout.isTTY) && process.env.NO_COLOR !== '1';

try {
    mkdirSync(LOG_DIR, { recursive: true });
} catch { /* 目录创建失败时仅丢失文件输出，控制台不受影响 */ }

const pad2 = n => String(n).padStart(2, '0');
function localDate(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function localTime(d) {
    return `${localDate(d).slice(5)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

let stream = null;
let streamDate = null;
function getFileStream() {
    const d = localDate(new Date());
    if (streamDate !== d || !stream) {
        try { stream?.end(); } catch { /* 忽略旧流关闭失败 */ }
        streamDate = d;
        stream = createWriteStream(join(LOG_DIR, `app-${d}.log`), { flags: 'a' });
        stream.on('error', () => { /* 写文件失败静默，不影响服务 */ });
    }
    return stream;
}

// 字段紧凑渲染：key=value 空格分隔；短字符串不加引号；嵌套对象 JSON 化
function renderValue(v) {
    if (v === null || v === undefined) return '-';
    if (typeof v === 'string') return v.length <= 64 ? v : JSON.stringify(v.slice(0, 64) + '…');
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    try { return JSON.stringify(v); } catch { return String(v); }
}
function renderFields(fields) {
    const keys = Object.keys(fields || {});
    if (!keys.length) return '';
    return keys.map(k => `${k}=${renderValue(fields[k])}`).join(' ');
}
function colorize(text, code) {
    return colorEnabled ? code + text + RESET : text;
}

function write(level, module, msg, fields, err) {
    if (LEVELS[level] < minLevel) return;
    const now = new Date();

    // 控制台（人类可读）
    const stream = LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout;
    const parts = [
        colorize(`[${localTime(now)}]`, DIM),
        colorize(level.toUpperCase().padEnd(5), LEVEL_COLOR[level]),
        colorize(`[${module}]`, CYAN),
        msg
    ];
    const rendered = renderFields(fields);
    if (rendered) parts.push(colorize(rendered, DIM));
    if (err?.stack) {
        parts.push('\n' + err.stack.split('\n').map(line => '    ' + line).join('\n'));
    } else if (err) {
        parts.push('\n' + `    ${err.name || 'Error'}: ${err.message ?? err}`);
    }
    stream.write(parts.join(' ') + '\n');

    // 文件（NDJSON，结构化完整字段）
    try {
        const record = { ts: now.toISOString(), level, module, msg, ...(fields || {}) };
        if (err) {
            record.err = err instanceof Error
                ? { name: err.name, message: err.message, stack: err.stack }
                : { name: 'Error', message: String(err) };
        }
        getFileStream().write(JSON.stringify(record) + '\n');
    } catch { /* 文件日志失败静默 */ }
}

// 创建带模块标识的日志器：log.info('消息', { key: value }); log.error('消息', { key: value }, err)
export function createLogger(module) {
    return {
        trace: (msg, fields) => write('trace', module, msg, fields),
        debug: (msg, fields) => write('debug', module, msg, fields),
        info: (msg, fields) => write('info', module, msg, fields),
        warn: (msg, fields, err) => write('warn', module, msg, fields, err),
        error: (msg, fields, err) => write('error', module, msg, fields, err)
    };
}

// 生成短请求 ID（6 位 base36，形如 a3f2c1），用于串联一次请求的相关日志
export function newRequestId() {
    return Math.random().toString(36).slice(2, 8);
}
