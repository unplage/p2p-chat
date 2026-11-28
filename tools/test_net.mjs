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
assert.strictEqual(tierCapByBandwidth(null, 2000000), VIDEO_TIERS.length - 1);
assert.ok(tierCapByBandwidth(300000, 2500000) <= 3);
// 蜂窝/省流量上限必须在所有路径生效，不能只作用于初始档位
assert.strictEqual(tierCapByBandwidth(null, 2000000, { cellular: true }), 3);
assert.strictEqual(tierCapByBandwidth(20000000, 2500000, { dataSaver: true }), 3);
assert.strictEqual(tierCapByBandwidth(null, 2000000, { saveData: true }), 3);
assert.strictEqual(tierCapByBandwidth(null, 2000000, { cellular: false, dataSaver: false }), VIDEO_TIERS.length - 1);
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
const MAX_CHUNK_RETRIES = 6;
const MAX_NACK_SEQS = 32;
const ACK_FEEDBACK_MS = 60;
const MIN_WINDOW = 8;
const MAX_WINDOW = 64;
const CHUNK_SIZE = 16000;
let sendWindow = new Map();
let fileTransferState = {
    sending: true, receiving: true, receivedChunks: new Map(),
    _lastCumulAck: -1, _lastSentAck: -1, _lastChunkSeq: -1, _lastFeedbackAt: 0,
    _chunkSize: 16000, _transferId: 0, _nackAt: 0, _nextStreamSeq: 0,
    receivedCount: 0, receivedSize: 0,
    useStream: false, useAndroidStream: false, writable: null, _opfsName: null,
    _writeChain: null, _pendingWrites: 0, _writeFailed: false, _writtenSize: 0,
    fileInfo: { chunks: 20 }
};
let conn = { open: true, send(m) { globalThis.__sent.push(typeof m === 'string' ? JSON.parse(m) : m); } };
let isConnected = true;
let isInCall = false;
let _rto = 1200;
let _transferRtt = 0;
let _transferAckRate = 0;
let windowSize = 16;
let _rejectSend = null;
let _activeTransfer = null;
let _pendingChunks = [];
let _windowWaiters = [];
let _lastAckedSeq = -1;
let sentAckSize = 0;
function addLog() {}
function buildChunkPacket(seq, data) { return { seq, data }; }
function updateReceiveProgress() {}
function showReceivingFile() {}
let _partialReceive = null;
let lastUIUpdate = 0;
const UI_UPDATE_INTERVAL = 100;
const MAX_PARTIAL_CHUNKS = 2048;
const MAX_PENDING_WRITES = 64;
const FRAME_FLAG_TRANSFER = 0x80;
function sanitizeName(n) { return n; }
function uint8ArrayToBase64() { return ''; }
function _abortReceive() {
    fileTransferState.receiving = false;
    fileTransferState._writeChain = null;
    fileTransferState._pendingWrites = 0;
    fileTransferState._writeFailed = false;
}
`;
const transferFns = [
    '_collectMissingSeqs', '_sendChunkFeedback', 'wakeWindowWaiters', 'waitForWindowSlot',
    '_sendChunkWithData', '_sendChunkNow', '_cleanupTransferTimers', '_failTransfer',
    'tryResendChunk', 'requestResend', 'isBackpressured', 'updateTransferWindow',
    '_queueWrite', '_writeChunkData', '_queueChunkWrite', '_flushPendingWrites',
    'handleFileChunk', 'fileIdOf'
].map(grab);
const transferHarness = [
    crcTableSrc,
    grab('crc32'),
    transferSetup,
    ...transferFns,
    `globalThis.__x = {
        sendWindow, fileTransferState, conn, _collectMissingSeqs, _sendChunkFeedback,
    tryResendChunk, requestResend, handleFileChunk, crc32, fileIdOf,
    _failTransfer, _flushPendingWrites,
    get silentRetries() { return sendWindow.get(0)?.silentRetries; },
        get acks() { return globalThis.__sent.filter(m => m.type === 'chunk-ack-batch'); }
    };`
].join('\n');
const transferSandbox = {
    console, Uint8Array, ArrayBuffer, DataView, Math, JSON, Date,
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
assert.deepStrictEqual([...X._collectMissingSeqs(32)], [0]);
X._sendChunkFeedback(true);
const ack = X.acks[X.acks.length - 1];
assert.strictEqual(ack.lastSeq, -1);
assert.deepStrictEqual([...ack.missing], [0]);

// 乱序空洞：累计已到 5，收到 7、9 → 缺口为 6、8
X.fileTransferState.receivedChunks = new Map([[7, new Uint8Array([7])], [9, new Uint8Array([9])]]);
X.fileTransferState._lastCumulAck = 5;
assert.deepStrictEqual([...X._collectMissingSeqs(32)], [6, 8]);

// NACK 洪泛不得累加失败计数，且同一分片只快速重传一次
X.sendWindow.set(0, { data: new Uint8Array([0]), silentRetries: 0, lastNackAt: 0, nackResends: 0, timer: null });
for (let i = 0; i < 20; i++) X.requestResend(0, 120);
assert.strictEqual(X.silentRetries, 0);
assert.strictEqual(transferSandbox.__sent.filter(m => m.seq === 0 || (m.missing && m.missing.includes(0))).length >= 1, true);

// 只有持续静默超时才计入失败次数，超过上限统一失败
for (let i = 0; i < 6; i++) X.tryResendChunk(0);
assert.strictEqual(X.silentRetries, 6);
assert.strictEqual(X.fileTransferState.sending, true);
X.tryResendChunk(0);
assert.strictEqual(X.fileTransferState.sending, false);
assert.strictEqual(X.sendWindow.size, 0);

// 端到端：首片丢失 → 缺口反馈 → 发送端补发 → 累计 ACK 推进到最后一片
X.fileTransferState.sending = true;
X.fileTransferState.receivedChunks = new Map();
X.fileTransferState._lastCumulAck = -1;
X.fileTransferState._lastSentAck = -1;
X.fileTransferState._lastFeedbackAt = 0;
X.fileTransferState._nackAt = 0;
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
console.log('✓ transferId 隔离 / fileId 含分片大小');

// ---- ICE 重启必须真正触发 SDP 重协商（PeerJS 1.5.2 不会自动重协商） ----
const iceSandbox = { console, window: {} };
iceSandbox.globalThis = iceSandbox;
vm.createContext(iceSandbox);
vm.runInContext(grab('restartIceWithRenegotiation') +
    '\nglobalThis.__restart = restartIceWithRenegotiation;', iceSandbox);
const doRestart = iceSandbox.__restart;
let offerCount = 0;
const pcMock = { signalingState: 'stable', restartIce() { this.restarted = true; } };
const callMock = { _negotiator: { _makeOffer() { offerCount++; } } };
assert.strictEqual(doRestart(pcMock, callMock), true);
assert.strictEqual(pcMock.restarted, true, '必须调用 restartIce');
assert.strictEqual(offerCount, 1, '必须主动生成新 offer，否则 ICE 重启只是空操作');
const busyPc = { signalingState: 'have-local-offer', restartIce() { this.restarted = true; } };
assert.strictEqual(doRestart(busyPc, callMock), false);
assert.strictEqual(offerCount, 1, '非 stable 状态不得重协商');
assert.strictEqual(busyPc.restarted, undefined);
console.log('✓ ICE 重启触发真实 SDP 重协商');

console.log('\n全部自检通过 ✅');
