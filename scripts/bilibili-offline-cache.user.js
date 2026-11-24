// ==UserScript==
// @name         B站离线缓存播放
// @namespace    https://github.com/HenryXi/tampermonkey-scripts
// @version      1.1.0
// @description  播放B站视频时在后台按当前清晰度缓存，完成后自动保存为下载目录里的MP4（只保留最近一个），断网时也可在当前页面继续播放
// @author       HenryXi
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @grant        GM_download
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const pageWindow = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    const INSTANCE_KEY = '__bilibiliOfflineCacheLoaded';
    if (pageWindow[INSTANCE_KEY]) return;
    pageWindow[INSTANCE_KEY] = true;

    const Config = {
        dbName: 'bili-offline-cache',
        chunkBytes: 4 * 1024 * 1024,
        headProbeBytes: 256 * 1024,
        trackWaitMs: 3000,
        retryDelayMs: 5000,
        maxHttpFailures: 6,
        bufferAheadSeconds: 60,
        bufferAheadBytes: 60 * 1024 * 1024,
        bufferBehindSeconds: 30,
        stallSwitchMs: 8000,
        offlineStallSwitchMs: 1000,
        reopenSuppressMs: 30000,
        exportDir: 'bilibili-offline',
        minExportSeconds: 10
    };

    const META_VERSION = 2;

    const nativeFetch = pageWindow.fetch.bind(pageWindow);

    const State = {
        playinfos: new Map(),
        urlIndex: new Map(),
        ownRequests: [],
        observed: new Map(),
        currentCid: '',
        latestCid: '',
        scheduleTimer: 0,
        job: null,
        player: null,
        badge: null,
        stallSince: 0,
        lastPlayingAt: 0,
        suppressUntil: 0,
        exportChain: Promise.resolve()
    };

    function delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function urlPath(url) {
        try {
            return new URL(url, location.href).pathname;
        } catch (error) {
            return '';
        }
    }

    function trackUrls(track) {
        return [track.baseUrl || track.base_url, ...(track.backupUrl || track.backup_url || [])].filter(Boolean);
    }

    function cidFromUrl(url) {
        const match = urlPath(url).match(/(\d+)-\d+-\d+\.m4s$/);
        return match ? match[1] : '';
    }

    function mimeOf(track) {
        return `${track.mimeType || track.mime_type}; codecs="${track.codecs}"`;
    }

    function isSupported(track) {
        return Boolean(window.MediaSource?.isTypeSupported(mimeOf(track)));
    }

    function formatTime(seconds) {
        const total = Math.floor(seconds);
        const h = Math.floor(total / 3600);
        const m = String(Math.floor(total / 60) % 60).padStart(2, '0');
        const sec = String(total % 60).padStart(2, '0');
        return h ? `${h}:${m}:${sec}` : `${m}:${sec}`;
    }

    function getTitle(cid) {
        const videoData = pageWindow.__INITIAL_STATE__?.videoData;
        const pages = videoData?.pages || [];
        const page = pages.find(item => String(item.cid) === cid);
        if (videoData?.title && page) {
            return pages.length > 1 ? `${videoData.title} P${page.page} ${page.part}` : videoData.title;
        }
        return document.title.replace(/_哔哩哔哩_bilibili$/, '');
    }

    function isPlayurl(url) {
        return /\/(x\/player\/(wbi\/)?playurl|pgc\/player\/web\/(v2\/)?playurl)/.test(String(url || ''));
    }

    // ---------- 播放地址获取 ----------

    function handlePlayinfo(json) {
        const data = json?.data || json?.result;
        const info = data?.dash ? data : data?.video_info;
        const dash = info?.dash;
        if (!dash?.video?.length) return;

        const audio = dash.audio?.length ? dash.audio : (dash.flac?.audio ? [dash.flac.audio] : []);
        const cid = cidFromUrl(trackUrls(dash.video[0])[0]);
        if (!cid) return;

        State.playinfos.set(cid, { video: dash.video, audio, quality: info.quality });
        for (const [kind, list] of [['video', dash.video], ['audio', audio]]) {
            for (const track of list) {
                for (const url of trackUrls(track)) {
                    State.urlIndex.set(urlPath(url), { cid, kind, track });
                }
            }
        }
        State.latestCid = cid;
        scheduleCache(Config.trackWaitMs);
    }

    function installHooks() {
        try {
            let value = pageWindow.__playinfo__;
            if (value) handlePlayinfo(value);
            Object.defineProperty(pageWindow, '__playinfo__', {
                configurable: true,
                get() {
                    return value;
                },
                set(next) {
                    value = next;
                    try {
                        handlePlayinfo(next);
                    } catch (error) {
                        console.warn('[B站离线缓存] 解析 __playinfo__ 失败', error);
                    }
                }
            });
        } catch (error) {
            console.warn('[B站离线缓存] 无法监听 __playinfo__', error);
        }

        pageWindow.fetch = function (input, init) {
            const promise = nativeFetch(input, init);
            const url = input instanceof pageWindow.Request ? input.url : String(input);
            if (isPlayurl(url)) {
                promise.then(response => response.clone().json()).then(handlePlayinfo).catch(() => {});
            }
            return promise;
        };

        const xhrProto = pageWindow.XMLHttpRequest.prototype;
        const nativeOpen = xhrProto.open;
        xhrProto.open = function (method, url) {
            if (isPlayurl(url)) {
                this.addEventListener('load', () => {
                    try {
                        handlePlayinfo(this.responseType === 'json' ? this.response : JSON.parse(this.responseText));
                    } catch (error) {
                        // 非 JSON 响应，忽略
                    }
                });
            }
            return nativeOpen.apply(this, arguments);
        };
    }

    // 通过播放器实际请求的分片确定当前视频和清晰度
    function observeSegments() {
        try {
            new PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    if (entry.name.includes('.m4s') && !isOwnRequest(entry)) {
                        handleSegmentRequest(entry.name);
                    }
                }
            }).observe({ type: 'resource', buffered: true });
        } catch (error) {
            console.warn('[B站离线缓存] 无法观察分片请求', error);
        }
    }

    // 脚本自己的下载请求也会出现在这里，按地址和发起时间排除
    function isOwnRequest(entry) {
        const index = State.ownRequests.findIndex(item => item.url === entry.name && Math.abs(item.time - entry.startTime) < 50);
        if (index === -1) return false;
        State.ownRequests.splice(index, 1);
        return true;
    }

    function handleSegmentRequest(url) {
        const hit = State.urlIndex.get(urlPath(url));
        if (!hit) return;
        const observed = State.observed.get(hit.cid) || {};
        if (observed[hit.kind] === hit.track && State.currentCid === hit.cid) return;
        observed[hit.kind] = hit.track;
        State.observed.set(hit.cid, observed);
        State.currentCid = hit.cid;
        scheduleCache(500);
    }

    function resolveCid() {
        if (State.playinfos.has(State.currentCid)) return State.currentCid;
        const initialState = pageWindow.__INITIAL_STATE__;
        const pageCid = String(initialState?.cid || initialState?.videoData?.cid || '');
        if (State.playinfos.has(pageCid)) return pageCid;
        return State.latestCid;
    }

    function pickTracks(cid) {
        const info = State.playinfos.get(cid);
        if (!info) return null;
        const observed = State.observed.get(cid) || {};

        const videos = info.video.filter(isSupported);
        const sameQuality = videos.filter(track => track.id === info.quality);
        const video = (observed.video && isSupported(observed.video) && observed.video)
            || sameQuality.find(track => track.codecid === 7)
            || sameQuality[0]
            || videos[0];
        if (!video) return null;

        const audio = (observed.audio && isSupported(observed.audio) && observed.audio)
            || info.audio.filter(isSupported).sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
        return audio ? { video, audio } : { video };
    }

    function trackSignature(tracks) {
        return Object.entries(tracks).map(([kind, track]) => `${kind}:${urlPath(trackUrls(track)[0])}`).join('|');
    }

    // ---------- IndexedDB ----------

    let dbPromise = null;

    function openDb() {
        dbPromise ||= new Promise((resolve, reject) => {
            const request = indexedDB.open(Config.dbName, 1);
            request.onupgradeneeded = () => {
                const db = request.result;
                db.createObjectStore('meta', { keyPath: 'key' });
                db.createObjectStore('chunks', { keyPath: ['key', 'kind', 'index'] });
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        return dbPromise;
    }

    function promisify(request) {
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async function readStore(name) {
        const db = await openDb();
        return db.transaction(name, 'readonly').objectStore(name);
    }

    async function writeTx(names, fn) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(names, 'readwrite');
            fn(tx);
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error || new Error('写入缓存失败'));
        });
    }

    async function getAllMeta() {
        return promisify((await readStore('meta')).getAll());
    }

    async function getChunkKeys(key) {
        return promisify((await readStore('chunks')).getAllKeys(IDBKeyRange.bound([key], [key, []])));
    }

    async function getChunk(key, kind, index) {
        return promisify((await readStore('chunks')).get([key, kind, index]));
    }

    function clearAll() {
        return writeTx(['meta', 'chunks'], tx => {
            tx.objectStore('meta').clear();
            tx.objectStore('chunks').clear();
        });
    }

    function putMeta(meta) {
        return writeTx('meta', tx => tx.objectStore('meta').put(meta));
    }

    function putChunk(record) {
        return writeTx('chunks', tx => tx.objectStore('chunks').put(record));
    }

    // ---------- fMP4 索引解析 ----------

    function readType(buffer, offset) {
        return String.fromCharCode(...new Uint8Array(buffer, offset, 4));
    }

    function parseSidx(view, offset, size) {
        const version = view.getUint8(offset + 8);
        let pos = offset + 16;
        const timescale = view.getUint32(pos);
        pos += 4;
        let time;
        let firstOffset;
        if (version === 0) {
            time = view.getUint32(pos);
            firstOffset = view.getUint32(pos + 4);
            pos += 8;
        } else {
            time = Number(view.getBigUint64(pos));
            firstOffset = Number(view.getBigUint64(pos + 8));
            pos += 16;
        }
        const count = view.getUint16(pos + 2);
        pos += 4;

        let byte = offset + size + firstOffset;
        const segments = [];
        for (let i = 0; i < count; i++) {
            const bytes = view.getUint32(pos) & 0x7fffffff;
            const duration = view.getUint32(pos + 4);
            pos += 12;
            segments.push({
                start: byte,
                end: byte + bytes - 1,
                startTime: time / timescale,
                endTime: (time + duration) / timescale
            });
            byte += bytes;
            time += duration;
        }
        return segments;
    }

    function parseHead(buffer) {
        const view = new DataView(buffer);
        let offset = 0;
        while (offset + 8 <= buffer.byteLength) {
            let size = view.getUint32(offset);
            if (size === 1 && offset + 16 <= buffer.byteLength) size = Number(view.getBigUint64(offset + 8));
            if (size < 8) break;
            if (readType(buffer, offset + 4) === 'sidx') {
                if (offset + size > buffer.byteLength) break;
                return { initEnd: offset - 1, segments: parseSidx(view, offset, size) };
            }
            offset += size;
        }
        throw new Error('未找到视频索引');
    }

    function groupChunks(segments) {
        const chunks = [];
        let current = null;
        for (const segment of segments) {
            if (current) {
                current.end = segment.end;
                current.endTime = segment.endTime;
            } else {
                current = { ...segment };
            }
            if (current.end - current.start + 1 >= Config.chunkBytes) {
                chunks.push(current);
                current = null;
            }
        }
        if (current) chunks.push(current);
        return chunks;
    }

    function chunkIndexAt(track, time) {
        const index = track.chunks.findIndex(chunk => chunk.endTime > time);
        return index === -1 ? track.chunks.length : index;
    }

    // ---------- 后台下载 ----------

    function waitForNetwork() {
        return new Promise(resolve => {
            const done = () => {
                clearTimeout(timer);
                window.removeEventListener('online', done);
                resolve();
            };
            const timer = setTimeout(done, Config.retryDelayMs);
            window.addEventListener('online', done);
        });
    }

    async function fetchRange(job, kind, start, end, exact = true) {
        let httpFailures = 0;
        while (!job.cancelled) {
            if (!navigator.onLine) {
                requestExport(job);
                await waitForNetwork();
                continue;
            }
            for (const url of job.urls[kind]) {
                if (job.cancelled) break;
                State.ownRequests.push({ url, time: performance.now() });
                if (State.ownRequests.length > 50) State.ownRequests.shift();
                try {
                    const response = await nativeFetch(url, {
                        headers: { Range: `bytes=${start}-${end}` },
                        credentials: 'omit',
                        signal: job.controller.signal
                    });
                    if (response.status !== 206) {
                        response.body?.cancel();
                        httpFailures++;
                        continue;
                    }
                    const buffer = await response.arrayBuffer();
                    if (exact ? buffer.byteLength === end - start + 1 : buffer.byteLength > 0) return buffer;
                    httpFailures++;
                } catch (error) {
                    // 网络中断：先把已缓存的部分保存成文件，再等待重试
                    if (error.name !== 'AbortError') requestExport(job);
                }
            }
            if (httpFailures >= Config.maxHttpFailures) throw new Error('视频地址已失效，请刷新页面');
            await waitForNetwork();
        }
        throw new Error('已取消');
    }

    async function probeTrack(job, kind, track) {
        const base = track.segment_base || track.SegmentBase;
        const indexRange = String(base?.index_range || base?.indexRange || '');
        const indexEnd = Number(indexRange.split('-')[1]);
        const exact = Number.isFinite(indexEnd) && indexEnd > 0;
        const head = await fetchRange(job, kind, 0, exact ? indexEnd : Config.headProbeBytes - 1, exact);
        const layout = parseHead(head);
        if (!layout.segments.length) throw new Error('视频索引为空');
        return {
            mime: mimeOf(track),
            init: head.slice(0, layout.initEnd + 1),
            segments: layout.segments,
            chunks: groupChunks(layout.segments)
        };
    }

    async function prepareJob(job, tracks) {
        const saved = (await getAllMeta()).find(meta => meta.version === META_VERSION
            && meta.key === job.key && meta.signature === job.signature);
        if (saved) {
            job.meta = saved;
            job.tracks = saved.tracks;
            job.exportedEnd = saved.exportedEnd || 0;
            job.exportedFull = Boolean(saved.exportedFull);
            job.exportStatus = job.exportedFull ? 'full' : (job.exportedEnd ? 'partial' : '');
            for (const [, kind, index] of await getChunkKeys(job.key)) {
                job.have[kind]?.add(index);
            }
            return;
        }

        await clearAll();
        const prepared = {};
        for (const [kind, track] of Object.entries(tracks)) {
            prepared[kind] = await probeTrack(job, kind, track);
        }
        if (job.cancelled) return;
        job.meta = { version: META_VERSION, key: job.key, signature: job.signature, createdAt: Date.now(), tracks: prepared, exportedEnd: 0, exportedFull: false };
        await putMeta(job.meta);
        job.tracks = prepared;
    }

    async function downloadTrack(job, kind) {
        const track = job.tracks[kind];
        for (let index = 0; index < track.chunks.length; index++) {
            if (job.cancelled) return;
            if (job.have[kind].has(index)) continue;
            const chunk = track.chunks[index];
            const data = await fetchRange(job, kind, chunk.start, chunk.end);
            if (job.cancelled) return;
            // 用 Blob 存储，浏览器会放在磁盘上，合并导出时不需要把整个视频读进内存
            await putChunk({ key: job.key, kind, index, data: new Blob([data]) });
            job.have[kind].add(index);
            job.title ||= getTitle(job.key);
            renderBadge();
            if (State.player?.job === job) feed(State.player);
        }
    }

    function scheduleCache(ms) {
        clearTimeout(State.scheduleTimer);
        State.scheduleTimer = setTimeout(startCacheForCurrent, ms);
    }

    async function startCacheForCurrent() {
        // 离线播放期间不切换缓存，避免删掉正在使用的数据
        if (State.player) return;
        const cid = resolveCid();
        const tracks = cid && pickTracks(cid);
        if (!tracks) return;
        const signature = trackSignature(tracks);
        if (State.job?.key === cid && State.job.signature === signature) return;

        if (State.job) {
            State.job.cancelled = true;
            State.job.controller.abort();
        }

        const job = {
            key: cid,
            signature,
            urls: Object.fromEntries(Object.entries(tracks).map(([kind, track]) => [kind, trackUrls(track)])),
            pageUrl: location.href,
            title: '',
            meta: null,
            tracks: {},
            exportedEnd: 0,
            exportedFull: false,
            exportStatus: '',
            exportError: '',
            have: Object.fromEntries(Object.keys(tracks).map(kind => [kind, new Set()])),
            status: 'preparing',
            error: '',
            cancelled: false,
            controller: new AbortController()
        };
        State.job = job;
        renderBadge();

        try {
            await prepareJob(job, tracks);
            if (job.cancelled) return;
            job.status = 'downloading';
            renderBadge();
            await Promise.all(Object.keys(job.tracks).map(kind => downloadTrack(job, kind)));
            if (!job.cancelled) {
                job.status = 'done';
                requestExport(job);
            }
        } catch (error) {
            if (job.cancelled) return;
            job.status = 'failed';
            job.error = error.name === 'QuotaExceededError' ? '浏览器存储空间不足' : error.message;
            console.warn('[B站离线缓存] 缓存失败', error);
        }
        renderBadge();
    }

    function cachedProgress(job) {
        let total = 0;
        let done = 0;
        for (const [kind, track] of Object.entries(job.tracks)) {
            track.chunks.forEach((chunk, index) => {
                const size = chunk.end - chunk.start + 1;
                total += size;
                if (job.have[kind].has(index)) done += size;
            });
        }
        return total ? done / total : 0;
    }

    function canPlayAt(job, time) {
        const kinds = Object.keys(job.tracks);
        return kinds.length > 0 && kinds.every(kind => {
            const track = job.tracks[kind];
            const index = chunkIndexAt(track, time);
            return index < track.chunks.length && job.have[kind].has(index);
        });
    }

    // ---------- 合并保存为 MP4 ----------

    function listBoxes(buffer, start = 0, end = buffer.byteLength) {
        const view = new DataView(buffer);
        const result = [];
        let offset = start;
        while (offset + 8 <= end) {
            let size = view.getUint32(offset);
            let header = 8;
            if (size === 1) {
                size = Number(view.getBigUint64(offset + 8));
                header = 16;
            } else if (size === 0) {
                size = end - offset;
            }
            if (size < header || offset + size > end) break;
            result.push({ type: readType(buffer, offset + 4), offset, size, header });
            offset += size;
        }
        return result;
    }

    function childBoxes(buffer, box) {
        return listBoxes(buffer, box.offset + box.header, box.offset + box.size);
    }

    function copyBox(buffer, box) {
        return new Uint8Array(buffer.slice(box.offset, box.offset + box.size));
    }

    function concatBytes(parts) {
        const result = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
        let offset = 0;
        for (const part of parts) {
            result.set(part, offset);
            offset += part.byteLength;
        }
        return result;
    }

    function makeBox(type, payload) {
        const box = new Uint8Array(8 + payload.byteLength);
        new DataView(box.buffer).setUint32(0, box.byteLength);
        for (let i = 0; i < 4; i++) box[4 + i] = type.charCodeAt(i);
        box.set(payload, 8);
        return box;
    }

    function setDuration(view, offset, wide, value) {
        if (wide) view.setBigUint64(offset, BigInt(Math.round(value)));
        else view.setUint32(offset, Math.min(Math.round(value), 0xffffffff));
    }

    // 合并视频、音频两个文件的头信息：音频改为第 2 条轨道，并写入总时长
    function buildInit(inits, duration) {
        let ftyp = null;
        let mvhd = null;
        let timescale = 1000;
        const traks = [];
        const trexes = [];

        inits.forEach((buffer, i) => {
            const trackId = i + 1;
            const top = listBoxes(buffer);
            const moov = top.find(box => box.type === 'moov');
            if (!moov) throw new Error('视频头信息不完整');
            const children = childBoxes(buffer, moov);

            if (i === 0) {
                const ftypBox = top.find(box => box.type === 'ftyp');
                if (ftypBox) ftyp = copyBox(buffer, ftypBox);
                const mvhdBox = children.find(box => box.type === 'mvhd');
                if (!mvhdBox) throw new Error('视频头信息不完整');
                mvhd = copyBox(buffer, mvhdBox);
                const view = new DataView(mvhd.buffer);
                const wide = view.getUint8(8) === 1;
                timescale = view.getUint32(wide ? 28 : 20);
                setDuration(view, wide ? 32 : 24, wide, duration * timescale);
                view.setUint32(mvhd.byteLength - 4, inits.length + 1);
            }

            const trakBox = children.find(box => box.type === 'trak');
            if (!trakBox) throw new Error('视频头信息不完整');
            const trak = copyBox(buffer, trakBox);
            const tkhd = listBoxes(trak.buffer, trakBox.header, trak.byteLength).find(box => box.type === 'tkhd');
            if (tkhd) {
                const view = new DataView(trak.buffer);
                const wide = view.getUint8(tkhd.offset + 8) === 1;
                view.setUint32(tkhd.offset + (wide ? 28 : 20), trackId);
                setDuration(view, tkhd.offset + (wide ? 36 : 28), wide, duration * timescale);
            }
            traks.push(trak);

            const mvexBox = children.find(box => box.type === 'mvex');
            const trexBox = mvexBox && childBoxes(buffer, mvexBox).find(box => box.type === 'trex');
            if (!trexBox) throw new Error('视频头信息不完整');
            const trex = copyBox(buffer, trexBox);
            new DataView(trex.buffer).setUint32(12, trackId);
            trexes.push(trex);
        });

        const mehd = new Uint8Array(12);
        mehd[0] = 1;
        new DataView(mehd.buffer).setBigUint64(4, BigInt(Math.round(duration * timescale)));
        const mvex = makeBox('mvex', concatBytes([makeBox('mehd', mehd), ...trexes]));
        const moov = makeBox('moov', concatBytes([mvhd, ...traks, mvex]));
        return ftyp ? concatBytes([ftyp, moov]) : moov;
    }

    async function collectFragments(job, kind, count, trackId) {
        const track = job.tracks[kind];
        const fragments = [];
        let segmentIndex = 0;
        for (let index = 0; index < count; index++) {
            const record = await getChunk(job.key, kind, index);
            if (!record || job.cancelled) throw new Error('缓存数据已被清除');
            const chunk = track.chunks[index];
            const buffer = await record.data.arrayBuffer();
            while (segmentIndex < track.segments.length && track.segments[segmentIndex].end <= chunk.end) {
                const segment = track.segments[segmentIndex++];
                const pieces = [];
                for (const box of listBoxes(buffer, segment.start - chunk.start, segment.end - chunk.start + 1)) {
                    // moof 很小，复制出来修改；mdat 直接引用缓存里的数据，不占内存
                    if (box.type === 'moof') pieces.push({ moof: copyBox(buffer, box), source: chunk.start + box.offset });
                    else if (box.type === 'mdat') pieces.push(record.data.slice(box.offset, box.offset + box.size));
                }
                fragments.push({ time: segment.startTime, trackId, pieces });
            }
        }
        return fragments;
    }

    function patchMoof(bytes, trackId, sequence, sourcePos, targetPos) {
        const buffer = bytes.buffer;
        const view = new DataView(buffer);
        for (const box of listBoxes(buffer, 8, bytes.byteLength)) {
            if (box.type === 'mfhd') view.setUint32(box.offset + 12, sequence);
            if (box.type !== 'traf') continue;
            for (const child of childBoxes(buffer, box)) {
                if (child.type !== 'tfhd') continue;
                view.setUint32(child.offset + 12, trackId);
                if (view.getUint32(child.offset + 8) & 1) {
                    const base = Number(view.getBigUint64(child.offset + 16));
                    view.setBigUint64(child.offset + 16, BigInt(targetPos + base - sourcePos));
                }
            }
        }
    }

    // 把已缓存的连续部分合并成一个带音视频两条轨道的 MP4
    async function buildMp4(job, kinds, counts, duration) {
        const init = buildInit(kinds.map(kind => job.tracks[kind].init), duration);
        const fragments = [];
        for (const [i, kind] of kinds.entries()) {
            fragments.push(...await collectFragments(job, kind, counts[kind], i + 1));
        }
        fragments.sort((a, b) => a.time - b.time || a.trackId - b.trackId);

        const parts = [init];
        let position = init.byteLength;
        let sequence = 1;
        for (const fragment of fragments) {
            for (const piece of fragment.pieces) {
                if (piece.moof) {
                    patchMoof(piece.moof, fragment.trackId, sequence++, piece.source, position);
                    parts.push(piece.moof);
                    position += piece.moof.byteLength;
                } else {
                    parts.push(piece);
                    position += piece.size;
                }
            }
        }
        return new Blob(parts, { type: 'video/mp4' });
    }

    function saveFile(blob, name) {
        return new Promise((resolve, reject) => {
            GM_download({
                url: blob,
                name: `${Config.exportDir}/${name}`,
                conflictAction: 'overwrite',
                saveAs: false,
                onload: resolve,
                onerror: error => reject(new Error(error?.error || '下载失败')),
                ontimeout: () => reject(new Error('下载超时'))
            });
        });
    }

    function requestExport(job) {
        if (!job || job.cancelled || typeof GM_download !== 'function') return;
        State.exportChain = State.exportChain.then(() => exportCache(job));
    }

    async function exportCache(job) {
        const kinds = Object.keys(job.tracks);
        if (job.cancelled || job.exportedFull || !kinds.length) return;

        const counts = {};
        for (const kind of kinds) {
            let count = 0;
            while (job.have[kind].has(count)) count++;
            counts[kind] = count;
        }
        const full = kinds.every(kind => counts[kind] === job.tracks[kind].chunks.length);
        const end = Math.min(...kinds.map(kind => counts[kind] ? job.tracks[kind].chunks[counts[kind] - 1].endTime : 0));
        if (!full && end < job.exportedEnd + Config.minExportSeconds) return;

        const previousStatus = job.exportStatus;
        job.exportStatus = 'saving';
        renderBadge();
        try {
            const duration = Math.max(...kinds.map(kind => counts[kind] ? job.tracks[kind].chunks[counts[kind] - 1].endTime : 0));
            const mp4 = await buildMp4(job, kinds, counts, duration);
            if (job.cancelled) return;
            const total = Math.max(...kinds.map(kind => job.tracks[kind].chunks.at(-1).endTime));
            const info = [
                `标题：${job.title || getTitle(job.key)}`,
                `地址：${job.pageUrl}`,
                `保存时间：${new Date().toLocaleString()}`,
                `内容：${full ? '完整' : `前 ${formatTime(end)}（全长 ${formatTime(total)}）`}`,
                ''
            ].join('\n');
            await saveFile(mp4, 'latest.mp4');
            await saveFile(new Blob([info], { type: 'text/plain' }), 'latest.txt');

            job.exportedEnd = end;
            job.exportedFull = full;
            job.exportStatus = full ? 'full' : 'partial';
            job.meta = { ...job.meta, exportedEnd: end, exportedFull: full };
            if (!job.cancelled) await putMeta(job.meta);
        } catch (error) {
            if (job.cancelled) return;
            job.exportStatus = previousStatus === 'partial' && !full ? 'partial' : 'failed';
            job.exportError = error.message;
            if (job.exportStatus === 'failed') console.warn('[B站离线缓存] 保存 MP4 失败', error);
        }
        renderBadge();
    }

    // ---------- 页面元素 ----------

    function findBiliVideo() {
        return document.querySelector('.bpx-player-video-wrap video, .bpx-player-video-wrap bwp-video')
            || document.querySelector('#bilibili-player video');
    }

    function findContainer() {
        return document.querySelector('.bpx-player-container') || document.querySelector('#bilibili-player');
    }

    function bufferedAhead(video) {
        const ranges = video.buffered;
        if (!ranges) return video.readyState < 3 ? 0 : Infinity;
        const time = video.currentTime;
        for (let i = 0; i < ranges.length; i++) {
            if (ranges.start(i) <= time + 0.1 && ranges.end(i) > time) return ranges.end(i) - time;
        }
        return 0;
    }

    function badgeText(job) {
        let text;
        if (job.status === 'failed') text = `离线缓存失败：${job.error}`;
        else if (job.status === 'done') text = '离线缓存完成';
        else if (job.status === 'preparing') text = '离线缓存准备中';
        else text = `离线缓存 ${Math.floor(cachedProgress(job) * 100)}%${navigator.onLine ? '' : '（已断网，暂停）'}`;

        if (job.exportStatus === 'saving') text += ' · 正在保存MP4';
        else if (job.exportStatus === 'full') text += ' · 已保存到下载目录';
        else if (job.exportStatus === 'partial') text += ` · 已保存前 ${formatTime(job.exportedEnd)}`;
        else if (job.exportStatus === 'failed') text += ` · 保存失败：${job.exportError}`;

        const video = findBiliVideo();
        return video && canPlayAt(job, video.currentTime) ? `${text} · 点击离线播放` : text;
    }

    function renderBadge() {
        const job = State.job;
        const container = findContainer();
        if (!job || !container) {
            State.badge?.remove();
            return;
        }
        if (!State.badge) {
            const badge = document.createElement('div');
            badge.style.cssText = [
                'position:absolute', 'top:8px', 'right:8px', 'z-index:100', 'padding:2px 8px',
                'border-radius:4px', 'background:rgba(0,0,0,.55)', 'color:#fff', 'font-size:12px',
                'line-height:20px', 'opacity:.6', 'cursor:pointer', 'user-select:none'
            ].join(';');
            badge.title = '断网时会自动切换到离线缓存播放，也可以手动点击';
            badge.addEventListener('mouseenter', () => { badge.style.opacity = '1'; });
            badge.addEventListener('mouseleave', () => { badge.style.opacity = '.6'; });
            badge.addEventListener('click', event => {
                event.stopPropagation();
                const video = findBiliVideo();
                if (State.job && video && canPlayAt(State.job, video.currentTime)) openPlayer(video.currentTime);
            });
            State.badge = badge;
        }
        if (State.badge.parentElement !== container) container.appendChild(State.badge);
        const text = badgeText(job);
        if (State.badge.textContent !== text) State.badge.textContent = text;
    }

    // ---------- 离线播放 ----------

    function waitUpdate(buffer) {
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                buffer.removeEventListener('updateend', onEnd);
                buffer.removeEventListener('error', onError);
            };
            const onEnd = () => {
                cleanup();
                resolve();
            };
            const onError = () => {
                cleanup();
                reject(new Error('视频解码失败'));
            };
            buffer.addEventListener('updateend', onEnd);
            buffer.addEventListener('error', onError);
        });
    }

    async function appendBuffer(buffer, data) {
        const done = waitUpdate(buffer);
        buffer.appendBuffer(data);
        await done;
    }

    async function removeBuffer(buffer, start, end) {
        const done = waitUpdate(buffer);
        buffer.remove(start, end);
        await done;
    }

    async function feedTrack(player, kind) {
        const { job, video } = player;
        const track = job.tracks[kind];
        const buffer = player.buffers[kind];
        const appended = player.appended[kind];
        const time = video.currentTime;
        const keepFrom = time - Config.bufferBehindSeconds;
        const keepTo = time + Config.bufferAheadSeconds;

        // 只保留当前时间附近的数据，避免超出 SourceBuffer 的内存上限
        for (const index of [...appended]) {
            const chunk = track.chunks[index];
            if (chunk.endTime < keepFrom || chunk.startTime > keepTo + 30) {
                if (player.closed) return;
                await removeBuffer(buffer, chunk.startTime, chunk.endTime);
                appended.delete(index);
            }
        }

        let bytesAhead = 0;
        for (let index = chunkIndexAt(track, time); index < track.chunks.length; index++) {
            const chunk = track.chunks[index];
            if (chunk.startTime > keepTo || bytesAhead >= Config.bufferAheadBytes) break;
            bytesAhead += chunk.end - chunk.start + 1;
            if (appended.has(index)) continue;
            if (!job.have[kind].has(index)) break;
            const record = await getChunk(job.key, kind, index);
            if (!record || player.closed) break;
            const data = await record.data.arrayBuffer();
            if (player.closed) break;
            await appendBuffer(buffer, data);
            appended.add(index);
        }
    }

    function maybeEndStream(player) {
        const { job, source } = player;
        if (source.readyState !== 'open') return;
        const buffers = Object.values(player.buffers);
        if (buffers.some(buffer => buffer.updating)) return;
        const allAppended = Object.entries(job.tracks).every(([kind, track]) => player.appended[kind].has(track.chunks.length - 1));
        if (allAppended) source.endOfStream();
    }

    async function feed(player) {
        if (player.closed || !player.ready) return;
        if (player.feeding) {
            player.feedAgain = true;
            return;
        }
        player.feeding = true;
        try {
            do {
                player.feedAgain = false;
                for (const kind of Object.keys(player.buffers)) {
                    await feedTrack(player, kind);
                }
            } while (player.feedAgain && !player.closed);
            if (!player.closed) maybeEndStream(player);
        } catch (error) {
            if (!player.closed) {
                player.error = `离线播放出错：${error.message}`;
                console.warn('[B站离线缓存] 离线播放出错', error);
            }
        } finally {
            player.feeding = false;
        }
        updatePlayerMessage(player);
    }

    function updatePlayerMessage(player) {
        if (player.closed) return;
        const { video, job } = player;
        let text = navigator.onLine ? '正在使用离线缓存播放，网络已恢复' : '已断网，正在使用离线缓存播放';
        if (player.error) {
            text = player.error;
        } else if (!video.ended && bufferedAhead(video) < 0.5 && !canPlayAt(job, video.currentTime)) {
            text = '缓存到此为止，网络恢复后可回到在线播放';
        }
        if (player.message.textContent !== text) player.message.textContent = text;
    }

    function createOverlay() {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:absolute;inset:0;z-index:200;background:#000;';

        const video = document.createElement('video');
        video.controls = true;
        video.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#000;';

        const bar = document.createElement('div');
        bar.style.cssText = [
            'position:absolute', 'top:0', 'left:0', 'right:0', 'display:flex', 'align-items:center', 'gap:12px',
            'padding:8px 12px', 'background:linear-gradient(rgba(0,0,0,.75),transparent)', 'color:#fff', 'font-size:13px'
        ].join(';');
        const message = document.createElement('span');
        message.style.flex = '1';
        const button = document.createElement('button');
        button.textContent = '回到在线播放';
        button.style.cssText = 'padding:4px 12px;border:0;border-radius:4px;background:#00aeec;color:#fff;font-size:13px;cursor:pointer;';

        bar.append(message, button);
        overlay.append(video, bar);
        // 避免 B 站快捷键操作被遮住的播放器
        overlay.addEventListener('keydown', event => event.stopPropagation());
        return { overlay, video, message, button };
    }

    function openPlayer(startTime) {
        const job = State.job;
        const container = findContainer();
        const biliVideo = findBiliVideo();
        if (!job || !container || State.player || !window.MediaSource) return;

        const { overlay, video, message, button } = createOverlay();
        const source = new MediaSource();
        const player = {
            job, overlay, video, message, source, biliVideo,
            url: URL.createObjectURL(source),
            href: location.href,
            buffers: {},
            appended: {},
            ready: false,
            feeding: false,
            feedAgain: false,
            closed: false,
            error: '',
            onBiliPlay: () => biliVideo?.pause()
        };
        State.player = player;

        biliVideo?.pause();
        biliVideo?.addEventListener('play', player.onBiliPlay);
        button.addEventListener('click', () => closePlayer(true));
        video.addEventListener('timeupdate', () => feed(player));
        video.addEventListener('seeking', () => feed(player));
        video.addEventListener('waiting', () => updatePlayerMessage(player));
        video.addEventListener('error', () => {
            player.error = '离线视频解码失败';
            updatePlayerMessage(player);
        });
        source.addEventListener('sourceopen', () => initPlayer(player, startTime), { once: true });

        video.src = player.url;
        container.appendChild(overlay);
        updatePlayerMessage(player);
    }

    async function initPlayer(player, startTime) {
        const { job, source, video, biliVideo } = player;
        try {
            source.duration = Math.max(...Object.values(job.tracks).map(track => track.chunks.at(-1).endTime));
            for (const [kind, track] of Object.entries(job.tracks)) {
                const buffer = source.addSourceBuffer(track.mime);
                player.buffers[kind] = buffer;
                player.appended[kind] = new Set();
                await appendBuffer(buffer, track.init);
            }
            if (player.closed) return;
            if (biliVideo) {
                video.volume = biliVideo.volume;
                video.muted = biliVideo.muted;
                video.playbackRate = biliVideo.playbackRate || 1;
            }
            video.currentTime = startTime;
            player.ready = true;
            await feed(player);
            video.focus();
            await video.play().catch(() => {
                player.message.textContent = '点击播放按钮继续观看';
            });
        } catch (error) {
            player.error = `离线播放失败：${error.message}`;
            updatePlayerMessage(player);
            console.warn('[B站离线缓存] 离线播放失败', error);
        }
    }

    function closePlayer(resumeOnline) {
        const player = State.player;
        if (!player) return;
        player.closed = true;
        State.player = null;

        const time = player.video.currentTime;
        player.video.pause();
        player.video.removeAttribute('src');
        player.video.load();
        URL.revokeObjectURL(player.url);
        player.overlay.remove();
        player.biliVideo?.removeEventListener('play', player.onBiliPlay);

        State.stallSince = 0;
        State.suppressUntil = Date.now() + Config.reopenSuppressMs;
        if (resumeOnline) {
            const biliVideo = findBiliVideo() || player.biliVideo;
            if (biliVideo) {
                biliVideo.currentTime = time;
                biliVideo.play()?.catch(() => {});
            }
        }
        scheduleCache(0);
    }

    // ---------- 断网检测 ----------

    function monitor() {
        renderBadge();

        if (State.player) {
            if (location.href !== State.player.href) closePlayer(false);
            else updatePlayerMessage(State.player);
            return;
        }

        const video = findBiliVideo();
        const job = State.job;
        if (!video || !job || Date.now() < State.suppressUntil) {
            State.stallSince = 0;
            return;
        }

        const now = Date.now();
        const ahead = bufferedAhead(video);
        if (!video.paused && ahead >= 0.5) State.lastPlayingAt = now;
        // 断网后 B 站播放器可能会自行暂停，所以刚刚还在播放的也算
        const wantsPlay = !video.paused || (!navigator.onLine && now - State.lastPlayingAt < 15000);
        if (video.ended || !wantsPlay || ahead >= 0.5) {
            State.stallSince = 0;
            return;
        }

        State.stallSince ||= now;
        const wait = navigator.onLine ? Config.stallSwitchMs : Config.offlineStallSwitchMs;
        if (now - State.stallSince >= wait && canPlayAt(job, video.currentTime)) {
            openPlayer(video.currentTime);
        }
    }

    installHooks();
    observeSegments();
    window.addEventListener('offline', () => requestExport(State.job));
    setInterval(monitor, 1000);
})();
