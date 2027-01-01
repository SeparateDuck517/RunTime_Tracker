// services/HuaweiHealthSync.js - 华为运动健康云端定时同步服务（心率 type=7、压力 type=11、血氧 type=16、步数）
const crypto = require('crypto');
const { HuaweiAuthToken } = require('./HealthRecorder');

const OAUTH_BASES = {
    cn: 'https://oauth-login.cloud.huawei.com.cn/oauth2',
    global: 'https://oauth-login.cloud.huawei.com/oauth2'
};

const DEFAULT_SESSION_HOSTS = {
    cn: 'https://healthcommon.dbankcloud.cn',
    global: 'https://healthcommon-drru.things.dbankcloud.ru'
};

const DEFAULT_DATA_HOSTS = {
    cn: 'https://healthdata.dbankcloud.cn',
    global: 'https://sportdata-drru.things.dbankcloud.ru'
};

const HMS_APP_ID = '10414141';
const APP_ID = 'com.huawei.health';
const TOKEN_TYPE = 2;
const APP_VERSION = 'and_health_16.1.6.320';
const REDIRECT_URI = 'hms://redirect_url';
const REFRESH_TOKEN_TTL_MS = 180 * 24 * 3600 * 1000;
const TOKEN_LIVE_SLACK_MS = 120 * 1000;

const SCOPES = [
    'https://www.huawei.com/auth/account/base.profile',
    'https://www.huawei.com/healthkit/step.both',
    'https://www.huawei.com/healthkit/activityrecord.both'
];

const AUTH_FAILED_CODES = new Set([1002, 1004, '1002', '1004']);
const BAD_HUID_CODE = 20010004;

class HuaweiHealthSync {
    constructor(healthRecorder, options = {}) {
        this.healthRecorder = healthRecorder;
        this.region = (options.region || process.env.HUAWEI_REGION || 'cn').toLowerCase() === 'global' ? 'global' : 'cn';
        this.oauthBase = (options.oauthBase || process.env.HUAWEI_OAUTH_BASE || OAUTH_BASES[this.region]).replace(/\/+$/, '');
        this.sessionHost = (options.sessionHost || process.env.HUAWEI_SESSION_HOST || DEFAULT_SESSION_HOSTS[this.region]).replace(/\/+$/, '');
        this.dataHost = (options.dataHost || process.env.HUAWEI_DATA_HOST || DEFAULT_DATA_HOSTS[this.region]).replace(/\/+$/, '');
        this.intervalMinutes = Math.max(1, parseInt(options.intervalMinutes || process.env.HUAWEI_SYNC_INTERVAL_MINUTES || '3', 10) || 3);
        this.enabled = options.enabled !== undefined
            ? Boolean(options.enabled)
            : (process.env.HUAWEI_HEALTH_ENABLED !== 'false');

        this.timer = null;
        this.startupTimer = null;
        this.isSyncing = false;
        this.lastSyncAt = null;
        this.lastError = null;
        this.lastSyncedCounts = { heartRate: 0, spo2: 0, stress: 0, steps: 0 };
        this.configured = false;
    }

    getAuthUrl() {
        const params = new URLSearchParams({
            client_id: HMS_APP_ID,
            response_type: 'code',
            access_type: 'offline',
            display: 'touch',
            scope: SCOPES.join(' '),
            redirect_uri: REDIRECT_URI,
            state: crypto.randomBytes(4).toString('hex'),
            lang: this.region === 'cn' ? 'zh-CN' : 'en',
            prompt: 'consent'
        });
        return `${this.oauthBase}/v3/authorize?${params.toString()}`;
    }

