// tools/test_net.mjs - 离线自检脚本（零依赖，node tools/test_net.mjs）
// 覆盖：语音优先 ABR 决策、码率档位上限、二进制帧协议往返与旧格式兼容

import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// ---------- 1. net.js：ABR 决策 ----------
const netCode = fs.readFileSync(path.join(ROOT, 'net.js'), 'utf8');
const netSandbox = { console, module: { exports: {} } };
netSandbox.globalThis = netSandbox;
vm.createContext(netSandbox);
vm.runInContext(netCode, netSandbox);
const { decideTier, tierCapByBandwidth, VIDEO_TIERS, AUDIO_TIERS } = netSandbox.module.exports;

const baseInput = {
    now: 10000, audioLoss: 0, totalLoss: 0, rtt: 0.05,
    bandwidthLimited: false, actualRatio: 1, maxTier: 8
};

// 音频丢包 → 立即降档
let s = { tier: 4, upStreak: 0, lastChangeTs: 0 };
let r = decideTier({ ...baseInput, audioLoss: 0.05, totalLoss: 0.05 }, s);
assert.strictEqual(r.dir, 'down');
assert.strictEqual(r.tier, 3);
assert.ok(r.reason.includes('音频丢包'));

// RTT 过高 → 降档
s = { tier: 5, upStreak: 0, lastChangeTs: 0 };
r = decideTier({ ...baseInput, rtt: 0.6 }, s);
assert.strictEqual(r.dir, 'down');
assert.strictEqual(r.tier, 4);

// 带宽受限 → 降档
s = { tier: 2, upStreak: 0, lastChangeTs: 0 };
r = decideTier({ ...baseInput, bandwidthLimited: true }, s);
assert.strictEqual(r.dir, 'down');
assert.strictEqual(r.tier, 1);

// 实际码率低于目标 → 降档
s = { tier: 3, upStreak: 0, lastChangeTs: 0 };
r = decideTier({ ...baseInput, actualRatio: 0.5 }, s);
assert.strictEqual(r.dir, 'down');

// 3 秒冷却期内不重复降档
s = { tier: 4, upStreak: 0, lastChangeTs: 9000 };
r = decideTier({ ...baseInput, audioLoss: 0.2, totalLoss: 0.2 }, s);
assert.strictEqual(r.dir, 'hold');
assert.strictEqual(r.tier, 4);

// 升档需连续两次达标
s = { tier: 2, upStreak: 0, lastChangeTs: 0 };
r = decideTier({ ...baseInput, now: 20000 }, s);
assert.strictEqual(r.dir, 'hold');
r = decideTier({ ...baseInput, now: 22000 }, s);
assert.strictEqual(r.dir, 'up');
assert.strictEqual(r.tier, 3);

// 升档受 maxTier 约束
s = { tier: 7, upStreak: 0, lastChangeTs: 0 };
decideTier({ ...baseInput, now: 20000, maxTier: 7 }, s);
decideTier({ ...baseInput, now: 22000, maxTier: 7 }, s);
assert.strictEqual(s.tier, 7);

// 最低档不再下降（保留画面，不自动关闭视频）
s = { tier: 0, upStreak: 0, lastChangeTs: 0 };
r = decideTier({ ...baseInput, audioLoss: 0.5, totalLoss: 0.5, rtt: 1, bandwidthLimited: true, actualRatio: 0.1 }, s);
assert.strictEqual(r.tier, 0);

// 档位上限计算
// 无 availableOutgoingBitrate（WebKit/Gecko 常缺）时必须封顶，不能盲开最高档
const UNKNOWN_BANDWIDTH_TIER_CAP = 5;
assert.strictEqual(tierCapByBandwidth(null, 2000000), UNKNOWN_BANDWIDTH_TIER_CAP);
assert.strictEqual(tierCapByBandwidth(20000000, 2500000), VIDEO_TIERS.length - 1);
assert.ok(tierCapByBandwidth(300000, 2500000) <= 3);
// 蜂窝/省流量上限必须在所有路径生效，不能只作用于初始档位
assert.strictEqual(tierCapByBandwidth(null, 2000000, { cellular: true }), 3);
assert.strictEqual(tierCapByBandwidth(20000000, 2500000, { dataSaver: true }), 3);
assert.strictEqual(tierCapByBandwidth(null, 2000000, { saveData: true }), 3);
assert.strictEqual(tierCapByBandwidth(null, 2000000, { cellular: false, dataSaver: false }), UNKNOWN_BANDWIDTH_TIER_CAP);
assert.strictEqual(VIDEO_TIERS[0].bitrate, 60000);
assert.ok(VIDEO_TIERS.every(t => t.scale >= 1 && t.fps >= 10));
assert.ok(AUDIO_TIERS.includes(48000));
console.log('✓ ABR 决策与档位上限');

// ---------- 2. index.html：二进制帧协议 ----------
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function grab(name) {
    let start = html.indexOf(`function ${name}(`);
    if (start < 0) throw new Error('未找到函数: ' + name);
    if (html.slice(start - 6, start) === 'async ') start -= 6;
    let i = html.indexOf('{', start), depth = 0;
    for (; i < html.length; i++) {
        if (html[i] === '{') depth++;
        else if (html[i] === '}') { depth--; if (depth === 0) { i++; break; } }
    }
    return html.slice(start, i);
}

const crcTableSrc = html.slice(
    html.indexOf('const crc32Table = new Uint32Array(256);'),
    html.indexOf('function crc32(buf)')
);
const harness = [
    crcTableSrc,
    grab('crc32'),
    'const FRAME_MAGIC = 0x50325046;',
    'const FRAME_TYPE_FILE = 1;',
    'const FRAME_TYPE_VOICE = 2;',
    'const FRAME_HEADER = 16;',
    'const FRAME_FLAG_TRANSFER = 0x80;',
    'let _frameTransferId = 0;',
    grab('buildFrame'),
    grab('buildChunkPacket'),
    grab('buildVoiceFrame'),
    grab('parseFrame'),
    grab('toArrayBuffer'),
    'globalThis.__t = { buildFrame, buildChunkPacket, buildVoiceFrame, parseFrame, toArrayBuffer, crc32, setTransferId(id) { _frameTransferId = id; } };'
].join('\n');
const frameSandbox = { console, Uint8Array, ArrayBuffer, DataView, Math, JSON };
frameSandbox.globalThis = frameSandbox;
vm.createContext(frameSandbox);
vm.runInContext(harness, frameSandbox);
const T = frameSandbox.__t;

