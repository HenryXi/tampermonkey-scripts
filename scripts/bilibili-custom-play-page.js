// ==UserScript==
// @name         B站自定义播放页
// @namespace    http://tampermonkey.net/
// @version      1.1.2
// @description  B站播放页定制：云端时间窗口、右侧推荐、结束页推荐、UP屏蔽、播放保护与乘法答题
// @author       You
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @grant        GM_xmlhttpRequest
// @connect      api.bilibili.com
// @connect      gitee.com
// @connect      raw.giteeusercontent.com
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    const INSTANCE_KEY = '__bilibiliCustomPlayPageLoaded';
    if (window[INSTANCE_KEY]) return;
    window[INSTANCE_KEY] = true;

    const Config = {
        cloudUrl: 'https://raw.giteeusercontent.com/beijiguangyong/config/raw/master/bilibili.json',
        cloudTimeout: 5000,
        defaultTargetUpMids: [
            '326427334', '254463269', '192063031', '26108626', '1537646108',
            '3546856531429665', '1423802684', '2000819931', '563396855'
        ],
        defaultBlockedUpMids: ['39977118', '1391326193', '3546954380348053', '6057259'],
        rightRecommendCount: 15,
        endRecommendCount: 6,
        minFollowerCount: 50000,
        uploaderPageSize: 30,
        uploaderRequestInterval: 1500,
        uploaderMaxRetries: 2,
        recommendationCacheKey: 'bilibili_custom_play_page_recommendation_cache',
        recommendationCacheTtl: 12 * 60 * 60 * 1000
    };

    const MULTIPLICATION_TABLE = (() => {
        const questions = [];
        for (let right = 1; right <= 9; right++) {
            for (let left = 1; left <= right; left++) {
                questions.push({ left, right, answer: left * right });
            }
        }
        return questions;
    })();

    const State = {
        cloudPromise: null,
        recommendations: [],
        currentBvid: null,
        allowedBvid: null,
        routeRunId: 0,
        endListenerVideo: null,
        miniObserver: null,
        routeObserver: null,
        routeInterval: null,
        routeTimer: null,
        playbackGateHandler: null,
        playerBlockObserver: null,
        playerBlockPlayHandler: null,
        playerBlockMessage: '',
        quizActive: false,
        quizStage: null,
        quizVideo: null,
        quizProgressInterval: null,
        quizPlayHandler: null,
        quizInteractionHandler: null,
        quizQuestion: null,
        quizBeforeCompleted: false,
        quizNextTime: 5 * 60,
        quizNeedsAnswer: false,
        quizOwnerMid: null,
        quizBvid: null,
        quizRunId: 0
    };

    function injectBaseStyles() {
        if (document.getElementById('custom-play-page-base-style')) return;
        const style = document.createElement('style');
        style.id = 'custom-play-page-base-style';
        style.textContent = `
            #bilibili-player .bpx-player-container[data-screen="mini"],
            #player_module .bpx-player-container[data-screen="mini"] {
                display: none !important;
            }
            #reco_list .rcmd-tab,
            #reco_list [class*="rcmd-tab"],
            #danmukuBox .rcmd-tab,
            #danmukuBox [class*="rcmd-tab"],
            #mirror-vdcon + .right-container .rcmd-tab,
            #mirror-vdcon + .right-container [class*="rcmd-tab"],
            .video-container-v1 .right-container .rcmd-tab,
            .video-container-v1 .right-container [class*="rcmd-tab"],
            .video-container .right-container .rcmd-tab,
            .video-container .right-container [class*="rcmd-tab"] {
                display: none !important;
            }
            .custom-play-page-right-root .video-page-card-small:not(.custom-play-page-card),
            .custom-play-page-right-root .rec-list,
            .custom-play-page-right-root .next-play,
            .custom-play-page-right-root [data-report*="related_rec"],
            .custom-play-page-right-root .rcmd-tab,
            .custom-play-page-right-root [class*="rcmd-tab"] {
                display: none !important;
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    const Log = {
        info: (...args) => console.log('[B站自定义播放页]', ...args),
        warn: (...args) => console.warn('[B站自定义播放页]', ...args),
        error: (...args) => console.error('[B站自定义播放页]', ...args)
    };

    const Http = {
        request(options) {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: options.method || 'GET',
                    url: options.url,
                    timeout: options.timeout || 10000,
                    headers: options.headers || {},
                    anonymous: options.anonymous ?? false,
                    onload: response => resolve(response),
                    ontimeout: () => reject(new Error('request timeout')),
                    onerror: error => reject(error)
                });
            });
        },

        async json(url, options = {}) {
            const response = await this.request({ ...options, url });
            const text = String(response.responseText || '').trim();
            if (text.startsWith('<!DOCTYPE') || text.startsWith('<html')) {
                throw new Error('response is html, not json');
            }
            return JSON.parse(text);
        },

        async text(url, options = {}) {
            const response = await this.request({ ...options, url });
            return String(response.responseText || '');
        }
    };

    const Util = {
        delay(ms) {
            return new Promise(resolve => setTimeout(resolve, ms));
        },

        escapeHtml(value) {
            return String(value || '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        },

        normalizeMidList(value) {
            if (!Array.isArray(value)) return null;
            const mids = value.map(item => String(item).trim()).filter(Boolean);
            return mids.length ? mids : null;
        },

        shuffle(array) {
            const result = [...array];
            for (let i = result.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [result[i], result[j]] = [result[j], result[i]];
            }
            return result;
        },

        formatCount(count) {
            if (count >= 10000) return (count / 10000).toFixed(1) + '万';
            return String(count || 0);
        },

        formatDuration(seconds) {
            const value = Number(seconds || 0);
            const minutes = Math.floor(value / 60);
            const rest = value % 60;
            return `${minutes}:${String(rest).padStart(2, '0')}`;
        },

        getBvid() {
            return location.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/)?.[1]
                || new URLSearchParams(location.search).get('bvid')?.match(/^BV[a-zA-Z0-9]+$/)?.[0]
                || null;
        }
    };

    const TimeWindow = {
        parse(value) {
            if (typeof value !== 'string') return null;
            const match = value.match(/^(\d{2}):(\d{2}):(\d{2})$/);
            if (!match) return null;
            const hours = Number(match[1]);
            const minutes = Number(match[2]);
            const seconds = Number(match[3]);
            if (hours > 23 || minutes > 59 || seconds > 59) return null;
            return hours * 3600 + minutes * 60 + seconds;
        },

        currentSeconds() {
            const now = new Date();
            return now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
        },

        state(cloudConfig) {
            const start = this.parse(cloudConfig?.playStartTime);
            const end = this.parse(cloudConfig?.playEndTime);
            if (start === null || end === null || start > end) {
                return { allow: true, reason: 'invalid_or_missing_time' };
            }
            const current = this.currentSeconds();
            const allow = current >= start && current <= end;
            return {
                allow,
                reason: allow ? 'in_window' : 'out_of_window',
                message: allow ? '' : (cloudConfig.message || '暂时无法访问')
            };
        }
    };

    const CloudConfig = {
        fallback() {
            return {
                targetUpMids: Config.defaultTargetUpMids,
                blockedUpMids: Config.defaultBlockedUpMids,
                message: ''
            };
        },

        parse(text) {
            try {
                const json = JSON.parse(String(text || '').trim());
                return {
                    playStartTime: json.playStartTime,
                    playEndTime: json.playEndTime,
                    message: json.message || json.reason || '',
                    targetUpMids: Util.normalizeMidList(json.targetUpMids ?? json.recommendUpMids ?? json.recommendedUpMids) || Config.defaultTargetUpMids,
                    blockedUpMids: Util.normalizeMidList(json.blockedUpMids ?? json.blockedMids) || Config.defaultBlockedUpMids
                };
            } catch (error) {
                Log.warn('云端配置不是有效 JSON，使用默认配置并允许播放', error);
                return this.fallback();
            }
        },

        async load() {
            if (State.cloudPromise) return State.cloudPromise;
            State.cloudPromise = (async () => {
                if (!Config.cloudUrl) return this.fallback();
                try {
                    const url = `${Config.cloudUrl}${Config.cloudUrl.includes('?') ? '&' : '?'}_=${Date.now()}`;
                    const text = await Http.text(url, {
                        timeout: Config.cloudTimeout,
                        headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' }
                    });
                    return this.parse(text);
                } catch (error) {
                    Log.warn('读取云端配置失败，使用默认配置并允许播放', error);
                    return this.fallback();
                }
            })();
            return State.cloudPromise;
        }
    };

    const RecommendationCache = {
        signature(mids) {
            return mids.join(',');
        },

        read(mids) {
            try {
                const cached = localStorage.getItem(Config.recommendationCacheKey);
                if (!cached) return null;
                const data = JSON.parse(cached);
                const fresh = Date.now() - Number(data.updatedAt || 0) < Config.recommendationCacheTtl;
                const sameTargets = data.signature === this.signature(mids);
                if (fresh && sameTargets && Array.isArray(data.videos) && data.videos.length) {
                    Log.info(`命中推荐视频缓存：${data.videos.length} 个`);
                    return data.videos;
                }
            } catch (error) {
                Log.warn('读取推荐缓存失败', error);
            }
            return null;
        },

        write(mids, videos) {
            if (!Array.isArray(videos) || !videos.length) return;
            try {
                localStorage.setItem(Config.recommendationCacheKey, JSON.stringify({
                    signature: this.signature(mids),
                    targetUpMids: mids,
                    videos,
                    updatedAt: Date.now()
                }));
                Log.info(`已缓存推荐视频：${videos.length} 个`);
            } catch (error) {
                Log.warn('写入推荐缓存失败', error);
            }
        }
    };

    // WBI签名相关
    const mixinKeyEncTab = [
        46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
        33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
        61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
        36, 20, 34, 44, 52
    ];

    // 获取混淆后的密钥
    function getMixinKey(orig) {
        return mixinKeyEncTab.map(n => orig[n]).join('').slice(0, 32);
    }

    // 对参数进行编码
    function encWbi(params, img_key, sub_key) {
        const mixin_key = getMixinKey(img_key + sub_key);
        const curr_time = Math.round(Date.now() / 1000);
        const chr_filter = /[!'()*]/g;

        Object.assign(params, { wts: curr_time });
        const query = Object.keys(params)
            .sort()
            .map(key => {
                const value = params[key].toString().replace(chr_filter, '');
                return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
            })
            .join('&');

        const wbi_sign = md5(query + mixin_key);
        return query + '&w_rid=' + wbi_sign;
    }

    // MD5实现
    function md5(string) {
        function md5_RotateLeft(lValue, iShiftBits) {
            return (lValue << iShiftBits) | (lValue >>> (32 - iShiftBits));
        }
        function md5_AddUnsigned(lX, lY) {
            var lX4, lY4, lX8, lY8, lResult;
            lX8 = (lX & 0x80000000);
            lY8 = (lY & 0x80000000);
            lX4 = (lX & 0x40000000);
            lY4 = (lY & 0x40000000);
            lResult = (lX & 0x3FFFFFFF) + (lY & 0x3FFFFFFF);
            if (lX4 & lY4) return (lResult ^ 0x80000000 ^ lX8 ^ lY8);
            if (lX4 | lY4) {
                if (lResult & 0x40000000) return (lResult ^ 0xC0000000 ^ lX8 ^ lY8);
                else return (lResult ^ 0x40000000 ^ lX8 ^ lY8);
            } else {
                return (lResult ^ lX8 ^ lY8);
            }
        }
        function md5_F(x, y, z) { return (x & y) | ((~x) & z); }
        function md5_G(x, y, z) { return (x & z) | (y & (~z)); }
        function md5_H(x, y, z) { return (x ^ y ^ z); }
        function md5_I(x, y, z) { return (y ^ (x | (~z))); }
        function md5_FF(a, b, c, d, x, s, ac) {
            a = md5_AddUnsigned(a, md5_AddUnsigned(md5_AddUnsigned(md5_F(b, c, d), x), ac));
            return md5_AddUnsigned(md5_RotateLeft(a, s), b);
        }
        function md5_GG(a, b, c, d, x, s, ac) {
            a = md5_AddUnsigned(a, md5_AddUnsigned(md5_AddUnsigned(md5_G(b, c, d), x), ac));
            return md5_AddUnsigned(md5_RotateLeft(a, s), b);
        }
        function md5_HH(a, b, c, d, x, s, ac) {
            a = md5_AddUnsigned(a, md5_AddUnsigned(md5_AddUnsigned(md5_H(b, c, d), x), ac));
            return md5_AddUnsigned(md5_RotateLeft(a, s), b);
        }
        function md5_II(a, b, c, d, x, s, ac) {
            a = md5_AddUnsigned(a, md5_AddUnsigned(md5_AddUnsigned(md5_I(b, c, d), x), ac));
            return md5_AddUnsigned(md5_RotateLeft(a, s), b);
        }
        function md5_ConvertToWordArray(string) {
            var lWordCount, lMessageLength = string.length, lNumberOfWords_temp1 = lMessageLength + 8,
                lNumberOfWords_temp2 = (lNumberOfWords_temp1 - (lNumberOfWords_temp1 % 64)) / 64,
                lNumberOfWords = (lNumberOfWords_temp2 + 1) * 16, lWordArray = Array(lNumberOfWords - 1),
                lBytePosition = 0, lByteCount = 0;
            while (lByteCount < lMessageLength) {
                lWordCount = (lByteCount - (lByteCount % 4)) / 4;
                lBytePosition = (lByteCount % 4) * 8;
                lWordArray[lWordCount] = (lWordArray[lWordCount] | (string.charCodeAt(lByteCount) << lBytePosition));
                lByteCount++;
            }
            lWordCount = (lByteCount - (lByteCount % 4)) / 4;
            lBytePosition = (lByteCount % 4) * 8;
            lWordArray[lWordCount] = lWordArray[lWordCount] | (0x80 << lBytePosition);
            lWordArray[lNumberOfWords - 2] = lMessageLength << 3;
            lWordArray[lNumberOfWords - 1] = lMessageLength >>> 29;
            return lWordArray;
        }
        function md5_WordToHex(lValue) {
            var WordToHexValue = "", WordToHexValue_temp = "", lByte, lCount;
            for (lCount = 0; lCount <= 3; lCount++) {
                lByte = (lValue >>> (lCount * 8)) & 255;
                WordToHexValue_temp = "0" + lByte.toString(16);
                WordToHexValue = WordToHexValue + WordToHexValue_temp.substr(WordToHexValue_temp.length - 2, 2);
            }
            return WordToHexValue;
        }
        function md5_Utf8Encode(string) {
            string = string.replace(/\r\n/g, "\n");
            var utftext = "";
            for (var n = 0; n < string.length; n++) {
                var c = string.charCodeAt(n);
                if (c < 128) {
                    utftext += String.fromCharCode(c);
                } else if ((c > 127) && (c < 2048)) {
                    utftext += String.fromCharCode((c >> 6) | 192);
                    utftext += String.fromCharCode((c & 63) | 128);
                } else {
                    utftext += String.fromCharCode((c >> 12) | 224);
                    utftext += String.fromCharCode(((c >> 6) & 63) | 128);
                    utftext += String.fromCharCode((c & 63) | 128);
                }
            }
            return utftext;
        }
        var x = Array(), k, AA, BB, CC, DD, a, b, c, d, S11 = 7, S12 = 12, S13 = 17, S14 = 22, S21 = 5, S22 = 9,
            S23 = 14, S24 = 20, S31 = 4, S32 = 11, S33 = 16, S34 = 23, S41 = 6, S42 = 10, S43 = 15, S44 = 21;
        string = md5_Utf8Encode(string);
        x = md5_ConvertToWordArray(string);
        a = 0x67452301; b = 0xEFCDAB89; c = 0x98BADCFE; d = 0x10325476;
        for (k = 0; k < x.length; k += 16) {
            AA = a; BB = b; CC = c; DD = d;
            a = md5_FF(a, b, c, d, x[k + 0], S11, 0xD76AA478);
            d = md5_FF(d, a, b, c, x[k + 1], S12, 0xE8C7B756);
            c = md5_FF(c, d, a, b, x[k + 2], S13, 0x242070DB);
            b = md5_FF(b, c, d, a, x[k + 3], S14, 0xC1BDCEEE);
            a = md5_FF(a, b, c, d, x[k + 4], S11, 0xF57C0FAF);
            d = md5_FF(d, a, b, c, x[k + 5], S12, 0x4787C62A);
            c = md5_FF(c, d, a, b, x[k + 6], S13, 0xA8304613);
            b = md5_FF(b, c, d, a, x[k + 7], S14, 0xFD469501);
            a = md5_FF(a, b, c, d, x[k + 8], S11, 0x698098D8);
            d = md5_FF(d, a, b, c, x[k + 9], S12, 0x8B44F7AF);
            c = md5_FF(c, d, a, b, x[k + 10], S13, 0xFFFF5BB1);
            b = md5_FF(b, c, d, a, x[k + 11], S14, 0x895CD7BE);
            a = md5_FF(a, b, c, d, x[k + 12], S11, 0x6B901122);
            d = md5_FF(d, a, b, c, x[k + 13], S12, 0xFD987193);
            c = md5_FF(c, d, a, b, x[k + 14], S13, 0xA679438E);
            b = md5_FF(b, c, d, a, x[k + 15], S14, 0x49B40821);
            a = md5_GG(a, b, c, d, x[k + 1], S21, 0xF61E2562);
            d = md5_GG(d, a, b, c, x[k + 6], S22, 0xC040B340);
            c = md5_GG(c, d, a, b, x[k + 11], S23, 0x265E5A51);
            b = md5_GG(b, c, d, a, x[k + 0], S24, 0xE9B6C7AA);
            a = md5_GG(a, b, c, d, x[k + 5], S21, 0xD62F105D);
            d = md5_GG(d, a, b, c, x[k + 10], S22, 0x2441453);
            c = md5_GG(c, d, a, b, x[k + 15], S23, 0xD8A1E681);
            b = md5_GG(b, c, d, a, x[k + 4], S24, 0xE7D3FBC8);
            a = md5_GG(a, b, c, d, x[k + 9], S21, 0x21E1CDE6);
            d = md5_GG(d, a, b, c, x[k + 14], S22, 0xC33707D6);
            c = md5_GG(c, d, a, b, x[k + 3], S23, 0xF4D50D87);
            b = md5_GG(b, c, d, a, x[k + 8], S24, 0x455A14ED);
            a = md5_GG(a, b, c, d, x[k + 13], S21, 0xA9E3E905);
            d = md5_GG(d, a, b, c, x[k + 2], S22, 0xFCEFA3F8);
            c = md5_GG(c, d, a, b, x[k + 7], S23, 0x676F02D9);
            b = md5_GG(b, c, d, a, x[k + 12], S24, 0x8D2A4C8A);
            a = md5_HH(a, b, c, d, x[k + 5], S31, 0xFFFA3942);
            d = md5_HH(d, a, b, c, x[k + 8], S32, 0x8771F681);
            c = md5_HH(c, d, a, b, x[k + 11], S33, 0x6D9D6122);
            b = md5_HH(b, c, d, a, x[k + 14], S34, 0xFDE5380C);
            a = md5_HH(a, b, c, d, x[k + 1], S31, 0xA4BEEA44);
            d = md5_HH(d, a, b, c, x[k + 4], S32, 0x4BDECFA9);
            c = md5_HH(c, d, a, b, x[k + 7], S33, 0xF6BB4B60);
            b = md5_HH(b, c, d, a, x[k + 10], S34, 0xBEBFBC70);
            a = md5_HH(a, b, c, d, x[k + 13], S31, 0x289B7EC6);
            d = md5_HH(d, a, b, c, x[k + 0], S32, 0xEAA127FA);
            c = md5_HH(c, d, a, b, x[k + 3], S33, 0xD4EF3085);
            b = md5_HH(b, c, d, a, x[k + 6], S34, 0x4881D05);
            a = md5_HH(a, b, c, d, x[k + 9], S31, 0xD9D4D039);
            d = md5_HH(d, a, b, c, x[k + 12], S32, 0xE6DB99E5);
            c = md5_HH(c, d, a, b, x[k + 15], S33, 0x1FA27CF8);
            b = md5_HH(b, c, d, a, x[k + 2], S34, 0xC4AC5665);
            a = md5_II(a, b, c, d, x[k + 0], S41, 0xF4292244);
            d = md5_II(d, a, b, c, x[k + 7], S42, 0x432AFF97);
            c = md5_II(c, d, a, b, x[k + 14], S43, 0xAB9423A7);
            b = md5_II(b, c, d, a, x[k + 5], S44, 0xFC93A039);
            a = md5_II(a, b, c, d, x[k + 12], S41, 0x655B59C3);
            d = md5_II(d, a, b, c, x[k + 3], S42, 0x8F0CCC92);
            c = md5_II(c, d, a, b, x[k + 10], S43, 0xFFEFF47D);
            b = md5_II(b, c, d, a, x[k + 1], S44, 0x85845DD1);
            a = md5_II(a, b, c, d, x[k + 8], S41, 0x6FA87E4F);
            d = md5_II(d, a, b, c, x[k + 15], S42, 0xFE2CE6E0);
            c = md5_II(c, d, a, b, x[k + 6], S43, 0xA3014314);
            b = md5_II(b, c, d, a, x[k + 13], S44, 0x4E0811A1);
            a = md5_II(a, b, c, d, x[k + 4], S41, 0xF7537E82);
            d = md5_II(d, a, b, c, x[k + 11], S42, 0xBD3AF235);
            c = md5_II(c, d, a, b, x[k + 2], S43, 0x2AD7D2BB);
            b = md5_II(b, c, d, a, x[k + 9], S44, 0xEB86D391);
            a = md5_AddUnsigned(a, AA); b = md5_AddUnsigned(b, BB);
            c = md5_AddUnsigned(c, CC); d = md5_AddUnsigned(d, DD);
        }
        return (md5_WordToHex(a) + md5_WordToHex(b) + md5_WordToHex(c) + md5_WordToHex(d)).toLowerCase();
    }

    const BiliApi = {
        commonHeaders: {
            'Referer': 'https://www.bilibili.com',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'application/json, text/plain, */*',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
        },

        async getWbiKeys() {
            const data = await Http.json('https://api.bilibili.com/x/web-interface/nav', {
                headers: this.commonHeaders,
                anonymous: false
            });
            if (data.code !== 0 || !data.data?.wbi_img) {
                throw new Error('获取 WBI 密钥失败: ' + (data.message || data.code));
            }
            const imgUrl = data.data.wbi_img.img_url;
            const subUrl = data.data.wbi_img.sub_url;
            return {
                img_key: imgUrl.substring(imgUrl.lastIndexOf('/') + 1, imgUrl.lastIndexOf('.')),
                sub_key: subUrl.substring(subUrl.lastIndexOf('/') + 1, subUrl.lastIndexOf('.'))
            };
        },

        async fetchUploaderVideos(mid, wbiKeys, retryCount = 0) {
            const params = {
                mid,
                ps: Config.uploaderPageSize,
                tid: 0,
                pn: 1,
                keyword: '',
                order: 'pubdate',
                platform: 'web',
                web_location: 1550101,
                order_avoided: true
            };
            const query = encWbi(params, wbiKeys.img_key, wbiKeys.sub_key);
            const url = `https://api.bilibili.com/x/space/wbi/arc/search?${query}`;
            const data = await Http.json(url, {
                headers: { ...this.commonHeaders, 'Origin': 'https://www.bilibili.com' },
                anonymous: false
            });

            if (data.code === 0 && data.data?.list?.vlist) return data.data.list.vlist;
            if (String(data.message || '').includes('banned') && retryCount < Config.uploaderMaxRetries) {
                const retryDelay = 3000 * (retryCount + 1);
                Log.warn(`UP主 ${mid} 请求被拦截，${retryDelay}ms 后重试`);
                await Util.delay(retryDelay);
                return this.fetchUploaderVideos(mid, wbiKeys, retryCount + 1);
            }
            Log.warn(`获取 UP主 ${mid} 视频失败`, data.message || data.code);
            return [];
        },

        async fetchCurrentVideoOwnerMid(bvid) {
            try {
                const data = await Http.json(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
                    headers: this.commonHeaders,
                    anonymous: false
                });
                return data.code === 0 && data.data?.owner ? String(data.data.owner.mid) : null;
            } catch (error) {
                Log.warn('获取当前视频 UP 主失败', error);
                return null;
            }
        },

        async fetchUploaderFollower(mid) {
            try {
                const data = await Http.json(`https://api.bilibili.com/x/relation/stat?vmid=${mid}`, {
                    headers: this.commonHeaders,
                    anonymous: false
                });
                const follower = Number(data.code === 0 && data.data ? data.data.follower : NaN);
                return Number.isFinite(follower) ? follower : null;
            } catch (error) {
                Log.warn('获取 UP 主粉丝数失败', error);
                return null;
            }
        }
    };

    const Dom = {
        isHeaderElement(element) {
            if (!element) return false;
            const headerSelector = '.bili-header, .bili-header__bar, .right-entry, [class*="right-entry"], [class*="rightEntry"]';
            return Boolean(element.matches?.(headerSelector) || element.closest?.(headerSelector) || element.querySelector?.(headerSelector));
        },

        playerRoot() {
            return document.querySelector('#bilibili-player, #player_module, .bpx-player-container');
        },

        playerVideo() {
            return this.playerRoot()?.querySelector('video') || document.querySelector('video');
        },

        safeRightContainer() {
            const selectors = [
                '#reco_list',
                '#danmukuBox',
                '#mirror-vdcon + .right-container',
                '.video-container-v1 .right-container',
                '.video-container .right-container',
                '.right-container-inner'
            ];
            for (const selector of selectors) {
                for (const element of document.querySelectorAll(selector)) {
                    if (this.isHeaderElement(element)) continue;
                    const rect = element.getBoundingClientRect();
                    const looksRightSide = rect.width > 220 && rect.left > window.innerWidth * 0.35;
                    const isKnownRightRoot = ['reco_list', 'danmukuBox'].includes(element.id) || element.classList.contains('right-container') || element.classList.contains('right-container-inner');
                    const hasRecommendContent = element.id === 'reco_list' || element.querySelector('.video-page-card-small, .rec-list, .next-play, [data-report*="related_rec"]');
                    const hasRenderedLayout = rect.width > 0 && rect.height > 0;
                    if ((looksRightSide || (isKnownRightRoot && hasRenderedLayout)) && (hasRecommendContent || isKnownRightRoot)) {
                        return element.querySelector('#reco_list') || element;
                    }
                }
            }
            return null;
        },

        waitFor(check, { timeout = 10000, interval = 300 } = {}) {
            return new Promise(resolve => {
                const start = Date.now();
                const timer = setInterval(() => {
                    const value = check();
                    if (value) {
                        clearInterval(timer);
                        resolve(value);
                    } else if (Date.now() - start >= timeout) {
                        clearInterval(timer);
                        resolve(null);
                    }
                }, interval);
            });
        }
    };

    const PlaybackGuard = {
        showCloudBlock(message) {
            let mask = document.getElementById('custom-play-page-cloud-block');
            if (!mask) {
                mask = document.createElement('div');
                mask.id = 'custom-play-page-cloud-block';
                mask.style.cssText = [
                    'position:fixed', 'inset:0', 'width:100vw', 'height:100vh',
                    'z-index:2147483647', 'background:linear-gradient(135deg,#111827 0%,#030712 100%)',
                    'color:#e5e7eb', 'display:flex', 'align-items:center', 'justify-content:center',
                    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
                ].join(';');
                document.documentElement.appendChild(mask);
            }
            mask.innerHTML = `
                <div style="box-sizing:border-box;width:min(520px,calc(100vw - 48px));padding:42px 36px;border-radius:24px;background:rgba(17,24,39,.92);border:1px solid rgba(148,163,184,.25);box-shadow:0 24px 80px rgba(0,0,0,.45);text-align:center;">
                    <div style="font-size:64px;line-height:1;margin-bottom:22px;">⏸️</div>
                    <div style="font-size:26px;font-weight:700;margin-bottom:12px;color:#f9fafb;">暂时无法访问</div>
                    <div style="font-size:15px;line-height:1.8;color:#cbd5e1;">${Util.escapeHtml(message || '暂时无法访问')}</div>
                </div>
            `;
            if (!document.documentElement.dataset.customPlayPagePreviousOverflow) {
                document.documentElement.dataset.customPlayPagePreviousOverflow = document.documentElement.style.overflow || ' ';
            }
            if (document.body && !document.body.dataset.customPlayPagePreviousOverflow) {
                document.body.dataset.customPlayPagePreviousOverflow = document.body.style.overflow || ' ';
            }
            document.documentElement.style.overflow = 'hidden';
            if (document.body) document.body.style.overflow = 'hidden';
            this.pauseVideo();
        },

        removeCloudBlock() {
            document.getElementById('custom-play-page-cloud-block')?.remove();
            if (document.documentElement.dataset.customPlayPagePreviousOverflow) {
                document.documentElement.style.overflow = document.documentElement.dataset.customPlayPagePreviousOverflow === ' ' ? '' : document.documentElement.dataset.customPlayPagePreviousOverflow;
                delete document.documentElement.dataset.customPlayPagePreviousOverflow;
            }
            if (document.body?.dataset.customPlayPagePreviousOverflow) {
                document.body.style.overflow = document.body.dataset.customPlayPagePreviousOverflow === ' ' ? '' : document.body.dataset.customPlayPagePreviousOverflow;
                delete document.body.dataset.customPlayPagePreviousOverflow;
            }
        },

        pauseVideo() {
            const video = Dom.playerVideo();
            if (video) this.freezeVideo(video);
        },

        freezeVideo(video) {
            if (!video) return;
            if (!video.dataset.customPlayPagePreviousMuted) {
                video.dataset.customPlayPagePreviousMuted = video.muted ? 'true' : 'false';
            }
            if (!video.dataset.customPlayPagePreviousVolume) {
                video.dataset.customPlayPagePreviousVolume = String(video.volume);
            }
            video.muted = true;
            video.pause();
        },

        releaseVideo(video) {
            if (!video) return;
            if (video.dataset.customPlayPagePreviousMuted) {
                video.muted = video.dataset.customPlayPagePreviousMuted === 'true';
                delete video.dataset.customPlayPagePreviousMuted;
            }
            if (video.dataset.customPlayPagePreviousVolume) {
                const previousVolume = Number(video.dataset.customPlayPagePreviousVolume);
                if (Number.isFinite(previousVolume)) video.volume = previousVolume;
                delete video.dataset.customPlayPagePreviousVolume;
            }
        },

        renderPlayerOverlay({ icon, title, message }) {
            const playerRoot = Dom.playerRoot();
            if (!playerRoot) return null;
            let overlay = document.getElementById('custom-play-page-player-block');
            if (overlay && overlay.parentElement !== playerRoot) {
                overlay.remove();
                overlay = null;
            }
            if (!overlay) {
                const currentPosition = getComputedStyle(playerRoot).position;
                if (currentPosition === 'static') {
                    playerRoot.style.position = 'relative';
                    playerRoot.dataset.customPlayPagePositionFixed = 'true';
                }
                overlay = document.createElement('div');
                overlay.id = 'custom-play-page-player-block';
                overlay.style.cssText = 'position:absolute;inset:0;background:#0a0a0a;display:flex;align-items:center;justify-content:center;z-index:999999;';
                playerRoot.appendChild(overlay);
            }
            overlay.innerHTML = `
                <div style="text-align:center;color:#999;user-select:none;">
                    <div style="font-size:64px;margin-bottom:16px;opacity:.4;">${icon}</div>
                    <div style="font-size:20px;font-weight:bold;color:#ccc;margin-bottom:8px;">${Util.escapeHtml(title)}</div>
                    <div style="font-size:14px;color:#666;">${Util.escapeHtml(message)}</div>
                </div>
            `;
            return overlay;
        },

        showCheckingBlock() {
            return this.renderPlayerOverlay({
                icon: '⏳',
                title: '正在检查视频状态',
                message: '请稍候，正在确认该视频是否可以播放'
            });
        },

        showPlayerBlock(message) {
            const blockMessage = message || '根据相关规定，该视频无法播放';
            this.renderPlayerOverlay({
                icon: '📭',
                title: '视频已下架',
                message: blockMessage
            });
            this.startPlayerBlockGuard(blockMessage);
        },

        startPlayerBlockGuard(message) {
            State.playerBlockMessage = message;
            if (!State.playerBlockPlayHandler) {
                State.playerBlockPlayHandler = event => {
                    if (State.playerBlockMessage && event.target?.tagName === 'VIDEO') {
                        this.freezeVideo(event.target);
                    }
                };
                document.addEventListener('play', State.playerBlockPlayHandler, true);
            }
            if (!State.playerBlockObserver) {
                State.playerBlockObserver = new MutationObserver(() => this.enforcePlayerBlock());
                State.playerBlockObserver.observe(document.documentElement, { childList: true, subtree: true });
            }
            this.enforcePlayerBlock();
        },

        enforcePlayerBlock() {
            if (!State.playerBlockMessage) return;
            const playerRoot = Dom.playerRoot();
            const overlay = document.getElementById('custom-play-page-player-block');
            if (playerRoot && overlay?.parentElement !== playerRoot) {
                this.renderPlayerOverlay({
                    icon: '📭',
                    title: '视频已下架',
                    message: State.playerBlockMessage
                });
            }
            document.querySelectorAll('video').forEach(video => this.freezeVideo(video));
        },

        stopPlayerBlockGuard() {
            if (State.playerBlockPlayHandler) {
                document.removeEventListener('play', State.playerBlockPlayHandler, true);
                State.playerBlockPlayHandler = null;
            }
            State.playerBlockObserver?.disconnect();
            State.playerBlockObserver = null;
            State.playerBlockMessage = '';
        },

        removePlayerBlock() {
            this.stopPlayerBlockGuard();
            document.getElementById('custom-play-page-player-block')?.remove();
            const playerRoot = Dom.playerRoot();
            if (playerRoot?.dataset.customPlayPagePositionFixed === 'true') {
                playerRoot.style.position = '';
                delete playerRoot.dataset.customPlayPagePositionFixed;
            }
        },

        cleanupFrozenVideos() {
            document.querySelectorAll('video[data-custom-play-page-previous-muted], video[data-custom-play-page-previous-volume]').forEach(video => this.releaseVideo(video));
        },

        async run(cloudConfig) {
            const bvid = Util.getBvid();
            if (!bvid) return { allow: false, reason: 'missing_bvid' };

            const playbackState = TimeWindow.state(cloudConfig);
            if (!playbackState.allow) {
                this.showCloudBlock(playbackState.message);
                return { allow: false, reason: playbackState.reason };
            }
            this.removeCloudBlock();

            const video = Dom.playerVideo();
            this.freezeVideo(video);

            const ownerMid = await BiliApi.fetchCurrentVideoOwnerMid(bvid);
            if (Util.getBvid() !== bvid) return { allow: false, reason: 'route_changed' };
            if (!ownerMid) {
                this.showPlayerBlock();
                return { allow: false, reason: 'missing_owner', ownerMid: null, needsQuiz: false };
            }

            const blockedMids = cloudConfig.blockedUpMids || Config.defaultBlockedUpMids;
            let shouldShowRemoved = blockedMids.includes(ownerMid);
            if (!shouldShowRemoved) {
                const follower = await BiliApi.fetchUploaderFollower(ownerMid);
                if (Util.getBvid() !== bvid) return { allow: false, reason: 'route_changed' };
                shouldShowRemoved = follower === null || follower < Config.minFollowerCount;
            }

            if (shouldShowRemoved) {
                this.showPlayerBlock();
                return { allow: false, reason: 'removed', ownerMid, needsQuiz: false };
            }

            this.removePlayerBlock();
            this.releaseVideo(video);
            const targetMids = cloudConfig.targetUpMids || Config.defaultTargetUpMids;
            return {
                allow: true,
                reason: 'allowed',
                ownerMid,
                needsQuiz: !targetMids.includes(ownerMid)
            };
        }
    };

    const PrePlaybackCheck = {
        start(runId, bvid) {
            let active = true;
            let observer = null;
            const onPlay = event => {
                if (!active || runId !== State.routeRunId || Util.getBvid() !== bvid || event.target?.tagName !== 'VIDEO') return;
                PlaybackGuard.freezeVideo(event.target);
            };
            document.addEventListener('play', onPlay, true);
            const rootPromise = Dom.waitFor(() => Dom.playerRoot(), { timeout: 10000, interval: 50 }).then(root => {
                if (active && root && runId === State.routeRunId && Util.getBvid() === bvid) {
                    PlaybackGuard.showCheckingBlock();
                    observer = new MutationObserver(() => {
                        if (active && runId === State.routeRunId && Util.getBvid() === bvid) PlaybackGuard.freezeVideo(Dom.playerVideo());
                    });
                    observer.observe(root, { childList: true, subtree: true });
                }
                return root;
            });
            const videoPromise = Dom.waitFor(() => Dom.playerVideo(), { timeout: 10000, interval: 50 }).then(video => {
                if (active && video && runId === State.routeRunId && Util.getBvid() === bvid) PlaybackGuard.freezeVideo(video);
                return video;
            });
            return {
                rootPromise,
                videoPromise,
                stop() {
                    active = false;
                    document.removeEventListener('play', onPlay, true);
                    observer?.disconnect();
                    observer = null;
                }
            };
        }
    };

    const PlaybackGate = {
        start() {
            if (State.playbackGateHandler) return;
            State.playbackGateHandler = event => {
                const bvid = Util.getBvid();
                if ((!bvid || State.allowedBvid !== bvid) && event.target?.tagName === 'VIDEO') {
                    PlaybackGuard.freezeVideo(event.target);
                }
            };
            document.addEventListener('play', State.playbackGateHandler, true);
        },

        reset() {
            State.allowedBvid = null;
            PlaybackGuard.pauseVideo();
        },

        allow(bvid) {
            if (Util.getBvid() !== bvid) return;
            State.allowedBvid = bvid;
            PlaybackGuard.cleanupFrozenVideos();
        }
    };

    const QuizGate = {
        start(runId, bvid, ownerMid, cloudConfig) {
            this.stop();
            const targetMids = cloudConfig.targetUpMids || Config.defaultTargetUpMids;
            State.quizRunId = runId;
            State.quizBvid = bvid;
            State.quizOwnerMid = ownerMid;
            State.quizNeedsAnswer = !targetMids.includes(String(ownerMid));
            State.quizBeforeCompleted = false;
            State.quizNextTime = 5 * 60;
            if (!State.quizNeedsAnswer) return false;

            this.bindPlayGuard(runId, bvid);
            this.showQuestion('before');
            return true;
        },

        bindPlayGuard(runId, bvid) {
            State.quizPlayHandler = event => {
                if (!State.quizActive || runId !== State.routeRunId || Util.getBvid() !== bvid) return;
                if (event.target?.tagName === 'VIDEO') {
                    event.preventDefault();
                    PlaybackGuard.freezeVideo(event.target);
                }
            };
            State.quizInteractionHandler = event => {
                if (!State.quizActive || event.target?.closest('#custom-play-page-quiz-mask')) return;
                event.preventDefault();
                event.stopPropagation();
            };
            document.addEventListener('play', State.quizPlayHandler, true);
            ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'keydown'].forEach(type => {
                document.addEventListener(type, State.quizInteractionHandler, true);
            });
        },

        showQuestion(stage) {
            if (stage === 'before' && State.quizBeforeCompleted) return;
            State.quizActive = true;
            State.quizStage = stage;
            const questionIndex = Math.floor(Math.random() * MULTIPLICATION_TABLE.length);
            State.quizQuestion = MULTIPLICATION_TABLE[questionIndex];
            PlaybackGuard.freezeVideo(Dom.playerVideo());
            let mask = document.getElementById('custom-play-page-quiz-mask');
            if (!mask) {
                mask = document.createElement('div');
                mask.id = 'custom-play-page-quiz-mask';
                mask.style.cssText = [
                    'position:fixed', 'inset:0', 'width:100vw', 'height:100vh',
                    'z-index:2147483646', 'background:rgba(3,7,18,.94)',
                    'display:flex', 'align-items:center', 'justify-content:center',
                    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
                    'pointer-events:auto', 'user-select:none'
                ].join(';');
                document.documentElement.appendChild(mask);
            }
            mask.innerHTML = `
                <form id="custom-play-page-quiz-form" style="box-sizing:border-box;width:min(460px,calc(100vw - 40px));padding:36px 30px;border-radius:22px;background:#111827;border:1px solid rgba(148,163,184,.3);box-shadow:0 24px 80px rgba(0,0,0,.55);text-align:center;color:#f9fafb;user-select:text;">
                    <div style="font-size:42px;line-height:1;margin-bottom:16px;">✏️</div>
                    <div style="font-size:24px;font-weight:700;margin-bottom:10px;">乘法口诀练习</div>
                    <div style="font-size:15px;color:#cbd5e1;margin-bottom:24px;">答对后视频会自动继续播放</div>
                    <div style="display:flex;align-items:center;justify-content:center;gap:10px;font-size:32px;font-weight:700;margin-bottom:22px;">
                        <span>${State.quizQuestion.left} × ${State.quizQuestion.right} =</span>
                        <input id="custom-play-page-quiz-input" inputmode="numeric" autocomplete="off" aria-label="乘法题答案" style="width:86px;padding:8px 10px;border:2px solid #64748b;border-radius:8px;background:#f8fafc;color:#111827;font-size:28px;text-align:center;outline:none;" />
                    </div>
                    <button type="submit" style="width:100%;padding:11px 16px;border:0;border-radius:8px;background:#00aeec;color:white;font-size:16px;font-weight:700;cursor:pointer;">提交答案</button>
                    <div id="custom-play-page-quiz-error" style="min-height:22px;margin-top:12px;color:#f87171;font-size:14px;"></div>
                </form>
            `;
            const form = mask.querySelector('#custom-play-page-quiz-form');
            const input = mask.querySelector('#custom-play-page-quiz-input');
            form.addEventListener('submit', event => {
                event.preventDefault();
                this.submit(input, mask);
            });
            input.focus();
            this.lockPageScroll();
        },

        submit(input, mask) {
            const answer = Number(input.value.trim());
            const question = State.quizQuestion;
            if (!question || answer !== question.answer) {
                input.value = '';
                input.style.borderColor = '#ef4444';
                input.animate([
                    { transform: 'translateX(0)' }, { transform: 'translateX(-8px)' },
                    { transform: 'translateX(8px)' }, { transform: 'translateX(-5px)' },
                    { transform: 'translateX(0)' }
                ], { duration: 300 });
                mask.querySelector('#custom-play-page-quiz-error').textContent = '答案不正确，请再试一次';
                input.focus();
                return;
            }

            const stage = State.quizStage;
            if (stage === 'before') State.quizBeforeCompleted = true;
            State.quizActive = false;
            State.quizStage = null;
            State.quizQuestion = null;
            mask.remove();
            this.unlockPageScroll();
            const video = Dom.playerVideo();
            PlaybackGuard.releaseVideo(video);
            if (stage === 'before') {
                PlaybackGate.allow(State.quizBvid);
                MiniPlayerGuard.start();
            }
            video?.play().catch(() => {});
            if (stage === 'before') this.startProgressTracking(State.quizRunId, State.quizBvid);
        },

        startProgressTracking(runId, bvid) {
            clearInterval(State.quizProgressInterval);
            const check = () => {
                if (runId !== State.routeRunId || Util.getBvid() !== bvid || !State.quizNeedsAnswer || State.quizActive) return;
                const video = Dom.playerVideo();
                if (!video || !Number.isFinite(video.currentTime)) return;
                if (video.currentTime >= State.quizNextTime) {
                    State.quizNextTime = video.currentTime + 5 * 60;
                    this.showQuestion('minute');
                }
            };
            State.quizProgressInterval = setInterval(check, 500);
            check();
        },

        lockPageScroll() {
            if (!document.documentElement.dataset.customPlayPageQuizOverflow) {
                document.documentElement.dataset.customPlayPageQuizOverflow = document.documentElement.style.overflow || ' ';
            }
            if (document.body && !document.body.dataset.customPlayPageQuizOverflow) {
                document.body.dataset.customPlayPageQuizOverflow = document.body.style.overflow || ' ';
            }
            document.documentElement.style.overflow = 'hidden';
            if (document.body) document.body.style.overflow = 'hidden';
        },

        unlockPageScroll() {
            const htmlOverflow = document.documentElement.dataset.customPlayPageQuizOverflow;
            if (htmlOverflow) {
                document.documentElement.style.overflow = htmlOverflow === ' ' ? '' : htmlOverflow;
                delete document.documentElement.dataset.customPlayPageQuizOverflow;
            }
            const bodyOverflow = document.body?.dataset.customPlayPageQuizOverflow;
            if (bodyOverflow) {
                document.body.style.overflow = bodyOverflow === ' ' ? '' : bodyOverflow;
                delete document.body.dataset.customPlayPageQuizOverflow;
            }
        },

        stop() {
            State.quizActive = false;
            State.quizStage = null;
            State.quizQuestion = null;
            State.quizNeedsAnswer = false;
            State.quizNextTime = 5 * 60;
            State.quizOwnerMid = null;
            State.quizBvid = null;
            State.quizRunId = 0;
            clearInterval(State.quizProgressInterval);
            State.quizProgressInterval = null;
            if (State.quizPlayHandler) document.removeEventListener('play', State.quizPlayHandler, true);
            if (State.quizInteractionHandler) {
                ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'keydown'].forEach(type => {
                    document.removeEventListener(type, State.quizInteractionHandler, true);
                });
            }
            State.quizPlayHandler = null;
            State.quizInteractionHandler = null;
            document.getElementById('custom-play-page-quiz-mask')?.remove();
            this.unlockPageScroll();
        }
    };

    const RightRecommendations = {
        start(videos, runId, bvid) {
            this.stop();
            const tryInject = () => {
                if (runId !== State.routeRunId || Util.getBvid() !== bvid || !this.activeVideos) {
                    this.stop();
                    return;
                }
                const container = Dom.safeRightContainer();
                if (!container) return;
                if (!container.querySelector('.custom-play-page-right-section')) {
                    this.inject(this.activeVideos);
                }
            };

            this.activeVideos = videos;
            this.rightRunId = runId;
            this.rightBvid = bvid;
            tryInject();

            if (document.body) {
                this.observer = new MutationObserver(() => {
                    clearTimeout(this.observerTimer);
                    this.observerTimer = setTimeout(tryInject, 200);
                });
                this.observer.observe(document.body, { childList: true, subtree: true });
            }
            this.retryTimer = setInterval(tryInject, 1000);
        },

        stop() {
            this.observer?.disconnect();
            this.observer = null;
            clearTimeout(this.observerTimer);
            clearInterval(this.retryTimer);
            this.retryTimer = null;
            this.activeVideos = null;
        },

        cleanup() {
            document.querySelectorAll('.custom-play-page-right-section').forEach(element => element.remove());
            document.querySelectorAll('[data-custom-play-page-hidden="true"]').forEach(element => {
                element.style.display = element.dataset.customPlayPagePreviousDisplay || '';
                delete element.dataset.customPlayPageHidden;
                delete element.dataset.customPlayPagePreviousDisplay;
            });
            document.querySelectorAll('.custom-play-page-right-root').forEach(element => {
                element.classList.remove('custom-play-page-right-root');
            });
        },

        inject(videos) {
            const container = Dom.safeRightContainer();
            if (!container) {
                Log.warn('未找到安全的右侧推荐容器，跳过右侧推荐渲染');
                return false;
            }
            if (Dom.isHeaderElement(container)) return false;
            if (container.querySelector('.custom-play-page-right-section')) return true;

            this.cleanup();
            container.classList.add('custom-play-page-right-root');
            container.querySelectorAll('.video-page-card-small:not(.custom-play-page-card), .rec-list, .next-play, [data-report*="related_rec"], .rcmd-tab, [class*="rcmd-tab"]').forEach(element => {
                if (!Dom.isHeaderElement(element)) {
                    element.dataset.customPlayPageHidden = 'true';
                    element.dataset.customPlayPagePreviousDisplay = element.style.display || '';
                    element.style.display = 'none';
                }
            });

            const section = document.createElement('div');
            section.className = 'custom-play-page-right-section';
            section.style.cssText = 'margin-bottom:20px;';
            const title = document.createElement('div');
            title.style.cssText = 'font-size:16px;font-weight:bold;margin-bottom:12px;color:#212121;display:flex;align-items:center;gap:8px;';
            title.innerHTML = '<span style="color:#00a1d6;">★</span> 为你精选';
            section.appendChild(title);

            Util.shuffle(videos).slice(0, Config.rightRecommendCount).forEach(video => section.appendChild(this.createCard(video)));
            container.insertBefore(section, container.firstChild);
            Log.info('右侧自定义推荐已渲染');
            return true;
        },

        createCard(video) {
            const href = `https://www.bilibili.com/video/${video.bvid}`;
            const card = document.createElement('a');
            card.className = 'video-page-card-small custom-play-page-card';
            card.href = href;
            card.style.cssText = 'display:block;margin-bottom:12px;cursor:pointer;border:2px solid #00a1d6;border-radius:4px;padding:4px;background:#f0f9ff;text-decoration:none;color:inherit;';
            card.innerHTML = `
                <div style="display:flex;">
                    <div style="position:relative;width:160px;height:90px;flex-shrink:0;border-radius:4px;overflow:hidden;background:#eee;">
                        <img src="${video.pic}@160w_90h_1c.webp" style="width:100%;height:100%;object-fit:cover;" />
                        <div style="position:absolute;bottom:4px;right:4px;background:rgba(0,0,0,.7);color:white;padding:2px 4px;border-radius:2px;font-size:12px;">${Util.formatDuration(video.length || 0)}</div>
                    </div>
                    <div style="flex:1;margin-left:8px;min-width:0;display:flex;flex-direction:column;justify-content:space-between;">
                        <div style="font-size:13px;line-height:18px;max-height:36px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-all;color:#212121;font-weight:500;">${Util.escapeHtml(video.title)}</div>
                        <div style="font-size:12px;color:#999;">
                            <div style="margin-bottom:2px;">${Util.escapeHtml(video.author)}</div>
                            <div><span>▶ ${Util.formatCount(video.play)}</span><span style="margin-left:8px;">💬 ${Util.formatCount(video.comment)}</span></div>
                        </div>
                    </div>
                </div>
            `;
            return card;
        }
    };

    const EndScreenRecommendations = {
        bind(videos) {
            const video = document.querySelector('video');
            if (!video || State.endListenerVideo === video) return;
            State.endListenerVideo = video;
            video.addEventListener('ended', () => this.renderWhenReady(videos));
        },

        async renderWhenReady(videos) {
            const container = await Dom.waitFor(() => this.findContainer(), { timeout: 5000, interval: 300 });
            if (!container) {
                Log.warn('未找到播放器结束页推荐容器');
                return;
            }
            container.innerHTML = '';
            container.classList.add('custom-play-page-end-section');
            Util.shuffle(videos).slice(0, Config.endRecommendCount).forEach(video => {
                const card = document.createElement('a');
                card.className = 'bpx-player-ending-related-item custom-play-page-end-card';
                card.href = `https://www.bilibili.com/video/${video.bvid}`;
                card.innerHTML = `
                    <div class="bpx-player-ending-related-item-img"><img src="${video.pic}@320w_200h_1c.webp" style="width:100%;height:100%;object-fit:cover;" /></div>
                    <div class="bpx-player-ending-related-item-title">${Util.escapeHtml(String(video.title || '').slice(0, 14))}</div>
                `;
                container.appendChild(card);
            });
            Log.info('播放器结束页推荐已替换');
        },

        findContainer() {
            const root = Dom.playerRoot();
            if (!root) return null;
            const selectors = ['.bpx-player-ending-related', '.bpx-player-ending-content', '.bpx-player-ending-panel', '.bpx-player-ending'];
            for (const selector of selectors) {
                const element = root.querySelector(selector);
                if (element) return element;
            }
            return null;
        }
    };

    const MiniPlayerGuard = {
        start() {
            const root = Dom.playerRoot();
            if (!root || State.miniObserver) return;
            const normalize = () => {
                root.querySelectorAll('.bpx-player-container[data-screen="mini"]').forEach(player => {
                    player.dataset.screen = 'normal';
                    player.style.removeProperty('right');
                    player.style.removeProperty('bottom');
                    player.style.removeProperty('position');
                });
            };
            State.miniObserver = new MutationObserver(normalize);
            State.miniObserver.observe(root, { subtree: true, attributes: true, attributeFilter: ['data-screen'] });
            normalize();
        },

        stop() {
            State.miniObserver?.disconnect();
            State.miniObserver = null;
        }
    };

    const App = {
        async loadRecommendations(cloudConfig) {
            const targetMids = cloudConfig.targetUpMids || Config.defaultTargetUpMids;
            const cached = RecommendationCache.read(targetMids);
            if (cached) return cached;

            try {
                const wbiKeys = await BiliApi.getWbiKeys();
                const allVideos = [];
                for (let index = 0; index < targetMids.length; index++) {
                    const mid = targetMids[index];
                    Log.info(`获取 UP主 ${mid} 视频 (${index + 1}/${targetMids.length})`);
                    const videos = await BiliApi.fetchUploaderVideos(mid, wbiKeys);
                    allVideos.push(...videos);
                    if (index < targetMids.length - 1) await Util.delay(Config.uploaderRequestInterval);
                }
                if (allVideos.length) RecommendationCache.write(targetMids, allVideos);
                return allVideos;
            } catch (error) {
                Log.warn('加载推荐视频失败，跳过右侧推荐渲染', error);
                return [];
            }
        },

        async renderRecommendations(runId, bvid, cloudConfig) {
            const videos = await this.loadRecommendations(cloudConfig);
            if (runId !== State.routeRunId || Util.getBvid() !== bvid || !videos.length) return;
            State.recommendations = videos;
            await Dom.waitFor(() => RightRecommendations.inject(videos), { timeout: 10000, interval: 500 });
            if (runId !== State.routeRunId || Util.getBvid() !== bvid) return;
            RightRecommendations.start(videos, runId, bvid);
            EndScreenRecommendations.bind(videos);
        },

        async run() {
            const bvid = Util.getBvid();
            if (!bvid) return;
            State.currentBvid = bvid;
            PlaybackGate.reset();
            const runId = ++State.routeRunId;
            Log.info('启动播放页定制逻辑');
            const precheck = PrePlaybackCheck.start(runId, bvid);
            const cloudConfig = await CloudConfig.load();
            if (runId !== State.routeRunId || Util.getBvid() !== bvid) {
                precheck.stop();
                return;
            }

            const playbackState = TimeWindow.state(cloudConfig);
            if (!playbackState.allow) {
                precheck.stop();
                PlaybackGuard.showCloudBlock(playbackState.message);
                return;
            }
            PlaybackGuard.removeCloudBlock();
            await precheck.rootPromise;
            await precheck.videoPromise;
            if (runId !== State.routeRunId || Util.getBvid() !== bvid) {
                precheck.stop();
                return;
            }

            const guardResult = await PlaybackGuard.run(cloudConfig);
            precheck.stop();
            if (runId !== State.routeRunId || Util.getBvid() !== bvid) return;
            if (guardResult.allow) {
                if (guardResult.needsQuiz) {
                    QuizGate.start(runId, bvid, guardResult.ownerMid, cloudConfig);
                } else {
                    PlaybackGate.allow(bvid);
                    MiniPlayerGuard.start();
                }
            }

            this.renderRecommendations(runId, bvid, cloudConfig).catch(error => {
                Log.warn('渲染推荐视频失败', error);
            });
        },

        watchRoute() {
            if (State.routeObserver) return;
            const checkRoute = () => {
                const currentBvid = Util.getBvid();
                if (currentBvid === State.currentBvid) return;
                State.currentBvid = currentBvid;
                State.routeRunId++;
                State.cloudPromise = null;
                State.endListenerVideo = null;
                PlaybackGate.reset();
                QuizGate.stop();
                MiniPlayerGuard.stop();
                PlaybackGuard.removeCloudBlock();
                PlaybackGuard.removePlayerBlock();
                PlaybackGuard.cleanupFrozenVideos();
                PlaybackGuard.pauseVideo();
                RightRecommendations.stop();
                RightRecommendations.cleanup();
                clearTimeout(State.routeTimer);
                if (currentBvid) State.routeTimer = setTimeout(() => this.run(), 0);
            };
            State.routeObserver = new MutationObserver(checkRoute);
            State.routeObserver.observe(document.documentElement, { childList: true, subtree: true });
            State.routeInterval = setInterval(checkRoute, 250);
            checkRoute();
        },

        start() {
            injectBaseStyles();
            PlaybackGate.start();
            this.run();
            this.watchRoute();
        }
    };

    App.start();
})();