    extractCode(raw) {
        const text = String(raw || '').trim().replace(/^["']|["']$/g, '');
        if (!text) return null;

        if (text.includes('hms://')) {
            const idx = text.indexOf('hms://');
            const sub = text.slice(idx).split(/['"\s]/)[0];
            try {
                const parsed = new URL(sub);
                const code = parsed.searchParams.get('code');
                if (code) return code;
            } catch (_) {
                // fallback below
            }
        }

        if (text.includes('code=')) {
            const tail = text.split('code=')[1].split(/[&'"\s]/)[0];
            if (tail) {
                try {
                    return decodeURIComponent(tail);
                } catch (_) {
                    return tail;
                }
            }
        }

        if (text.includes('://') || /\s/.test(text)) {
            return null;
        }
        try {
            return decodeURIComponent(text);
        } catch (_) {
            return text;
        }
    }

    _resultCode(payload) {
        if (!payload || typeof payload !== 'object') return null;
        for (const k of ['resultCode', 'code', 'retCode']) {
            if (payload[k] !== undefined && payload[k] !== null) return payload[k];
        }
        return null;
    }

    _resultDesc(payload) {
        if (!payload || typeof payload !== 'object') return '';
        for (const k of ['resultDesc', 'errorMsg', 'message', 'errorDesc', 'retMsg']) {
            if (payload[k]) return String(payload[k]);
        }
        return JSON.stringify(payload).slice(0, 200);
    }

    async _postJson(url, headers, body, timeoutMs = 25000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: {
                    'Accept': 'application/json',
                    'Content-Type': 'application/json;charset=UTF-8',
                    'User-Agent': 'Mozilla/5.0 (Linux; Android 12) runtime-tracker/1.0',
                    'x-request-id': crypto.randomUUID(),
                    ...headers
                },
                body: JSON.stringify(body),
                signal: controller.signal
            });

            const text = await res.text();
            let parsed = {};
            if (text) {
                try {
                    parsed = JSON.parse(text);
                } catch (_) {
                    throw new Error(`HTTP ${res.status} non-JSON from ${url}: ${text.slice(0, 160)}`);
                }
            }
            if (!res.ok && this._resultCode(parsed) === null) {
                throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
            }
            return parsed;
        } finally {
            clearTimeout(timer);
        }
    }

    _sessionHeaders(uid) {
        const headers = {
            'x-ts': String(Date.now()),
            'x-version': APP_VERSION
        };
        if (uid) headers['x-huid'] = String(uid);
        return headers;
    }

    _authHeaders(tokenDoc) {
        const headers = {
            'Authorization': `Bearer ${tokenDoc.accessToken || ''}`,
            'x-token': tokenDoc.accessToken || '',
            'x-token-type': String(TOKEN_TYPE),
            'x-ts': String(Date.now()),
            'x-version': APP_VERSION
        };
        if (tokenDoc.uid) headers['x-huid'] = String(tokenDoc.uid);
        return headers;
    }

    _authBody(tokenDoc, extra = {}) {
        return {
            token: tokenDoc.accessToken || '',
            tokenType: TOKEN_TYPE,
            appId: APP_ID,
            ts: Date.now(),
            source: 1,
            ...extra
        };
    }

    async _bootstrapFromEnvIfNeeded() {
        let doc = await HuaweiAuthToken.findOne({ key: 'default' });
        const envRefresh = (process.env.HUAWEI_REFRESH_TOKEN || '').trim();
        const envAccess = (process.env.HUAWEI_ACCESS_TOKEN || '').trim();
        const envUid = (process.env.HUAWEI_UID || '').trim();

        if (!doc && envRefresh) {
            doc = await HuaweiAuthToken.create({
                key: 'default',
                accessToken: envAccess || null,
                refreshToken: envRefresh,
                uid: envUid || null,
                sessionHost: this.sessionHost,
                dataHost: this.dataHost,
                expiresAt: envAccess ? Date.now() + 1800 * 1000 : 0,
                refreshExpiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
                updatedAt: new Date()
            });
            console.log('[HuaweiHealthSync] 已从环境变量初始化华为云 Token 到数据库');
        }

        this.configured = Boolean(doc && (doc.refreshToken || doc.accessToken));
        return doc;
    }

    async _applyTokenResponse(doc, resp, sessionHost) {
        if (!resp || !resp.accessToken) {
            throw new Error(`华为 Token 响应缺少 accessToken: ${this._resultDesc(resp)}`);
        }
        const now = Date.now();
        const expireMs = Number(resp.accessTokenExpireTime);
        doc.accessToken = String(resp.accessToken);
        doc.expiresAt = Number.isFinite(expireMs) && expireMs > now ? expireMs : now + 1800 * 1000;

        if (resp.refreshToken && resp.refreshToken !== doc.refreshToken) {
            doc.refreshToken = String(resp.refreshToken);
            doc.refreshExpiresAt = now + REFRESH_TOKEN_TTL_MS;
        } else if (!doc.refreshExpiresAt) {
            doc.refreshExpiresAt = now + REFRESH_TOKEN_TTL_MS;
        }

        if (resp.uid) doc.uid = String(resp.uid);
        if (resp.siteId !== undefined) doc.siteId = resp.siteId;
        if (sessionHost) doc.sessionHost = sessionHost;
        if (!doc.dataHost) doc.dataHost = this.dataHost;
        doc.updatedAt = new Date();
        await doc.save();
        this.configured = true;
        return doc;
    }

    async exchangeCode(rawCode) {
        const code = this.extractCode(rawCode);
        if (!code) {
            throw new Error('无法从输入内容中解析出有效的 authorization code');
        }

        const url = `${this.sessionHost}/commonAbility/userAccessToken/obtain`;
        const resp = await this._postJson(url, this._sessionHeaders(null), {
            authorizationCode: code,
            appId: HMS_APP_ID
        });

        const rc = this._resultCode(resp);
        if (rc !== null && rc !== 0 && rc !== '0') {
            throw new Error(`华为授权换取 Token 失败 (resultCode=${rc}): ${this._resultDesc(resp)}`);
        }

        let doc = await HuaweiAuthToken.findOne({ key: 'default' });
        if (!doc) {
            doc = new HuaweiAuthToken({ key: 'default', sessionHost: this.sessionHost, dataHost: this.dataHost });
        }
        await this._applyTokenResponse(doc, resp, this.sessionHost);
        return doc;
    }

    async refreshTokens(doc) {
        if (!doc || !doc.refreshToken) {
            throw new Error('缺少 refreshToken，需要重新通过 OAuth 授权');
        }
        if (doc.refreshExpiresAt && Date.now() > doc.refreshExpiresAt) {
            throw new Error('refreshToken 已超过 180 天有效期，请重新授权');
        }

        const host = (doc.sessionHost || this.sessionHost).replace(/\/+$/, '');
        const url = `${host}/commonAbility/userAccessToken/refresh`;

        let resp = await this._postJson(url, this._sessionHeaders(doc.uid), {
            refreshToken: doc.refreshToken,
            appId: HMS_APP_ID
        });
        let rc = this._resultCode(resp);

        if ((rc === BAD_HUID_CODE || rc === String(BAD_HUID_CODE)) && doc.uid) {
            doc.uid = null;
            resp = await this._postJson(url, this._sessionHeaders(null), {
                refreshToken: doc.refreshToken,
                appId: HMS_APP_ID
            });
            rc = this._resultCode(resp);
        }

        if (rc !== null && rc !== 0 && rc !== '0') {
            throw new Error(`刷新华为 Token 失败 (resultCode=${rc}): ${this._resultDesc(resp)}`);
        }

        return this._applyTokenResponse(doc, resp, host);
    }

    async _ensureValidToken(doc) {
        if (!doc) throw new Error('尚未配置华为运动健康账号 Token');
        if (!doc.accessToken || Date.now() > (doc.expiresAt || 0) - TOKEN_LIVE_SLACK_MS) {
            if (doc.refreshToken) {
                return this.refreshTokens(doc);
            }
        }
        return doc;
    }

    async _dataPost(doc, path, extra = {}) {
        const host = (doc.dataHost || this.dataHost).replace(/\/+$/, '');
        const url = `${host}${path}`;
        let resp = await this._postJson(url, this._authHeaders(doc), this._authBody(doc, extra));
        let rc = this._resultCode(resp);

        if (AUTH_FAILED_CODES.has(rc) && doc.refreshToken) {
            await this.refreshTokens(doc);
            resp = await this._postJson(url, this._authHeaders(doc), this._authBody(doc, extra));
            rc = this._resultCode(resp);
        }

        if ((rc === BAD_HUID_CODE || rc === String(BAD_HUID_CODE)) && doc.uid) {
            doc.uid = null;
            await doc.save();
            resp = await this._postJson(url, this._authHeaders(doc), this._authBody(doc, extra));
            rc = this._resultCode(resp);
        }

        if (rc !== null && rc !== 0 && rc !== '0') {
            throw new Error(`华为健康接口 ${path} 返回错误 (resultCode=${rc}): ${this._resultDesc(resp)}`);
        }
        return resp;
    }

    _extractSamplesFromHealthData(resp, metric, deviceName) {
        const samples = [];
        const dataMap = resp && typeof resp.data === 'object' ? resp.data : {};

        for (const rows of Object.values(dataMap)) {
            if (!Array.isArray(rows)) continue;
            for (const rec of rows) {
                if (!rec || !Array.isArray(rec.samplePoints)) continue;
                for (const sp of rec.samplePoints) {
                    const tsMs = Number(sp.startTime || rec.startTime || sp.endTime || rec.endTime);
                    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;

                    let val = null;
                    if (metric === 'heart_rate') {
                        const n = Number(sp.value);
                        if (Number.isFinite(n) && n > 0) val = n;
                    } else if (metric === 'spo2') {
                        if (typeof sp.value === 'string' && sp.value.trim().startsWith('{')) {
                            try {
                                const parsed = JSON.parse(sp.value);
                                const rawVal = parsed.avgSaturation ?? parsed.saturation ?? parsed.bloodOxygen ?? parsed.value;
                                const n = Number(rawVal);
                                if (Number.isFinite(n) && n > 0) val = n;
                            } catch (_) {
                                // ignore malformed sample
                            }
                        } else {
                            const n = Number(sp.value);
                            if (Number.isFinite(n) && n > 0) val = n;
                        }
                    } else if (metric === 'stress') {
                        if (typeof sp.value === 'string' && sp.value.trim().startsWith('{')) {
                            try {
                                const parsed = JSON.parse(sp.value);
                                const n = Number(parsed.score ?? parsed.value);
                                if (Number.isFinite(n) && n > 0) val = n;
                            } catch (_) {
                                // ignore malformed sample
                            }
                        } else {
                            const n = Number(sp.value);
                            if (Number.isFinite(n) && n > 0) val = n;
                        }
                    }

                    if (val !== null) {
                        samples.push({
                            metric,
                            timestamp: new Date(tsMs),
                            value: val,
                            device: deviceName,
                            source: 'huawei_cloud'
                        });
                    }
                }
            }
        }
        return samples;
    }

    /**
     * 将 getSportsDataByTime 返回的分钟级步数按天汇总为 24 小时数组（同一分钟多设备去重取最大值）
     */
    _extractHourlyStepsByDay(resp) {
        const dataMap = resp && typeof resp.data === 'object' ? resp.data : {};
        // key: minuteEpoch -> { dateStr, hour, steps }
        const perMinute = new Map();

        for (const rows of Object.values(dataMap)) {
            if (!Array.isArray(rows)) continue;
            for (const rec of rows) {
                if (!rec) continue;
                const startMs = Number(rec.startTime);
                if (!Number.isFinite(startMs) || startMs <= 0) continue;
                const basic = Array.isArray(rec.sportBasicInfos) ? rec.sportBasicInfos[0] : null;
                const steps = Number(basic?.steps || 0);
                if (!Number.isFinite(steps) || steps <= 0) continue;

                const minuteKey = Math.floor(startMs / 60000);
                const prev = perMinute.get(minuteKey);
                if (!prev || steps > prev.steps) {
                    const ts = new Date(startMs);
                    const { dateStr } = this.healthRecorder.getDayInfo(ts);
                    const hour = this.healthRecorder.getLocalHour(ts);
                    perMinute.set(minuteKey, { dateStr, hour, steps });
                }
            }
        }

        const hourlyByDay = new Map();
        for (const entry of perMinute.values()) {
            if (!hourlyByDay.has(entry.dateStr)) {
                hourlyByDay.set(entry.dateStr, Array(24).fill(0));
            }
            if (entry.hour >= 0 && entry.hour < 24) {
                hourlyByDay.get(entry.dateStr)[entry.hour] += Math.round(entry.steps);
            }
        }
        return hourlyByDay;
    }

    /**
     * 执行一次云端同步（默认拉取最近 2 天：今天+昨天）
     */
    async syncNow({ days = 2 } = {}) {
        if (this.isSyncing) {
            return { skipped: true, reason: 'sync already in progress' };
        }

        this.isSyncing = true;
        try {
            let doc = await this._bootstrapFromEnvIfNeeded();
            if (!doc) {
                return { skipped: true, reason: 'Huawei Health token not configured' };
            }

            doc = await this._ensureValidToken(doc);

            if (!doc.deviceName) {
                try {
                    const bindResp = await this._dataPost(doc, '/profile/device/getBindDevice', {});
                    const devices = Array.isArray(bindResp.deviceInfos) ? bindResp.deviceInfos : [];
                    const wearable = devices.find(d => d.name && !String(d.name).includes('Manual') && d.deviceTypeId !== '01A' && d.deviceTypeId !== '000') || devices[0];
                    if (wearable) {
                        doc.deviceName = wearable.name || '';
                        doc.deviceCode = Number(wearable.deviceCode) || 0;
                        await doc.save();
                    }
                } catch (err) {
                    console.warn('[HuaweiHealthSync] 获取绑定设备名失败（不影响数据同步）:', err.message);
                }
            }

            const spanDays = Math.min(Math.max(parseInt(days, 10) || 2, 1), 10);
            const now = new Date();
            const startDate = new Date(now.getTime() - (spanDays - 1) * 24 * 3600 * 1000);
            const startInfo = this.healthRecorder.getDayInfo(startDate);
            const endInfo = this.healthRecorder.getDayInfo(now);

            const [statResp, hrDataResp, stressDataResp, spo2DataResp, sportsStatResp, sportsDetailResp] = await Promise.all([
                this._dataPost(doc, '/dataQuery/health/getHealthStat', {
                    startTime: startInfo.dateInt,
                    endTime: endInfo.dateInt,
                    types: [7, 11, 16],
                    deviceCode: 0,
                    dataSource: 2
                }),
                this._dataPost(doc, '/dataQuery/health/getHealthData', {
                    startTime: startInfo.dateInt,
                    endTime: endInfo.dateInt,
                    type: 7,
                    queryType: 1,
                    dataType: 2
                }),
                this._dataPost(doc, '/dataQuery/health/getHealthData', {
                    startTime: startInfo.dateInt,
                    endTime: endInfo.dateInt,
                    type: 11,
                    queryType: 1,
                    dataType: 2
                }),
                this._dataPost(doc, '/dataQuery/health/getHealthData', {
                    startTime: startInfo.dateInt,
                    endTime: endInfo.dateInt,
                    type: 16,
                    queryType: 1,
                    dataType: 2
                }),
                this._dataPost(doc, '/dataQuery/sport/v2/getSportsStat', {
                    startTime: startInfo.dateInt,
                    endTime: endInfo.dateInt,
                    dataSource: 2
                }),
                this._dataPost(doc, '/dataQuery/sport/getSportsDataByTime', {
                    startTime: startInfo.dateInt,
                    endTime: endInfo.dateInt,
                    queryType: 1,
                    dataType: 2,
                    sportTypes: [1, 2, 4, 5]
                })
            ]);

            const deviceName = doc.deviceName || 'HUAWEI Watch';
            const hrSamples = this._extractSamplesFromHealthData(hrDataResp, 'heart_rate', deviceName);
            const stressSamples = this._extractSamplesFromHealthData(stressDataResp, 'stress', deviceName);
            const spo2Samples = this._extractSamplesFromHealthData(spo2DataResp, 'spo2', deviceName);
            const hourlyStepsByDay = this._extractHourlyStepsByDay(sportsDetailResp);

            const [hrWrite, stressWrite, spo2Write] = await Promise.all([
                this.healthRecorder.recordSamples(hrSamples),
                this.healthRecorder.recordSamples(stressSamples),
                this.healthRecorder.recordSamples(spo2Samples)
            ]);

            const dailyCloudMap = new Map();
            const ensureDay = (recordDay) => {
                const info = this.healthRecorder.getDayInfo(Number(recordDay));
                if (!dailyCloudMap.has(info.dateStr)) {
                    dailyCloudMap.set(info.dateStr, { device: deviceName });
                }
                return dailyCloudMap.get(info.dateStr);
            };

            for (const row of (statResp.heartRateTotal || [])) {
                if (!row || !row.recordDay || !row.heartRateBasic) continue;
                const b = row.heartRateBasic;
                const bucket = ensureDay(row.recordDay);
                bucket.heartRate = {
                    latest: b.lastHeartRate > 0 ? b.lastHeartRate : null,
                    latestTime: row.generateTime > 0 ? new Date(row.generateTime) : null,
                    resting: b.lastRestHeartRate > 0 ? b.lastRestHeartRate : (b.avgRestingHeartRate > 0 ? b.avgRestingHeartRate : null),
                    max: b.maxHeartRate > 0 ? b.maxHeartRate : null,
                    min: b.minHeartRate > 0 ? b.minHeartRate : null
                };
            }

            for (const row of (statResp.stressTotal || [])) {
                if (!row || !row.recordDay || !row.stressBasic) continue;
                const b = row.stressBasic;
                const bucket = ensureDay(row.recordDay);
                bucket.stress = {
                    latest: b.lastScore > 0 ? b.lastScore : null,
                    latestTime: row.generateTime > 0 ? new Date(row.generateTime) : null,
                    max: b.maxScore > 0 ? b.maxScore : null,
                    min: b.minScore > 0 ? b.minScore : null,
                    avg: b.meanScore > 0 ? b.meanScore : null,
                    count: b.measureCount > 0 ? b.measureCount : 0
                };
            }

            for (const row of (statResp.bloodOxygenSaturationTotal || [])) {
                if (!row || !row.recordDay || !row.bloodOxygenSaturationBasic) continue;
                const b = row.bloodOxygenSaturationBasic;
                const bucket = ensureDay(row.recordDay);
                bucket.spo2 = {
                    latest: b.lastSaturation > 0 ? b.lastSaturation : null,
                    latestTime: row.generateTime > 0 ? new Date(row.generateTime) : null,
                    max: b.maxSaturation > 0 ? b.maxSaturation : null,
                    min: b.minSaturation > 0 ? b.minSaturation : null,
                    avg: b.avgSaturation > 0 ? b.avgSaturation : null
                };
            }

            // 优先采纳 sportType === 0 的每日步数汇总（与华为运动健康首页圆环一致）
            let latestStepsToday = 0;
            for (const row of (sportsStatResp.sportStat || [])) {
                if (!row || !row.recordDay) continue;
                const info = this.healthRecorder.getDayInfo(Number(row.recordDay));
                const bucket = ensureDay(row.recordDay);
                const isTotalRow = row.sportType === 0 || row.sportType === '0';
                if (bucket.steps && !isTotalRow) continue;

                const basic = row.sportBasicInfo || {};
                const goalBasic = row.goalAchieveBasic || {};
                const stepsTotal = Number(basic.steps);
                const distanceMeters = Number(basic.distance);
                const calorieMilli = Number(basic.calorie);
                const goalVal = Number(goalBasic.stepGoalValueStat);
                const updatedMs = Number(row.version || row.activeHourBasic?.generateTime || 0);

                bucket.steps = {
                    total: Number.isFinite(stepsTotal) && stepsTotal >= 0 ? stepsTotal : null,
                    goal: Number.isFinite(goalVal) && goalVal > 0 ? goalVal : null,
                    distanceMeters: Number.isFinite(distanceMeters) && distanceMeters >= 0 ? distanceMeters : null,
                    caloriesKcal: Number.isFinite(calorieMilli) && calorieMilli >= 0 ? Math.round((calorieMilli / 1000) * 10) / 10 : null,
                    hourly: hourlyStepsByDay.get(info.dateStr) || null,
                    updatedAt: updatedMs > 1e12 ? new Date(updatedMs) : new Date()
                };
                if (info.dateStr === endInfo.dateStr && bucket.steps.total != null) {
                    latestStepsToday = bucket.steps.total;
                }
            }

            for (const [dateStr, hourly] of hourlyStepsByDay.entries()) {
                if (!dailyCloudMap.has(dateStr)) {
                    dailyCloudMap.set(dateStr, { device: deviceName });
                }
                const bucket = dailyCloudMap.get(dateStr);
                if (!bucket.steps) {
                    bucket.steps = { hourly, updatedAt: new Date() };
                } else if (!bucket.steps.hourly) {
                    bucket.steps.hourly = hourly;
                }
            }

            const allDates = new Set([
                ...(hrWrite.touchedDates || []),
                ...(stressWrite.touchedDates || []),
                ...(spo2Write.touchedDates || []),
                ...dailyCloudMap.keys()
            ]);
            for (const dateStr of allDates) {
                await this.healthRecorder.recomputeDailySummary(dateStr, dailyCloudMap.get(dateStr) || { device: deviceName });
            }

            this.lastSyncAt = new Date();
            this.lastError = null;
            this.lastSyncedCounts = {
                heartRate: hrSamples.length,
                spo2: spo2Samples.length,
                stress: stressSamples.length,
                steps: latestStepsToday
            };

            console.log(`[HuaweiHealthSync] 同步完成: 心率 ${hrSamples.length} 条, 血氧 ${spo2Samples.length} 条, 压力 ${stressSamples.length} 条, 今日步数 ${latestStepsToday} (设备: ${deviceName})`);
            return {
                success: true,
                device: deviceName,
                syncedAt: this.lastSyncAt,
                heartRatePoints: hrSamples.length,
                spo2Points: spo2Samples.length,
                stressPoints: stressSamples.length,
                todaySteps: latestStepsToday
            };
        } catch (err) {
            this.lastError = err.message;
            console.error('[HuaweiHealthSync] 同步失败:', err.message);
            throw err;
        } finally {
            this.isSyncing = false;
        }
    }

    async getStatus() {
        const doc = await HuaweiAuthToken.findOne({ key: 'default' })
            .select('uid sessionHost dataHost deviceName expiresAt refreshExpiresAt updatedAt')
            .lean();
        const refreshDaysLeft = doc?.refreshExpiresAt
            ? Math.max(0, Math.round(((doc.refreshExpiresAt - Date.now()) / (24 * 3600 * 1000)) * 10) / 10)
            : null;

        return {
            enabled: this.enabled,
            configured: Boolean(doc),
            isSyncing: this.isSyncing,
            intervalMinutes: this.intervalMinutes,
            region: this.region,
            deviceName: doc?.deviceName || '',
            uid: doc?.uid || null,
            lastSyncAt: this.lastSyncAt,
            lastError: this.lastError,
            lastSyncedCounts: this.lastSyncedCounts,
            accessTokenExpiresAt: doc?.expiresAt ? new Date(doc.expiresAt) : null,
            refreshTokenExpiresAt: doc?.refreshExpiresAt ? new Date(doc.refreshExpiresAt) : null,
            refreshDaysLeft
        };
    }

    getSyncMeta() {
        return {
            enabled: this.enabled,
            configured: this.configured,
            lastSyncAt: this.lastSyncAt,
            lastError: this.lastError,
            intervalMinutes: this.intervalMinutes
        };
    }

    start() {
        if (!this.enabled) {
            console.log('[HuaweiHealthSync] 已禁用');
            return;
        }

        this.stop();
        console.log(`[HuaweiHealthSync] 定时同步已启动，间隔 ${this.intervalMinutes} 分钟 (${this.region})`);

        this.startupTimer = setTimeout(() => {
            this.syncNow({ days: 2 }).catch(() => {});
        }, 5000);

        this.timer = setInterval(() => {
            this.syncNow({ days: 2 }).catch(() => {});
        }, this.intervalMinutes * 60 * 1000);
    }

    stop() {
        if (this.startupTimer) {
            clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

module.exports = HuaweiHealthSync;