const payload = new Uint8Array([1, 2, 3, 4, 5, 250, 251]);
const parsed = T.parseFrame(T.buildChunkPacket(42, payload));
assert.strictEqual(parsed.type, 1);
assert.strictEqual(parsed.seq, 42);
assert.strictEqual(parsed.crc, T.crc32(payload));
assert.deepStrictEqual([...parsed.data], [...payload]);
assert.strictEqual(parsed.legacy, false);

const voice = T.parseFrame(T.buildVoiceFrame(7.6, payload));
assert.strictEqual(voice.type, 2);
assert.strictEqual(voice.duration, 8);
assert.deepStrictEqual([...voice.data], [...payload]);

// 旧协议 [4B seq][4B crc][data] 兼容
const legacyBuf = new ArrayBuffer(8 + payload.length);
const lv = new DataView(legacyBuf);
lv.setUint32(0, 7, false);
lv.setUint32(4, T.crc32(payload), false);
new Uint8Array(legacyBuf, 8).set(payload);
const legacy = T.parseFrame(legacyBuf);
assert.strictEqual(legacy.type, 1);
assert.strictEqual(legacy.seq, 7);
assert.strictEqual(legacy.legacy, true);
assert.deepStrictEqual([...legacy.data], [...payload]);

// 视图裁剪
const view = new Uint8Array([9, 8, 7, 6, 5]).subarray(1, 4);
assert.deepStrictEqual([...new Uint8Array(T.toArrayBuffer(view))], [8, 7, 6]);
console.log('✓ 二进制帧协议往返 / 旧格式兼容');

// ---- 文件传输：缺口检测与重传计数（防止分片 0 重传风暴） ----
const transferSetup = `
const MAX_CHUNK_RETRIES = 10;
const MAX_NACK_SEQS = 32;
const ACK_FEEDBACK_MS = 60;
const ACK_PROBE_INTERVAL = 2000;
const MAX_QUICK_ACK_CHUNKS = 16;
const CHECKPOINT_BYTES = 16 * 1024 * 1024;
let _checkpointing = false;
let _lastCheckpointBytes = 0;
let _partialMapPending = [];
function _checkpointStream() { return Promise.resolve(false); }
function _flushMapPendingChunks() { _partialMapPending = []; return Promise.resolve(); }
function _persistPartial() { return Promise.resolve(); }
const MIN_WINDOW = 16;
const MAX_WINDOW = 64;
let CHUNK_SIZE = 16000;
let sendWindow = new Map();
let sendTimeMap = new Map();
let fileTransferState = {
    sending: true, receiving: true, receivedChunks: new Map(),
    _lastCumulAck: -1, _lastSentAck: -1, _lastChunkSeq: -1, _lastFeedbackAt: 0, _maxSeenSeq: -1,
    _chunkSize: 16000, _transferId: 0, _nackAt: 0, _nextStreamSeq: 0,
    _lastAckAdvanceAt: 0,
    receivedCount: 0, receivedSize: 0,
    useStream: false, useAndroidStream: false, writable: null, _opfsName: null,
    _writeChain: null, _pendingWrites: 0, _writeFailed: false, _writtenSize: 0,
    fileInfo: { chunks: 20 }
};
let conn = { open: true, send(m) { globalThis.__sent.push(typeof m === 'string' ? JSON.parse(m) : m); } };
let ctrlConn = null;
function _sendCtrl(obj) { conn.send(JSON.stringify(obj)); return true; }
let isConnected = true;
let isInCall = false;
let _rto = 1200;
let _transferRtt = 0;
let _rttCur = 0.08;
let _transferAckRate = 0;
let windowSize = 16;
let _rejectSend = null;
let _activeTransfer = null;
let _pendingChunks = [];
let _windowWaiters = [];
let _lastAckedSeq = -1;
let _lastAckedSeqForDup = -1;
let _dupAckCount = 0;
let _fastRetransmitThreshold = 3;
let sentAckSize = 0;
let _frameTransferId = 1;
let _bwEstimate = 0;
let _bwSamples = [];
let _rttMin = 0;
let _packetLossRate = 0;
let _lostSeqs = new Set();
let _lastDataActivity = 0;
let _ackWindowStart = 0;
let _ackWindowBytes = 0;
let _peerDone = false;
let _rateEma = 0;
let _bestRateSample = 0;
let _windowRamp = MIN_WINDOW;
const GAP_REPORT_MIN_MS = 150;
const MAX_SACK_SEQS = 256;
const MAX_SACK_RUNS = 512;
const BW_SAMPLE_WINDOW = 10;
function addLog() {}
function buildChunkPacket(seq, data) { return { seq, data }; }
function updateReceiveProgress() {}
function showReceivingFile() {}
let _partialReceive = null;
let lastUIUpdate = 0;
const UI_UPDATE_INTERVAL = 100;
const MAX_PARTIAL_CHUNKS = 2048;
const MAX_PENDING_WRITES = 64;
const _fileIdSalts = new WeakMap();
const FRAME_FLAG_TRANSFER = 0x80;
function sanitizeName(n) { return n; }
function uint8ArrayToBase64() { return ''; }
function _abortReceive() {
    fileTransferState.receiving = false;
    fileTransferState._writeChain = null;
    fileTransferState._pendingWrites = 0;
    fileTransferState._writeFailed = false;
}
function _cleanupTransferTimers() {
    for (const entry of sendWindow.values()) {
        clearTimeout(entry.timer);
        clearTimeout(entry.resendTimer);
    }
    sendTimeMap.clear();
    wakeWindowWaiters();
}
function _cleanupSendState(notifyPeer = true, reason = '清理传输资源', code = 'FAILED') {
    if (fileTransferState.sending) {
        fileTransferState.sending = false;
        _cleanupTransferTimers();
        sendWindow.clear();
        _pendingChunks = [];
        _activeTransfer = null;
        if (_rejectSend) { _rejectSend(new Error(reason)); _rejectSend = null; }
    }
    if (fileTransferState.receiving) {
        fileTransferState.receiving = false;
        if (fileTransferState._feedbackTimer) {
            clearInterval(fileTransferState._feedbackTimer);
            fileTransferState._feedbackTimer = null;
        }
        if (fileTransferState._flushTimer) {
            clearInterval(fileTransferState._flushTimer);
            fileTransferState._flushTimer = null;
        }
        if (fileTransferState._tempFiles && fileTransferState._tempFiles.length > 0) {
            fileTransferState._tempFiles = null;
        }
        if (fileTransferState.useStream && fileTransferState.writable) {
            fileTransferState.writable = null;
        }
        fileTransferState.useStream = false;
        fileTransferState.useAndroidStream = false;
        fileTransferState._opfsHandle = null;
        fileTransferState._opfsName = null;
        fileTransferState._writeChain = null;
        fileTransferState._pendingWrites = 0;
        fileTransferState._writeFailed = false;
        fileTransferState._writtenSize = 0;
        fileTransferState._lastFlushedSeq = null;
        fileTransferState.receivedChunks = null;
        fileTransferState.receivedCount = 0;
        fileTransferState.receivedSize = 0;
    }
    _bwEstimate = 0;
    _bwSamples = [];
    _rttMin = 0;
    _packetLossRate = 0;
    _dupAckCount = 0;
    _lastAckedSeqForDup = -1;
}
`;
const transferFns = [
    '_acceptTransferMsg', '_collectMissingSeqs', '_sendChunkFeedback', '_sendFeedback', 'wakeWindowWaiters', 'waitForWindowSlot',
    '_sendChunkWithData', '_sendChunkNow', '_cleanupTransferTimers', '_failTransfer',
    'tryResendChunk', 'requestResend', 'isBackpressured', 'updateTransferWindow', 'adjustChunkSize',
    '_queueWrite', '_writeChunkData', '_queueChunkWrite', '_flushPendingWrites',
    'handleFileChunk', 'fileIdOf', 'computeFileId', '_feedbackIntervalMs', '_adaptWindowByRate', '_handleAckBatch', '_resendThrottle', '_alignChunks', '_promoteAfterDrain', '_sackToRuns'
].map(grab);
const transferHarness = [
    crcTableSrc,
    grab('crc32'),
    transferSetup,
    ...transferFns,
    `globalThis.__x = {
    sendWindow, fileTransferState, conn, _collectMissingSeqs, _sendChunkFeedback,
    _acceptTransferMsg, _handleAckBatch, _feedbackIntervalMs, _adaptWindowByRate, _alignChunks, _promoteAfterDrain, _sackToRuns,
    tryResendChunk, requestResend, handleFileChunk, crc32, fileIdOf, computeFileId,
    _failTransfer, _flushPendingWrites, updateTransferWindow,
    get windowSize() { return windowSize; },
    get _rto() { return _rto; },
    get _bwEstimate() { return _bwEstimate; },
    set _bwEstimate(v) { _bwEstimate = v; },
    get _rttMin() { return _rttMin; },
    set _rttMin(v) { _rttMin = v; },
    get _rttCur() { return _rttCur; },
    set _rttCur(v) { _rttCur = v; },
    get _packetLossRate() { return _packetLossRate; },
    set _packetLossRate(v) { _packetLossRate = v; },
    get _lostSeqs() { return _lostSeqs; },
    set _lostSeqs(v) { _lostSeqs = v; },
    get _lastDataActivity() { return _lastDataActivity; },
    set _lastDataActivity(v) { _lastDataActivity = v; },
    get _windowRamp() { return _windowRamp; },
    set _windowRamp(v) { _windowRamp = v; },
    get _rateEma() { return _rateEma; },
    set _rateEma(v) { _rateEma = v; },
    get _bestRateSample() { return _bestRateSample; },
    set _bestRateSample(v) { _bestRateSample = v; },
    get _transferRtt() { return _transferRtt; },
    set _transferRtt(v) { _transferRtt = v; },
    get _activeTransfer() { return _activeTransfer; },
    set _activeTransfer(v) { _activeTransfer = v; },
    get CHUNK_SIZE() { return CHUNK_SIZE; },
    get silentRetries() { return sendWindow.get(0)?.silentRetries; },
        get acks() { return globalThis.__sent.filter(m => m.type === 'chunk-ack-batch'); }
    };`
].join('\n');
const transferSandbox = {
    console, Uint8Array, ArrayBuffer, DataView, Math, JSON, Date, WeakMap,
    setTimeout: () => 1, clearTimeout: () => {},
    setInterval: () => 1, clearInterval: () => {},
    window: {}, __sent: []
};
transferSandbox.globalThis = transferSandbox;
vm.createContext(transferSandbox);
vm.runInContext(transferHarness, transferSandbox);
const X = transferSandbox.__x;

