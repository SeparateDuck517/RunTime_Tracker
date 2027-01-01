// services/HealthRecorder.js - 心率、血氧、压力与步数记录、存储与统计查询模块
const { mongoose } = require('../index');
const DateRangeHelper = require('../utils/DateRange');

const healthSampleSchema = new mongoose.Schema({
    metric: { type: String, required: true, enum: ['heart_rate', 'spo2', 'stress'] },
    timestamp: { type: Date, required: true },
    date: { type: Date, required: true }, // 本地时区日期零点对应的 UTC 时间
    value: { type: Number, required: true },
    device: { type: String, default: '' },
    source: { type: String, default: 'huawei_cloud' }
});

healthSampleSchema.index({ metric: 1, timestamp: 1 }, { unique: true });
healthSampleSchema.index({ metric: 1, date: 1, timestamp: 1 });

const healthDailySummarySchema = new mongoose.Schema({
    date: { type: Date, required: true, unique: true }, // 本地时区日期零点对应的 UTC 时间
    dateStr: { type: String, required: true, index: true }, // YYYY-MM-DD
    device: { type: String, default: '' },
    heartRate: {
        latest: { type: Number, default: null },
        latestTime: { type: Date, default: null },
        resting: { type: Number, default: null },
        max: { type: Number, default: null },
        min: { type: Number, default: null },
        avg: { type: Number, default: null },
        count: { type: Number, default: 0 }
    },
    spo2: {
        latest: { type: Number, default: null },
        latestTime: { type: Date, default: null },
        max: { type: Number, default: null },
        min: { type: Number, default: null },
        avg: { type: Number, default: null },
        count: { type: Number, default: 0 }
    },
    stress: {
        latest: { type: Number, default: null },
        latestTime: { type: Date, default: null },
        max: { type: Number, default: null },
        min: { type: Number, default: null },
        avg: { type: Number, default: null },
        count: { type: Number, default: 0 }
    },
    steps: {
        total: { type: Number, default: null },
        goal: { type: Number, default: null },
        distanceMeters: { type: Number, default: null },
        caloriesKcal: { type: Number, default: null },
        hourly: { type: [Number], default: () => Array(24).fill(0) },
        updatedAt: { type: Date, default: null }
    },
    updatedAt: { type: Date, default: Date.now }
});

const huaweiAuthTokenSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true, default: 'default' },
    accessToken: { type: String, default: null },
    refreshToken: { type: String, default: null },
    uid: { type: String, default: null },
    siteId: { type: mongoose.Schema.Types.Mixed, default: null },
    sessionHost: { type: String, default: null },
    dataHost: { type: String, default: null },
    deviceName: { type: String, default: '' },
    deviceCode: { type: Number, default: 0 },
    expiresAt: { type: Number, default: 0 },
    refreshExpiresAt: { type: Number, default: 0 },
    updatedAt: { type: Date, default: Date.now }
});

const HealthSample = mongoose.models.HealthSample || mongoose.model('HealthSample', healthSampleSchema);
const HealthDailySummary = mongoose.models.HealthDailySummary || mongoose.model('HealthDailySummary', healthDailySummarySchema);
const HuaweiAuthToken = mongoose.models.HuaweiAuthToken || mongoose.model('HuaweiAuthToken', huaweiAuthTokenSchema);

class HealthRecorder {
    constructor(timezoneOffset = 8) {
        this.timezoneOffset = Number.isFinite(Number(timezoneOffset)) ? Number(timezoneOffset) : 8;
        this.dateHelper = new DateRangeHelper(this.timezoneOffset);
    }

    _offsetMs(tzOffset = this.timezoneOffset) {
        const num = Number(tzOffset);
        return (Number.isFinite(num) ? num : this.timezoneOffset) * 3600 * 1000;
    }