// 首片丢失：后续分片到达时，反馈必须明确指出缺口 0
for (let i = 1; i <= 15; i++) X.fileTransferState.receivedChunks.set(i, new Uint8Array([i]));
X.fileTransferState._maxSeenSeq = 15;
assert.deepStrictEqual([...X._collectMissingSeqs(32)], [0]);
X.fileTransferState._gapSeen.set(0, Date.now() - 200); // 缺口已持续存在，反馈应点名
X._sendChunkFeedback(true);
const ack = X.acks[X.acks.length - 1];
assert.strictEqual(ack.lastSeq, -1);
assert.deepStrictEqual([...ack.missing], [0]);

// 乱序空洞：累计已到 5，收到 7、9 → 缺口为 6、8
X.fileTransferState.receivedChunks = new Map([[7, new Uint8Array([7])], [9, new Uint8Array([9])]]);
X.fileTransferState._lastCumulAck = 5;
X.fileTransferState._maxSeenSeq = 9;
assert.deepStrictEqual([...X._collectMissingSeqs(32)], [6, 8]);

// 缺口扫描必须只看累计确认点之后的有限窗口，避免大文件下 O(n log n)
X.fileTransferState._lastCumulAck = 100000;
X.fileTransferState._maxSeenSeq = 100500;
X.fileTransferState.receivedChunks = new Map();
for (let i = 100002; i <= 100500; i++) X.fileTransferState.receivedChunks.set(i, new Uint8Array([1]));
const windowed = X._collectMissingSeqs(32);
assert.strictEqual(windowed.length, 1, '只应报告最早的缺口');
assert.strictEqual(windowed[0], 100001, '最早的缺口必须被点名');

// NACK 洪泛不得累加失败计数，且同一分片只快速重传一次
X.sendWindow.set(0, { data: new Uint8Array([0]), silentRetries: 0, lastNackAt: 0, nackResends: 0, timer: null });
for (let i = 0; i < 20; i++) X.requestResend(0, 120);
assert.strictEqual(X.silentRetries, 0);
assert.strictEqual(transferSandbox.__sent.filter(m => m.seq === 0 || (m.missing && m.missing.includes(0))).length >= 1, true);

// 缺口补齐后累计 ACK 只前进 2 片也必须立刻确认，否则发送端会一直 RTO 到超限
X.fileTransferState.receivedChunks = new Map();
X.fileTransferState.fileInfo = { chunks: 200 };
X.fileTransferState._lastCumulAck = 131;
X.fileTransferState._lastSentAck = 129;
X.fileTransferState._lastFeedbackAt = 0;
transferSandbox.__sent.length = 0;
X._sendChunkFeedback(false);
const advanceAck = X.acks[X.acks.length - 1];
assert.ok(advanceAck, '累计 ACK 前进 2 片必须发送确认');
assert.strictEqual(advanceAck.lastSeq, 131);

// 末片 done ACK 丢失后必须能重复补发，否则发送端会永远停在 98%
X.fileTransferState.fileInfo = { chunks: 10 };
X.fileTransferState._lastCumulAck = 9;
X.fileTransferState._lastSentAck = 9;
X.fileTransferState._lastFeedbackAt = 0;
transferSandbox.__sent.length = 0;
X._sendChunkFeedback(true);
const doneAck = X.acks[X.acks.length - 1];
assert.ok(doneAck, '末片必须重新发送 ACK');
assert.strictEqual(doneAck.lastSeq, 9);
assert.strictEqual(doneAck.done, true, '末片 ACK 即使已发过一次也必须带 done:true');

// 收到 NACK 属于明确反馈，必须清零静默失败计数
X.sendWindow.set(0, { data: new Uint8Array([0]), silentRetries: 5, lastNackAt: 0, nackResends: 0, timer: null });
X.requestResend(0, 0);
assert.strictEqual(X.silentRetries, 0);

// 只有持续静默超时才计入失败次数，超过上限统一失败
X.sendWindow.set(0, { data: new Uint8Array([0]), silentRetries: 0, lastNackAt: 0, nackResends: 0, timer: null });
for (let i = 0; i < 10; i++) X.tryResendChunk(0);
assert.strictEqual(X.silentRetries, 10);
assert.strictEqual(X.fileTransferState.sending, true);
X.tryResendChunk(0);
assert.strictEqual(X.fileTransferState.sending, false);
assert.strictEqual(X.sendWindow.size, 0);

// 端到端：首片丢失 → 缺口反馈 → 发送端补发 → 累计 ACK 推进到最后一片
X.fileTransferState.sending = true;
X.fileTransferState.receiving = true;  // 前一个测试可能已设为 false
X.fileTransferState._writeFailed = false;
X.fileTransferState.receivedChunks = new Map();
X.fileTransferState._lastCumulAck = -1;
X.fileTransferState._maxSeenSeq = -1;
X.fileTransferState._lastSentAck = -1;
X.fileTransferState._lastFeedbackAt = 0;
X.fileTransferState._nackAt = 0;
X.fileTransferState._lastAckAdvanceAt = 0;
X.fileTransferState.receivedCount = 0;
X.fileTransferState.receivedSize = 0;
X.fileTransferState.fileInfo = { chunks: 5 };
transferSandbox.__sent.length = 0;
for (let i = 1; i < 5; i++) {
    const data = new Uint8Array([i]);
    X.handleFileChunk({ seq: i, crc: X.crc32(data), data });
}
const nack = transferSandbox.__sent.find(m => m.type === 'chunk-nack');
assert.strictEqual(nack?.seq, 0);
const gapAck = X.acks.find(m => m.lastSeq === -1);
assert.deepStrictEqual([...gapAck.missing], [0]);

transferSandbox.__sent.length = 0;
X.sendWindow.set(0, { data: new Uint8Array([0]), silentRetries: 0, lastNackAt: 0, nackResends: 0, timer: null });
X.requestResend(0, 0);
const resentFrame = transferSandbox.__sent.find(m => m.seq === 0 && m.data);
assert.ok(resentFrame, '发送端应立即补发分片 0');
X.handleFileChunk({ seq: 0, crc: X.crc32(resentFrame.data), data: resentFrame.data });
const finalAck = X.acks[X.acks.length - 1];
assert.strictEqual(finalAck.lastSeq, 4);
assert.strictEqual(finalAck.done, true);
assert.deepStrictEqual([...finalAck.missing], []);
console.log('✓ 文件传输缺口反馈 / 重传计数防风暴 / 首片丢失恢复');

// ---- SACK：乱序已收分片必须单独确认，发送端据此释放窗口槽位 ----
X.fileTransferState.receivedChunks = new Map([[3, new Uint8Array([3])], [4, new Uint8Array([4])]]);
X.fileTransferState._lastCumulAck = 1;
X.fileTransferState._maxSeenSeq = 4;
X.fileTransferState._lastSentAck = 1;
X.fileTransferState._lastFeedbackAt = 0;
X.fileTransferState._sackSet = new Set([3, 4]);
transferSandbox.__sent.length = 0;
X._sendChunkFeedback(true);
const sackAck = X.acks[X.acks.length - 1];
assert.ok(Array.isArray(sackAck.sack), 'ACK 必须携带 SACK 列表');
assert.deepStrictEqual([...sackAck.sack], [3, 4], 'SACK 必须点名乱序已收分片');

// 发送端收到 SACK 后释放对应窗口槽位（不必等累计 ACK，避免队头阻塞）
X.sendWindow.set(3, { data: new Uint8Array([3]), silentRetries: 0, timer: null });
X.sendWindow.set(4, { data: new Uint8Array([4]), silentRetries: 0, timer: null });
X.fileTransferState._lastAckedSeq = 1;
X._handleAckBatch({ type: 'chunk-ack-batch', lastSeq: 1, sack: [3, 4] });
assert.ok(!X.sendWindow.has(3) && !X.sendWindow.has(4), 'SACK 必须立即释放窗口槽位');

// ---- 反馈节奏自适应：RTT 越高，ACK 节流越短，避免窗口被抽干 ----
X._transferRtt = 0;
assert.strictEqual(X._feedbackIntervalMs(), 60, 'RTT 未知时退回默认节流');
X._transferRtt = 0.2;
assert.strictEqual(X._feedbackIntervalMs(), 50, 'RTT 200ms 时节流应取 RTT/4');
X._transferRtt = 0.01;
assert.strictEqual(X._feedbackIntervalMs(), 15, '低 RTT 时节流不得低于 15ms');