    /**
     * 将任意时间转换为本地时区的日期部分及零点 UTC Date（不依赖宿主机 OS 时区）
     */
    getDayInfo(input, tzOffset = this.timezoneOffset) {
        const offsetMs = this._offsetMs(tzOffset);
        let year, month, day;

        if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
            [year, month, day] = input.trim().split('-').map(Number);
        } else if (typeof input === 'number' && input >= 19700101 && input <= 29991231) {
            const s = String(input);
            year = Number(s.slice(0, 4));
            month = Number(s.slice(4, 6));
            day = Number(s.slice(6, 8));
        } else {
            const rawDate = input instanceof Date ? input : new Date(input || Date.now());
            if (isNaN(rawDate.getTime())) {
                throw new Error(`Invalid date: ${input}`);
            }
            const shifted = new Date(rawDate.getTime() + offsetMs);
            year = shifted.getUTCFullYear();
            month = shifted.getUTCMonth() + 1;
            day = shifted.getUTCDate();
        }

        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const localMidnightUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - offsetMs;
        return {
            dateStr,
            dateInt: year * 10000 + month * 100 + day,
            dayStartUtc: new Date(localMidnightUtcMs)
        };
    }

    formatLocalTime(date, tzOffset = this.timezoneOffset) {
        const offsetMs = this._offsetMs(tzOffset);
        const shifted = new Date(new Date(date).getTime() + offsetMs);
        const hh = String(shifted.getUTCHours()).padStart(2, '0');
        const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
        return `${hh}:${mm}`;
    }

    getLocalHour(date, tzOffset = this.timezoneOffset) {
        const offsetMs = this._offsetMs(tzOffset);
        const shifted = new Date(new Date(date).getTime() + offsetMs);
        return shifted.getUTCHours();
    }

    /**
     * 批量幂等写入采样点
     * @param {Array<{metric: 'heart_rate'|'spo2'|'stress', timestamp: Date|number, value: number, device?: string, source?: string}>} samples
     */
    async recordSamples(samples) {
        if (!Array.isArray(samples) || samples.length === 0) {
            return { upserted: 0, modified: 0, total: 0, touchedDates: [] };
        }

        const ops = [];
        const touchedDates = new Set();

        for (const item of samples) {
            if (!item || !['heart_rate', 'spo2', 'stress'].includes(item.metric)) continue;
            const value = Number(item.value);
            if (!Number.isFinite(value)) continue;
            if (item.metric === 'heart_rate' && (value < 25 || value > 240)) continue;
            if (item.metric === 'spo2' && (value < 50 || value > 100)) continue;
            if (item.metric === 'stress' && (value < 1 || value > 100)) continue;

            const ts = item.timestamp instanceof Date ? item.timestamp : new Date(item.timestamp);
            if (isNaN(ts.getTime())) continue;

            const { dayStartUtc, dateStr } = this.getDayInfo(ts);
            touchedDates.add(dateStr);

            ops.push({
                updateOne: {
                    filter: { metric: item.metric, timestamp: ts },
                    update: {
                        $set: {
                            date: dayStartUtc,
                            value: Math.round(value * 10) / 10,
                            device: item.device || '',
                            source: item.source || 'huawei_cloud'
                        }
                    },
                    upsert: true
                }
            });
        }

        if (ops.length === 0) {
            return { upserted: 0, modified: 0, total: 0, touchedDates: [] };
        }

        const res = await HealthSample.bulkWrite(ops, { ordered: false });
        return {
            upserted: res.upsertedCount || 0,
            modified: res.modifiedCount || 0,
            total: ops.length,
            touchedDates: Array.from(touchedDates)
        };
    }

    /**
     * 单次上报（支持外部客户端 / MacroDroid POST 推送）
     */
    async recordManual({ heartRate, spo2, stress, steps, timestamp, device = '', source = 'manual' }) {
        const ts = timestamp ? new Date(timestamp) : new Date();
        if (isNaN(ts.getTime())) {
            throw new Error('Invalid timestamp');
        }

        const batch = [];
        const cloudPatch = { device };
        let recordedCount = 0;

        if (heartRate !== undefined && heartRate !== null && heartRate !== '') {
            const hr = Number(heartRate);
            if (!Number.isFinite(hr) || hr < 25 || hr > 240) {
                throw new Error('heartRate must be between 25 and 240');
            }
            batch.push({ metric: 'heart_rate', timestamp: ts, value: hr, device, source });
            recordedCount++;
        }

        if (spo2 !== undefined && spo2 !== null && spo2 !== '') {
            const sp = Number(spo2);
            if (!Number.isFinite(sp) || sp < 50 || sp > 100) {
                throw new Error('spo2 must be between 50 and 100');
            }
            batch.push({ metric: 'spo2', timestamp: ts, value: sp, device, source });
            recordedCount++;
        }

        if (stress !== undefined && stress !== null && stress !== '') {
            const st = Number(stress);
            if (!Number.isFinite(st) || st < 1 || st > 100) {
                throw new Error('stress must be between 1 and 100');
            }
            batch.push({ metric: 'stress', timestamp: ts, value: st, device, source });
            recordedCount++;
        }

        if (steps !== undefined && steps !== null && steps !== '') {
            const stepVal = Number(steps);
            if (!Number.isFinite(stepVal) || stepVal < 0 || stepVal > 300000) {
                throw new Error('steps must be between 0 and 300000');
            }
            cloudPatch.steps = { total: Math.round(stepVal), updatedAt: ts };
            recordedCount++;
        }

        if (recordedCount === 0) {
            throw new Error('At least one of heartRate, spo2, stress, or steps is required');
        }

        const writeResult = batch.length > 0 ? await this.recordSamples(batch) : { upserted: 0, modified: 0, total: 0 };
        const { dateStr } = this.getDayInfo(ts);
        await this.recomputeDailySummary(dateStr, cloudPatch);

        return {
            recorded: recordedCount,
            date: dateStr,
            timestamp: ts,
            writeResult
        };
    }

    /**
     * 基于采样点与可选云端统计，合并更新某日的 HealthDailySummary
     */
    async recomputeDailySummary(dateInput, cloudStats = {}) {
        const { dateStr, dayStartUtc } = this.getDayInfo(dateInput);

        const [hrSamples, spo2Samples, stressSamples, existing] = await Promise.all([
            HealthSample.find({ metric: 'heart_rate', date: dayStartUtc }).sort({ timestamp: 1 }).lean(),
            HealthSample.find({ metric: 'spo2', date: dayStartUtc }).sort({ timestamp: 1 }).lean(),
            HealthSample.find({ metric: 'stress', date: dayStartUtc }).sort({ timestamp: 1 }).lean(),
            HealthDailySummary.findOne({ date: dayStartUtc }).lean()
        ]);

        const summarize = (samples, cloudPart, prevPart, includeResting = false) => {
            const cloud = cloudPart || {};
            const prev = prevPart || {};
            const count = samples.length;

            let min = null;
            let max = null;
            let avg = null;
            let latest = null;
            let latestTime = null;

            if (count > 0) {
                let sum = 0;
                min = Infinity;
                max = -Infinity;
                for (const s of samples) {
                    if (s.value < min) min = s.value;
                    if (s.value > max) max = s.value;
                    sum += s.value;
                }
                avg = Math.round((sum / count) * 10) / 10;
                latest = samples[count - 1].value;
                latestTime = samples[count - 1].timestamp;
            }

            if (cloud.latest != null && cloud.latest > 0) {
                const cloudTs = cloud.latestTime ? new Date(cloud.latestTime) : null;
                if (!latestTime || (cloudTs && cloudTs.getTime() >= new Date(latestTime).getTime())) {
                    latest = Math.round(Number(cloud.latest) * 10) / 10;
                    latestTime = cloudTs || latestTime;
                }
            }

            if (cloud.max != null && cloud.max > 0) {
                max = max === null ? cloud.max : Math.max(max, cloud.max);
            }
            if (cloud.min != null && cloud.min > 0) {
                min = min === null ? cloud.min : Math.min(min, cloud.min);
            }
            if (avg === null && cloud.avg != null && cloud.avg > 0) {
                avg = Math.round(Number(cloud.avg) * 10) / 10;
            }

            const result = {
                latest: latest ?? prev.latest ?? null,
                latestTime: latestTime ?? prev.latestTime ?? null,
                max: max !== null ? Math.round(max * 10) / 10 : (prev.max ?? null),
                min: min !== null ? Math.round(min * 10) / 10 : (prev.min ?? null),
                avg: avg !== null ? avg : (prev.avg ?? null),
                count: count || cloud.count || prev.count || 0
            };

            if (includeResting) {
                if (cloud.resting != null && cloud.resting > 0) {
                    result.resting = Math.round(Number(cloud.resting) * 10) / 10;
                } else if (prev.resting != null) {
                    result.resting = prev.resting;
                } else {
                    result.resting = null;
                }
            }

            return result;
        };

        const heartRate = summarize(hrSamples, cloudStats.heartRate, existing?.heartRate, true);
        const spo2 = summarize(spo2Samples, cloudStats.spo2, existing?.spo2, false);
        const stress = summarize(stressSamples, cloudStats.stress, existing?.stress, false);

        const prevSteps = existing?.steps || {};
        const cloudSteps = cloudStats.steps || {};
        const hourlyFromCloud = Array.isArray(cloudSteps.hourly) && cloudSteps.hourly.length === 24
            ? cloudSteps.hourly.map(v => Math.max(0, Math.round(Number(v) || 0)))
            : null;
        const hourlyPrev = Array.isArray(prevSteps.hourly) && prevSteps.hourly.length === 24
            ? prevSteps.hourly
            : Array(24).fill(0);
        const hourlySteps = hourlyFromCloud || hourlyPrev;
        const hourlySum = hourlySteps.reduce((a, b) => a + b, 0);

        const steps = {
            total: cloudSteps.total != null ? Math.round(Number(cloudSteps.total)) : (prevSteps.total ?? (hourlySum > 0 ? hourlySum : null)),
            goal: cloudSteps.goal != null && cloudSteps.goal > 0 ? Math.round(Number(cloudSteps.goal)) : (prevSteps.goal ?? null),
            distanceMeters: cloudSteps.distanceMeters != null ? Math.round(Number(cloudSteps.distanceMeters)) : (prevSteps.distanceMeters ?? null),
            caloriesKcal: cloudSteps.caloriesKcal != null ? Math.round(Number(cloudSteps.caloriesKcal) * 10) / 10 : (prevSteps.caloriesKcal ?? null),
            hourly: hourlySteps,
            updatedAt: cloudSteps.updatedAt ? new Date(cloudSteps.updatedAt) : (prevSteps.updatedAt || null)
        };

        const device = cloudStats.device || existing?.device || '';

        const updated = await HealthDailySummary.findOneAndUpdate(
            { date: dayStartUtc },
            {
                $set: {
                    date: dayStartUtc,
                    dateStr,
                    device,
                    heartRate,
                    spo2,
                    stress,
                    steps,
                    updatedAt: new Date()
                }
            },
            { upsert: true, new: true }
        ).lean();

        return updated;
    }

    /**
     * 获取最新实时心率、血氧、压力与步数状态
     */
    async getLatest(syncMeta = {}) {
        const { dateStr: todayStr, dayStartUtc: todayStart } = this.getDayInfo(new Date());

        const [latestHrSample, latestSpo2Sample, latestStressSample, todaySummary, tokenDoc] = await Promise.all([
            HealthSample.findOne({ metric: 'heart_rate' }).sort({ timestamp: -1 }).lean(),
            HealthSample.findOne({ metric: 'spo2' }).sort({ timestamp: -1 }).lean(),
            HealthSample.findOne({ metric: 'stress' }).sort({ timestamp: -1 }).lean(),
            HealthDailySummary.findOne({ date: todayStart }).lean(),
            HuaweiAuthToken.findOne({ key: 'default' }).select('deviceName updatedAt').lean()
        ]);

        const pickLatest = (sample, summaryPart) => {
            const sTime = sample?.timestamp ? new Date(sample.timestamp).getTime() : 0;
            const dTime = summaryPart?.latestTime ? new Date(summaryPart.latestTime).getTime() : 0;
            if (dTime > sTime && summaryPart?.latest != null) {
                return { value: summaryPart.latest, timestamp: summaryPart.latestTime };
            }
            if (sample) {
                return { value: sample.value, timestamp: sample.timestamp };
            }
            if (summaryPart?.latest != null) {
                return { value: summaryPart.latest, timestamp: summaryPart.latestTime || null };
            }
            return { value: null, timestamp: null };
        };

        const hrLatest = pickLatest(latestHrSample, todaySummary?.heartRate);
        const spo2Latest = pickLatest(latestSpo2Sample, todaySummary?.spo2);
        const stressLatest = pickLatest(latestStressSample, todaySummary?.stress);

        const device = tokenDoc?.deviceName || todaySummary?.device || latestHrSample?.device || latestSpo2Sample?.device || '';

        return {
            date: todayStr,
            device,
            heartRate: {
                value: hrLatest.value,
                timestamp: hrLatest.timestamp,
                resting: todaySummary?.heartRate?.resting ?? null,
                max: todaySummary?.heartRate?.max ?? null,
                min: todaySummary?.heartRate?.min ?? null,
                avg: todaySummary?.heartRate?.avg ?? null,
                count: todaySummary?.heartRate?.count ?? 0
            },
            spo2: {
                value: spo2Latest.value,
                timestamp: spo2Latest.timestamp,
                max: todaySummary?.spo2?.max ?? null,
                min: todaySummary?.spo2?.min ?? null,
                avg: todaySummary?.spo2?.avg ?? null,
                count: todaySummary?.spo2?.count ?? 0
            },
            stress: {
                value: stressLatest.value,
                timestamp: stressLatest.timestamp,
                max: todaySummary?.stress?.max ?? null,
                min: todaySummary?.stress?.min ?? null,
                avg: todaySummary?.stress?.avg ?? null,
                count: todaySummary?.stress?.count ?? 0
            },
            steps: {
                value: todaySummary?.steps?.total ?? null,
                goal: todaySummary?.steps?.goal ?? null,
                distanceMeters: todaySummary?.steps?.distanceMeters ?? null,
                caloriesKcal: todaySummary?.steps?.caloriesKcal ?? null,
                timestamp: todaySummary?.steps?.updatedAt ?? null
            },
            sync: {
                enabled: Boolean(syncMeta.enabled),
                configured: Boolean(syncMeta.configured),
                lastSyncAt: syncMeta.lastSyncAt || null,
                lastError: syncMeta.lastError || null,
                intervalMinutes: syncMeta.intervalMinutes || null
            }
        };
    }

    /**
     * 获取某天的逐点与小时心率/血氧/压力/步数记录
     */
    async getDaily(dateInput, tzOffset = this.timezoneOffset) {
        const { dateStr, dayStartUtc } = this.getDayInfo(dateInput || new Date(), tzOffset);

        const [hrSamples, spo2Samples, stressSamples, summaryDoc] = await Promise.all([
            HealthSample.find({ metric: 'heart_rate', date: dayStartUtc }).sort({ timestamp: 1 }).lean(),
            HealthSample.find({ metric: 'spo2', date: dayStartUtc }).sort({ timestamp: 1 }).lean(),
            HealthSample.find({ metric: 'stress', date: dayStartUtc }).sort({ timestamp: 1 }).lean(),
            HealthDailySummary.findOne({ date: dayStartUtc }).lean()
        ]);

        const buildHourly = (samples) => {
            const sums = Array(24).fill(0);
            const counts = Array(24).fill(0);
            for (const s of samples) {
                const h = this.getLocalHour(s.timestamp, tzOffset);
                if (h >= 0 && h < 24) {
                    sums[h] += s.value;
                    counts[h] += 1;
                }
            }
            return sums.map((sum, idx) => (counts[idx] > 0 ? Math.round((sum / counts[idx]) * 10) / 10 : null));
        };

        const computeStats = (samples, existing, includeResting = false) => {
            if (samples.length === 0) {
                const fallback = existing || { latest: null, latestTime: null, max: null, min: null, avg: null, count: 0 };
                return includeResting ? { resting: null, ...fallback } : fallback;
            }
            let sum = 0;
            let min = Infinity;
            let max = -Infinity;
            for (const s of samples) {
                sum += s.value;
                if (s.value < min) min = s.value;
                if (s.value > max) max = s.value;
            }
            const last = samples[samples.length - 1];
            const useExistingLatest = existing?.latestTime && new Date(existing.latestTime) > new Date(last.timestamp);
            const res = {
                latest: useExistingLatest ? existing.latest : last.value,
                latestTime: useExistingLatest ? existing.latestTime : last.timestamp,
                max: existing?.max != null ? Math.max(existing.max, max) : max,
                min: existing?.min != null ? Math.min(existing.min, min) : min,
                avg: Math.round((sum / samples.length) * 10) / 10,
                count: samples.length
            };
            if (includeResting) {
                res.resting = existing?.resting ?? null;
            }
            return res;
        };

        const hrSummary = computeStats(hrSamples, summaryDoc?.heartRate, true);
        const spo2Summary = computeStats(spo2Samples, summaryDoc?.spo2, false);
        const stressSummary = computeStats(stressSamples, summaryDoc?.stress, false);
        const stepsSummary = {
            total: summaryDoc?.steps?.total ?? null,
            goal: summaryDoc?.steps?.goal ?? null,
            distanceMeters: summaryDoc?.steps?.distanceMeters ?? null,
            caloriesKcal: summaryDoc?.steps?.caloriesKcal ?? null,
            updatedAt: summaryDoc?.steps?.updatedAt ?? null
        };
        const hourlySteps = Array.isArray(summaryDoc?.steps?.hourly) && summaryDoc.steps.hourly.length === 24
            ? summaryDoc.steps.hourly
            : Array(24).fill(0);

        return {
            date: dateStr,
            timezoneOffset: tzOffset,
            device: summaryDoc?.device || hrSamples[hrSamples.length - 1]?.device || '',
            summary: {
                heartRate: hrSummary,
                spo2: spo2Summary,
                stress: stressSummary,
                steps: stepsSummary
            },
            heartRatePoints: hrSamples.map(s => ({
                timestamp: s.timestamp,
                time: this.formatLocalTime(s.timestamp, tzOffset),
                value: s.value
            })),
            spo2Points: spo2Samples.map(s => ({
                timestamp: s.timestamp,
                time: this.formatLocalTime(s.timestamp, tzOffset),
                value: s.value
            })),
            stressPoints: stressSamples.map(s => ({
                timestamp: s.timestamp,
                time: this.formatLocalTime(s.timestamp, tzOffset),
                value: s.value
            })),
            hourlyLabels: Array.from({ length: 24 }, (_, i) => `${i}时`),
            hourlyHeartRate: buildHourly(hrSamples),
            hourlySpo2: buildHourly(spo2Samples),
            hourlyStress: buildHourly(stressSamples),
            hourlySteps
        };
    }

    /**
     * 获取时间区间内的每日汇总（周/月复用）
     */
    async _getRangeSummaries(startDate, endDate, tzOffset = this.timezoneOffset) {
        const dates = [];
        for (let d = new Date(startDate); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
            dates.push(d.toISOString().split('T')[0]);
        }

        const docs = await HealthDailySummary.find({
            dateStr: { $in: dates }
        }).lean();

        const byDate = new Map(docs.map(doc => [doc.dateStr, doc]));

        const hrAvgs = [];
        const hrRestings = [];
        const spo2Avgs = [];
        const stressAvgs = [];
        const stepTotals = [];
        let hrMax = null;
        let hrMin = null;
        let spo2Max = null;
        let spo2Min = null;
        let stressMax = null;
        let stressMin = null;
        let stepsMax = null;
        let stepsSum = 0;
        let distanceSum = 0;
        let caloriesSum = 0;
        let lastGoal = null;

        const days = dates.map(dateStr => {
            const doc = byDate.get(dateStr);
            const [, m, d] = dateStr.split('-').map(Number);
            const hr = doc?.heartRate || {};
            const sp = doc?.spo2 || {};
            const st = doc?.stress || {};
            const step = doc?.steps || {};

            if (hr.avg != null) hrAvgs.push(hr.avg);
            if (hr.resting != null) hrRestings.push(hr.resting);
            if (hr.max != null) hrMax = hrMax === null ? hr.max : Math.max(hrMax, hr.max);
            if (hr.min != null) hrMin = hrMin === null ? hr.min : Math.min(hrMin, hr.min);

            if (sp.avg != null) spo2Avgs.push(sp.avg);
            if (sp.max != null) spo2Max = spo2Max === null ? sp.max : Math.max(spo2Max, sp.max);
            if (sp.min != null) spo2Min = spo2Min === null ? sp.min : Math.min(spo2Min, sp.min);

            if (st.avg != null) stressAvgs.push(st.avg);
            if (st.max != null) stressMax = stressMax === null ? st.max : Math.max(stressMax, st.max);
            if (st.min != null) stressMin = stressMin === null ? st.min : Math.min(stressMin, st.min);

            if (step.total != null) {
                stepTotals.push(step.total);
                stepsSum += step.total;
                stepsMax = stepsMax === null ? step.total : Math.max(stepsMax, step.total);
            }
            if (step.distanceMeters != null) distanceSum += step.distanceMeters;
            if (step.caloriesKcal != null) caloriesSum += step.caloriesKcal;
            if (step.goal != null) lastGoal = step.goal;

            return {
                date: dateStr,
                label: `${m}/${d}`,
                heartRate: {
                    avg: hr.avg ?? null,
                    max: hr.max ?? null,
                    min: hr.min ?? null,
                    resting: hr.resting ?? null,
                    latest: hr.latest ?? null,
                    count: hr.count ?? 0
                },
                spo2: {
                    avg: sp.avg ?? null,
                    max: sp.max ?? null,
                    min: sp.min ?? null,
                    latest: sp.latest ?? null,
                    count: sp.count ?? 0
                },
                stress: {
                    avg: st.avg ?? null,
                    max: st.max ?? null,
                    min: st.min ?? null,
                    latest: st.latest ?? null,
                    count: st.count ?? 0
                },
                steps: {
                    total: step.total ?? null,
                    goal: step.goal ?? null,
                    distanceMeters: step.distanceMeters ?? null,
                    caloriesKcal: step.caloriesKcal ?? null
                }
            };
        });

        const mean = (arr) => arr.length > 0 ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null;

        return {
            days,
            summary: {
                heartRate: {
                    avg: mean(hrAvgs),
                    max: hrMax,
                    min: hrMin,
                    resting: mean(hrRestings)
                },
                spo2: {
                    avg: mean(spo2Avgs),
                    max: spo2Max,
                    min: spo2Min
                },
                stress: {
                    avg: mean(stressAvgs),
                    max: stressMax,
                    min: stressMin
                },
                steps: {
                    total: stepTotals.length > 0 ? stepsSum : null,
                    avg: stepTotals.length > 0 ? Math.round(stepsSum / stepTotals.length) : null,
                    max: stepsMax,
                    goal: lastGoal,
                    distanceMeters: stepTotals.length > 0 ? Math.round(distanceSum) : null,
                    caloriesKcal: stepTotals.length > 0 ? Math.round(caloriesSum * 10) / 10 : null
                }
            },
            timezoneOffset: tzOffset
        };
    }

    async getWeekly(weekOffset = 0, tzOffset = this.timezoneOffset) {
        const helper = new DateRangeHelper(tzOffset);
        const { startDate, endDate } = helper.getWeekRange(weekOffset);
        const rangeData = await this._getRangeSummaries(startDate, endDate, tzOffset);
        return {
            weekOffset,
            weekRange: {
                start: startDate.toISOString().split('T')[0],
                end: endDate.toISOString().split('T')[0]
            },
            ...rangeData
        };
    }

    async getMonthly(monthOffset = 0, tzOffset = this.timezoneOffset) {
        const helper = new DateRangeHelper(tzOffset);
        const { startDate, endDate } = helper.getMonthRange(monthOffset);
        const rangeData = await this._getRangeSummaries(startDate, endDate, tzOffset);
        return {
            monthOffset,
            monthRange: {
                start: startDate.toISOString().split('T')[0],
                end: endDate.toISOString().split('T')[0]
            },
            ...rangeData
        };
    }
}

module.exports = {
    HealthRecorder,
    HealthSample,
    HealthDailySummary,
    HuaweiAuthToken
};