// ---- 窗口探测：速率突破历史最佳才放大；丢包偏高时禁止放大 ----
X._windowRamp = 16;
X._rateEma = 0;
X._bestRateSample = 0;
X._packetLossRate = 0;
X._adaptWindowByRate(1000);
assert.strictEqual(X._windowRamp, 16, '首个速率样本不得放大窗口');
X._bestRateSample = 1000;
X._rateEma = 1000;
X._adaptWindowByRate(1200);
assert.ok(X._windowRamp > 16, '速率突破历史最佳必须放大窗口继续探测');
const rampAfterGrowth = X._windowRamp;
X._packetLossRate = 0.2;
X._bestRateSample = 1000;
X._rateEma = 1000;
X._adaptWindowByRate(5000);
assert.strictEqual(X._windowRamp, rampAfterGrowth, '丢包率偏高时不得继续放大窗口');

// ---- 丢包统计去重：同一缺口重复上报只计一次 ----
X._lostSeqs = new Set();
X._packetLossRate = 0;
X.fileTransferState.sending = true;
X.sendWindow.set(7, { data: new Uint8Array([7]), silentRetries: 0, lastNackAt: 0, nackResends: 0, timer: null });
X._handleAckBatch({ type: 'chunk-ack-batch', lastSeq: 6, missing: [7] });
const lossAfterFirst = X._packetLossRate;
assert.ok(lossAfterFirst > 0, '首次缺口必须计入丢包率');
assert.ok(X._lostSeqs.has(7), '缺口序号必须登记，避免重复计数');
X._handleAckBatch({ type: 'chunk-ack-batch', lastSeq: 6, missing: [7] });
assert.ok(X._packetLossRate <= lossAfterFirst, '同一缺口重复上报不得放大丢包率');

console.log('✓ SACK 选择确认 / 反馈节奏自适应 / 窗口探测 / 丢包统计去重');

// ---- 分片边界必须恒为 seq*chunkSize：流式读取长度任意，错位会让续传产生永久字节空洞 ----
{
    const CS = 16000;
    const FILE = new Uint8Array(1176774); // 与线上案例一致：74 片，末片 8774
    for (let i = 0; i < FILE.length; i++) FILE[i] = i & 0xff;
    const reads = []; // 模拟任意长度的流式读取（含非 chunkSize 倍数的中间读取）
    let pos = 0;
    let seed = 42;
    while (pos < FILE.length) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        const n = Math.min(FILE.length - pos, 1 + (seed % 70000));
        reads.push(FILE.subarray(pos, pos + n));
        pos += n;
    }
    let carry = new Uint8Array(0);
    const parts = [];
    for (const raw of reads) {
        const r = X._alignChunks(carry, raw, CS);
        carry = r.carry;
        parts.push(...r.chunks);
    }
    if (carry.length) parts.push(carry); // 文件尾余量作为最后一片
    assert.strictEqual(parts.length, 74, `应切成 74 片，实际 ${parts.length}`);
    for (let i = 0; i < parts.length - 1; i++) {
        assert.strictEqual(parts[i].length, CS, `第 ${i} 片必须满片，实际 ${parts[i].length}`);
    }
    const joined = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let off = 0;
    for (const p of parts) { joined.set(p, off); off += p.length; }
    assert.strictEqual(joined.length, FILE.length, '拼接后总字节必须等于文件大小');
    assert.ok(joined.every((b, i) => b === FILE[i]), '拼接内容必须与原文件逐字节一致');
    // 边界断言：第 i 片必须恰好覆盖 [i*chunkSize, (i+1)*chunkSize)
    let expect = 0;
    for (const p of parts) {
        assert.strictEqual(p.length, Math.min(CS, FILE.length - expect), `片起始偏移 ${expect} 必须对齐`);
        expect += p.length;
    }
    console.log('✓ 分片边界恒对齐（任意长度流读取 / 续传重读不会产生字节空洞）');
}

// ---- 数据活性守卫：链路还在流动时，重传超限不得拆链（蜂窝切换误报的兜底） ----
{
    X.fileTransferState.sending = true;
    X.sendWindow.clear();
    X.sendWindow.set(3, { data: new Uint8Array([3]), silentRetries: 10, lastNackAt: 0, nackResends: 0, timer: null });
    X._lastDataActivity = Date.now(); // 数据刚到达 → 链路活着
    transferSandbox.__sent.length = 0;
    X.tryResendChunk(3);
    assert.strictEqual(X.fileTransferState.sending, true, '数据仍在流动时重传超限不得关闭连接');
    assert.strictEqual(X.sendWindow.has(3), true, '数据仍在流动时不得丢弃窗口条目');
    // 数据彻底停滞 → 才允许按断线处理（关闭连接、保留队列续传）
    X._lastDataActivity = Date.now() - 60000;
    X.sendWindow.set(3, { data: new Uint8Array([3]), silentRetries: 10, lastNackAt: 0, nackResends: 0, timer: null });
    X.tryResendChunk(3);
    assert.strictEqual(X.fileTransferState.sending, false, '数据停滞且重传超限必须按断线处理');
    console.log('✓ 数据活性守卫（链路流动不拆链 / 真停滞才断线续传）');
}

// ---- 写盘背压恢复：队列排空后必须补写缓存分片并推进累计 ACK（否则发送端永远收不到确认） ----
{
    X.fileTransferState.receiving = true;
    X.fileTransferState.useStream = true;
    X.fileTransferState.useAndroidStream = false;
    X.fileTransferState._writeFailed = false;
    X.fileTransferState._pendingWrites = 0;
    X.fileTransferState._writtenSize = 0;
    X.fileTransferState._writePosition = 0;
    X.fileTransferState.writable = { write() { return Promise.resolve(); } };
    // 背压现场：期望片 0 被缓存，1、2 乱序到达，累计 ACK 卡在 -1
    X.fileTransferState.receivedChunks = new Map([
        [0, new Uint8Array([0])], [1, new Uint8Array([1])], [2, new Uint8Array([2])]
    ]);
    X.fileTransferState._lastCumulAck = -1;
    X.fileTransferState._nextStreamSeq = 0;
    X.fileTransferState._sackSet = new Set([1, 2]);
    X.fileTransferState._lastSentAck = -1;
    X.fileTransferState._lastFeedbackAt = 0;
    X.fileTransferState._maxSeenSeq = 2;
    transferSandbox.__sent.length = 0;
    X._promoteAfterDrain();
    assert.strictEqual(X.fileTransferState._lastCumulAck, 2, '背压排空后累计 ACK 必须推进到 2');
    assert.strictEqual(X.fileTransferState.receivedChunks.size, 0, '缓存分片必须补写并清空');
    assert.strictEqual(X.fileTransferState._nextStreamSeq, 3, '写游标必须推进到 3');
    assert.strictEqual(X.fileTransferState._sackSet.size, 0, '已被累计确认覆盖的 SACK 必须清理');
    const promoteAck = X.acks[X.acks.length - 1];
    assert.ok(promoteAck && promoteAck.lastSeq === 2, '推进后必须立即把累计 ACK 告知发送端');
    // 队列满时不得推进（保持背压语义）
    X.fileTransferState._pendingWrites = 64;
    X.fileTransferState.receivedChunks = new Map([[3, new Uint8Array([3])]]);
    X.fileTransferState._nextStreamSeq = 3;
    X.fileTransferState._lastCumulAck = 2;
    X._promoteAfterDrain();
    assert.strictEqual(X.fileTransferState._lastCumulAck, 2, '队列满时不得推进累计 ACK');
    assert.strictEqual(X.fileTransferState.receivedChunks.has(3), true, '队列满时分片必须保留在缓存');
    console.log('✓ 写盘背压恢复（排空即补写推进 / 队列满保持背压）');
}

// ---- SACK 区间压缩：累计 ACK 卡住时也必须覆盖窗口内全部在途分片（平铺列表会饿死高序号） ----
{
    // 连续集合 → 单段
    const runs1 = JSON.parse(JSON.stringify(X._sackToRuns([0, 1, 2, 3], 512)));
    assert.deepStrictEqual(runs1, [[0, 3]], '连续集合应压缩为单段');
    // 碎片集合 → 多段
    const runs2 = JSON.parse(JSON.stringify(X._sackToRuns([0, 1, 5, 6, 7, 20], 512)));
    assert.deepStrictEqual(runs2, [[0, 1], [5, 7], [20, 20]], '碎片集合应压缩为多段');
    // 超限时保留覆盖最多的区间
    const many = [];
    for (let i = 0; i < 10; i++) many.push(i * 10); // 10 个孤立序号
    for (let i = 100; i <= 199; i++) many.push(i); // 1 个 100 长的连续段
    const capped = JSON.parse(JSON.stringify(X._sackToRuns(many.sort((a, b) => a - b), 3)));
    assert.strictEqual(capped.length, 3, '超限应截断到 maxRuns');
    assert.ok(capped.some(r => r[0] === 100 && r[1] === 199), '必须保留覆盖最多的区间');

    // 发送端：窗口里是高序号分片（累计 ACK 卡在 -1），区间列表必须能释放它们
    X.fileTransferState.sending = true;
    X.sendWindow.clear();
    for (let s2 = 300; s2 < 310; s2++) {
        X.sendWindow.set(s2, { data: new Uint8Array([s2]), silentRetries: 0, timer: null });
    }
    X._handleAckBatch({ type: 'chunk-ack-batch', lastSeq: -1, sackRuns: [[0, 299], [300, 309]] });
    assert.strictEqual(X.sendWindow.size, 0, '区间 SACK 必须释放窗口内全部在途分片（含高序号）');
    // 旧版平铺列表仍然兼容
    X.sendWindow.set(5, { data: new Uint8Array([5]), silentRetries: 0, timer: null });
    X._handleAckBatch({ type: 'chunk-ack-batch', lastSeq: -1, sack: [5] });
    assert.strictEqual(X.sendWindow.size, 0, '旧版平铺 SACK 必须继续可用');
    // 超大范围不得卡死（遍历窗口而非展开区间）
    X.sendWindow.set(7, { data: new Uint8Array([7]), silentRetries: 0, timer: null });
    const t0 = Date.now();
    X._handleAckBatch({ type: 'chunk-ack-batch', lastSeq: -1, sackRuns: [[0, 1000000000]] });
    assert.ok(Date.now() - t0 < 100, '超大 SACK 范围必须在 100ms 内处理完');
    assert.strictEqual(X.sendWindow.size, 0, '超大范围也必须正确释放窗口条目');
    console.log('✓ SACK 区间压缩（全覆盖 / 兼容旧版 / 超大范围不卡死）');
}

// ---- 可控定时器：重放真实 NACK 风暴 / 重复分片 / 落盘校验 ----
let clock = 0, timerId = 0;
const pendingTimers = new Map();
function advance(ms) {
    const until = clock + ms;
    for (;;) {
        let next = null;
        for (const [id, v] of pendingTimers) {
            if (v.at <= until && (!next || v.at < next.v.at)) next = { id, v };
        }
        if (!next) break;
        clock = next.v.at;
        pendingTimers.delete(next.id);
        next.v.fn();
    }
    clock = until;
}
const timedSandbox = {
    console, Uint8Array, ArrayBuffer, DataView, Math, JSON,
    Date: { now: () => clock },
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    setTimeout(fn, ms) { const id = ++timerId; pendingTimers.set(id, { at: clock + (ms || 0), fn }); return id; },
    clearTimeout(id) { pendingTimers.delete(id); },
    setInterval() { return ++timerId; }, clearInterval() {},
    window: {}, __sent: []
};
timedSandbox.globalThis = timedSandbox;
vm.createContext(timedSandbox);
vm.runInContext(transferHarness, timedSandbox);
const Y = timedSandbox.__x;

Y.sendWindow.set(74, { data: new Uint8Array([74]), silentRetries: 0, lastNackAt: 0, nackResends: 0, timer: null });
for (let i = 0; i < 20; i++) { Y.requestResend(74, 120); advance(120); }
assert.strictEqual(Y.sendWindow.get(74).silentRetries, 0, 'NACK 洪泛不得计入静默失败次数');
assert.strictEqual(Y.fileTransferState.sending, true, 'NACK 洪泛不得误判分片 74 重传超限');

Y.sendWindow.clear();
Y.fileTransferState.receiving = true;
Y.fileTransferState.fileInfo = { chunks: 3 };
Y.fileTransferState.receivedChunks = new Map([[1, new Uint8Array([9])]]);
Y.fileTransferState._lastCumulAck = 2;
Y.fileTransferState._lastSentAck = 2;
Y.fileTransferState._writeFailed = false;
timedSandbox.__sent.length = 0;
Y.handleFileChunk({ seq: 1, crc: Y.crc32(new Uint8Array([9])), data: new Uint8Array([9]) });
const forcedAck = timedSandbox.__sent.find(m => m.type === 'chunk-ack-batch');
assert.ok(forcedAck, '重复分片必须强制回 ACK，否则发送端会一直重传');
assert.strictEqual(forcedAck.lastSeq, 2);

Y.fileTransferState.useStream = true;
Y.fileTransferState.receivedChunks = new Map([[1, new Uint8Array([1, 2, 3])], [2, new Uint8Array([4, 5])]]);
Y.fileTransferState._lastCumulAck = 2;
Y.fileTransferState._nextStreamSeq = 1;
Y.fileTransferState._writtenSize = 0;
const written = [];
Y.fileTransferState.writable = { write(b) { written.push(b); return Promise.resolve(); } };
await Y._flushPendingWrites();
assert.strictEqual(written.length, 2, '已确认的缓存分片必须补写落盘');
assert.strictEqual(Y.fileTransferState._writtenSize, 5, '落盘字节按实际写入统计');
assert.strictEqual(Y.fileTransferState.receivedChunks.size, 0);

// 写盘队列满时不得永久丢片：队列释放后必须补写剩余分片
Y.fileTransferState.useStream = true;
Y.fileTransferState.receivedChunks = new Map([[1, new Uint8Array([7, 8])], [2, new Uint8Array([9])]]);
Y.fileTransferState._lastCumulAck = 2;
Y.fileTransferState._nextStreamSeq = 1;
Y.fileTransferState._writtenSize = 0;
Y.fileTransferState._writeFailed = false;
Y.fileTransferState._pendingWrites = 64;
Y.fileTransferState._writeChain = Promise.resolve().finally(() => { Y.fileTransferState._pendingWrites = 0; });
const writtenAfterDrain = [];
Y.fileTransferState.writable = { write(b) { writtenAfterDrain.push(b); return Promise.resolve(); } };
await Y._flushPendingWrites();
assert.strictEqual(writtenAfterDrain.length, 2, '写盘背压释放后应补齐剩余分片');
assert.strictEqual(Y.fileTransferState.receivedChunks.size, 0);

Y.fileTransferState.sending = true;
Y.sendWindow.set(0, { data: new Uint8Array([0]), silentRetries: 0, lastNackAt: 0, nackResends: 0, timer: null });
timedSandbox.__sent.length = 0;
Y._failTransfer('对方传输出错', null, false);
assert.strictEqual(Y.fileTransferState.sending, false, '收到 file-error 后发送端必须停止');
assert.strictEqual(timedSandbox.__sent.length, 0, '不应向已中止的接收端回传错误');
console.log('✓ 可控定时器回归：NACK 风暴不误判 / 重复分片强制 ACK / 落盘校验 / file-error 停止发送');

// CRC32 slicing-by-8 与经典逐字节算法结果一致
const refCrc = (buf) => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        table[i] = c >>> 0;
    }
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
};
for (const len of [0, 1, 7, 8, 9, 100, 16000]) {
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i++) buf[i] = (i * 37 + 11) & 0xFF;
    assert.strictEqual(T.crc32(buf), refCrc(buf), 'CRC32 length ' + len);
}
console.log('✓ CRC32 slicing-by-8 与逐字节算法一致');

// transferId 写在帧头 flags 中；接收端拒绝上一轮传输的在途分片
T.setTransferId(7);
const tagged = T.parseFrame(T.buildChunkPacket(3, payload));
assert.strictEqual(tagged.flags, 0x80 | 7);
T.setTransferId(0);
X.fileTransferState._transferId = 9;
X.fileTransferState.receivedChunks = new Map();
X.fileTransferState._lastCumulAck = -1;
X.fileTransferState.receivedCount = 0;
transferSandbox.__sent.length = 0;
X.handleFileChunk({ seq: 1, flags: 0x80 | 7, crc: X.crc32(payload), data: payload });
assert.strictEqual(X.fileTransferState.receivedCount, 0);
assert.strictEqual(transferSandbox.__sent.length, 0);

// fileId 必须区分分片大小，避免跨通话模式错误续传
const fakeFile = { name: 'a.bin', size: 1000, lastModified: 123 };
assert.notStrictEqual(X.fileIdOf(fakeFile, 16000), X.fileIdOf(fakeFile, 8000));
assert.strictEqual(X.fileIdOf(fakeFile, 16000), X.fileIdOf(fakeFile, 16000));
assert.notStrictEqual(X.fileIdOf(fakeFile, 16000), X.fileIdOf({ ...fakeFile }, 16000), '同元数据不同文件不得共用续传点');

// 稳定内容指纹：同一内容重复计算一致（可跨刷新续传），内容变化必须不同
if (typeof File !== 'undefined') {
    const mk = fill => new File([new Uint8Array(200000).fill(fill)], 'stable.bin', { lastModified: 123, type: 'application/octet-stream' });
    const idA = await X.computeFileId(mk(7), 16000);
    const idB = await X.computeFileId(mk(7), 16000);
    const idC = await X.computeFileId(mk(8), 16000);
    assert.strictEqual(idA, idB, '同一文件重复计算必须稳定');
    assert.notStrictEqual(idA, idC, '内容变化必须产生不同指纹');
    assert.notStrictEqual(idA, await X.computeFileId(mk(7), 8000), '分片大小不同必须不同指纹');
}

// 控制消息按 transferId 隔离：接收端 ack 携带发送端 ID，反之亦然
X.fileTransferState._transferId = 7;
assert.strictEqual(X._acceptTransferMsg({ type: 'file-end', transferId: 7 }), true);
assert.strictEqual(X._acceptTransferMsg({ type: 'file-end', transferId: 6 }), false);
assert.strictEqual(X._acceptTransferMsg({ type: 'chunk-ack-batch', transferId: 1 }), true);
assert.strictEqual(X._acceptTransferMsg({ type: 'chunk-ack-batch', transferId: 7 }), false);
assert.strictEqual(X._acceptTransferMsg({ type: 'file-end' }), true, '旧版无 transferId 需兼容');

// Map 降级模式必须保留全部分片，不能触发仅用于流式模式的缓存上限
X.fileTransferState.receiving = true;
X.fileTransferState.useStream = false;
X.fileTransferState.useAndroidStream = false;
X.fileTransferState.fileInfo = { chunks: 3000 };
X.fileTransferState.receivedChunks = new Map();
X.fileTransferState._lastCumulAck = -1;
X.fileTransferState._writeFailed = false;
for (let i = 0; i < 2048; i++) X.fileTransferState.receivedChunks.set(i, new Uint8Array([0]));
const lateData = new Uint8Array([42]);
X.handleFileChunk({ seq: 2999, crc: X.crc32(lateData), data: lateData });
assert.strictEqual(X.fileTransferState.receivedChunks.has(2999), true, 'Map 降级模式不得丢弃超限分片');

// 背压期间 NACK 不得立即重传，避免重传风暴
X.conn.dataChannel = { bufferedAmount: 5 * 1024 * 1024 };
X.sendWindow.set(5, { data: new Uint8Array([5]), silentRetries: 3, lastNackAt: 0, nackResends: 0, timer: null });
transferSandbox.__sent.length = 0;
X.requestResend(5, 0);
assert.strictEqual(transferSandbox.__sent.length, 0, '背压期间应排队而非立即重传');
X.conn.dataChannel = null;
console.log('✓ transferId 控制消息 / fileId 盐 / Map 降级缓存 / 背压 NACK');

// ---- 窗口与 RTO 单位回归：BDP 必须是「字节/秒 × 秒」，否则窗口永远停在下限 ----
X._activeTransfer = { fileId: 'f1', file: null, chunkSize: 16000, startedAt: 0 };
X._bwEstimate = 4 * 1024 * 1024; // 4MB/s
X._rttMin = 0.2;                  // 200ms（秒）
X._rttCur = 0.2;
X._packetLossRate = 0;
X.updateTransferWindow();
assert.ok(X.windowSize > 16, `高 BDP 链路窗口必须能超过下限，实际 ${X.windowSize}`);
assert.strictEqual(X._rto, 750, 'RTO 应由当前 RTT 推导：0.2s → 750ms');
// 低 RTT 链路 RTO 不得低于 500ms 下限
X._rttCur = 0.05;
X.updateTransferWindow();
assert.strictEqual(X._rto, 500, 'RTO 下限为 500ms');
// 高 RTT 链路应缩小分片，减少丢包重传代价
X._transferRtt = 0.4;
X._rttMin = 0.4;
X.updateTransferWindow();
assert.ok(X.CHUNK_SIZE < 16000, '高 RTT 必须触发分片降档');
console.log('✓ 滑动窗口 BDP 单位 / RTO 推导 / 高 RTT 分片降档');

// ---- ICE 重协商：必须经数据通道交换 SDP，且只由一方发起 ----
const iceSent = [];
const iceSandbox = {
    console, window: {}, setTimeout, clearTimeout,
    peer: { id: 'aaa' }, conn: { peer: 'bbb', open: true },
    currentCall: { _pc: null }, _iceBusy: false, _iceGen: 0, _iceRequestAt: 0,
    sent: iceSent,
    _sendSignal(obj) { iceSent.push(obj); return true; },
    addLog() {}
};
iceSandbox.globalThis = iceSandbox;
vm.createContext(iceSandbox);
vm.runInContext([
    'let peer = globalThis.peer, conn = globalThis.conn, currentCall = globalThis.currentCall;',
    'let _iceBusy = globalThis._iceBusy, _iceGen = globalThis._iceGen, _iceRequestAt = globalThis._iceRequestAt;',
    ...['_isIceRestartOwner', '_requestIceRestart', 'doIceRestart', 'acceptIceOffer', 'acceptIceAnswer'].map(grab),
    `globalThis.__ice = { _isIceRestartOwner, _requestIceRestart, doIceRestart, acceptIceOffer, acceptIceAnswer,
        get gen() { return _iceGen; }, get busy() { return _iceBusy; } };`
].join('\n'), iceSandbox);
const ICE = iceSandbox.__ice;
assert.strictEqual(ICE._isIceRestartOwner(), true, '低 ID 方负责发起，避免双方同时 offer');
iceSandbox.peer.id = 'zzz';
assert.strictEqual(ICE._isIceRestartOwner(), false);
iceSandbox.peer.id = 'aaa';

const icePc = {
    signalingState: 'stable', restarted: false,
    restartIce() { this.restarted = true; },
    async createOffer() { return { sdp: 'offer-1' }; },
    async setLocalDescription(d) { this.local = d; },
    async setRemoteDescription(d) { this.remote = d; },
    async createAnswer() { return { sdp: 'answer-1' }; }
};
iceSandbox.currentCall._pc = icePc;
assert.strictEqual(await ICE.doIceRestart('测试'), true);
assert.strictEqual(icePc.restarted, true, '必须调用 restartIce');
assert.strictEqual(iceSandbox.sent.at(-1).type, 'ice-offer');
assert.strictEqual(iceSandbox.sent.at(-1).gen, 1, '必须生成新代数用于丢弃过期应答');

await ICE.acceptIceOffer({ sdp: 'offer-2', gen: 2 });
assert.strictEqual(iceSandbox.sent.at(-1).type, 'ice-answer');
assert.strictEqual(iceSandbox.sent.at(-1).gen, 2);
const before = iceSandbox.sent.length;
await ICE.acceptIceOffer({ sdp: 'stale', gen: 1 });
assert.strictEqual(iceSandbox.sent.length, before, '过期 offer 必须丢弃');
await ICE.acceptIceAnswer({ sdp: 'answer-2', gen: 2 });
assert.strictEqual(icePc.remote.type, 'answer', 'answer 必须应用到现有 PC');
assert.strictEqual(ICE.busy, false);
console.log('✓ ICE 重协商经数据通道交换 SDP / 单一发起方 / 过期应答丢弃');

// ---------- 整页语法与资源同步冒烟 ----------
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const inlineScripts = [...indexHtml.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)];
assert.ok(inlineScripts.length > 0, '应存在内联脚本');
for (const m of inlineScripts) new Function(m[1]); // 仅编译不执行，捕获语法错误
console.log('✓ index.html 内联脚本可解析');

for (const f of ['index.html', 'net.js', 'sw.js']) {
    const root = fs.readFileSync(path.join(ROOT, f));
    const asset = fs.readFileSync(path.join(ROOT, 'android/app/src/main/assets', f));
    assert.ok(root.equals(asset), `android asset 未同步: ${f}`);
}
console.log('✓ Android assets 与 web 资源一致');

console.log('\n全部自检通过 ✅');
