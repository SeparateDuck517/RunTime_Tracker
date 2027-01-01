// routes/healthRoutes.js - 心率与血氧数据 API 路由
const express = require('express');
const router = express.Router();
const { SECRET, healthRecorder, huaweiHealthSync } = require('../index');

function verifySecret(req, res) {
    const provided = req.body?.secret || req.query?.secret || req.headers['x-secret'];
    if (!provided || provided !== SECRET) {
        res.status(401).json({ success: false, error: 'Invalid or missing secret' });
        return false;
    }
    return true;
}

/**
 * 获取最新心率与血氧实时状态（公开只读）
 * GET /api/health/latest
 */
router.get('/latest', async (req, res) => {
    try {
        const data = await healthRecorder.getLatest(huaweiHealthSync.getSyncMeta());
        res.json({ success: true, ...data });
    } catch (error) {
        console.error('Error in GET /api/health/latest:', error);
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

/**
 * 获取某日逐点心率与血氧曲线（公开只读）
 * GET /api/health/daily?date=YYYY-MM-DD&timezoneOffset=8
 */
router.get('/daily', async (req, res) => {
    try {
        const dateParam = req.query.date || new Date();
        if (req.query.date) {
            const parsed = new Date(req.query.date);
            if (isNaN(parsed.getTime())) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid date format. Please use YYYY-MM-DD format.'
                });
            }
        }
        const tzOffset = req.query.timezoneOffset !== undefined
            ? Number(req.query.timezoneOffset)
            : healthRecorder.timezoneOffset;

        const data = await healthRecorder.getDaily(dateParam, tzOffset);
        res.json({ success: true, ...data });
    } catch (error) {
        console.error('Error in GET /api/health/daily:', error);
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

/**
 * 获取周心率与血氧趋势（公开只读）
 * GET /api/health/weekly?weekOffset=0&timezoneOffset=8
 */
router.get('/weekly', async (req, res) => {
    try {
        const weekOffset = parseInt(req.query.weekOffset, 10) || 0;
        const tzOffset = req.query.timezoneOffset !== undefined
            ? Number(req.query.timezoneOffset)
            : healthRecorder.timezoneOffset;

        const data = await healthRecorder.getWeekly(weekOffset, tzOffset);
        res.json({ success: true, ...data });
    } catch (error) {
        console.error('Error in GET /api/health/weekly:', error);
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

/**
 * 获取月心率与血氧趋势（公开只读）
 * GET /api/health/monthly?monthOffset=0&timezoneOffset=8
 */
router.get('/monthly', async (req, res) => {
    try {
        const monthOffset = parseInt(req.query.monthOffset, 10) || 0;
        const tzOffset = req.query.timezoneOffset !== undefined
            ? Number(req.query.timezoneOffset)
            : healthRecorder.timezoneOffset;

        const data = await healthRecorder.getMonthly(monthOffset, tzOffset);
        res.json({ success: true, ...data });
    } catch (error) {
        console.error('Error in GET /api/health/monthly:', error);
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

/**
 * 获取华为运动健康同步状态（公开只读，不含任何敏感令牌）
 * GET /api/health/status
 */
router.get('/status', async (req, res) => {
    try {
        const status = await huaweiHealthSync.getStatus();
        res.json({ success: true, ...status });
    } catch (error) {
        console.error('Error in GET /api/health/status:', error);
        res.status(500).json({ success: false, error: 'Server error', details: error.message });
    }
});

/**
 * 手动/外部客户端（如 MacroDroid）直接上报心率/血氧/压力/步数
 * POST /api/health
 * Body: { secret, heartRate?, spo2?, stress?, steps?, timestamp?, device? }
 */
router.post('/', async (req, res) => {
    if (!verifySecret(req, res)) return;

    try {
        const { heartRate, spo2, stress, steps, timestamp, device } = req.body || {};
        const result = await healthRecorder.recordManual({
            heartRate,
            spo2,
            stress,
            steps,
            timestamp,
            device: device || '',
            source: 'manual'
        });
        res.json({ success: true, ...result });
    } catch (error) {
        const status = error.message.includes('must be') || error.message.includes('required') || error.message.includes('Invalid') ? 400 : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

/**
 * 手动触发一次华为云端同步（需要 secret）
 * POST /api/health/sync
 * Body: { secret, days?: 2 }
 */
router.post('/sync', async (req, res) => {
    if (!verifySecret(req, res)) return;

    try {
        const days = parseInt(req.body?.days || req.query?.days || '2', 10) || 2;
        const result = await huaweiHealthSync.syncNow({ days });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

/**
 * 获取华为 OAuth 授权链接（方便 180 天后重新授权，需要 secret）
 * GET /api/health/huawei/auth-url?secret=...
 */
router.get('/huawei/auth-url', (req, res) => {
    if (!verifySecret(req, res)) return;
    res.json({
        success: true,
        authUrl: huaweiHealthSync.getAuthUrl(),
        region: huaweiHealthSync.region
    });
});

/**
 * 用 OAuth 回调授权码换取并持久化 Token，随后自动同步最近 7 天数据（需要 secret）
 * POST /api/health/huawei/exchange
 * Body: { secret, code, days?: 7 }
 */
router.post('/huawei/exchange', async (req, res) => {
    if (!verifySecret(req, res)) return;

    try {
        const code = req.body?.code;
        if (!code) {
            return res.status(400).json({ success: false, error: 'Missing code' });
        }
        const doc = await huaweiHealthSync.exchangeCode(code);
        const days = parseInt(req.body?.days || '7', 10) || 7;
        let syncResult = null;
        try {
            syncResult = await huaweiHealthSync.syncNow({ days });
        } catch (syncErr) {
            syncResult = { success: false, error: syncErr.message };
        }
        res.json({
            success: true,
            uid: doc.uid,
            refreshTokenExpiresAt: doc.refreshExpiresAt ? new Date(doc.refreshExpiresAt) : null,
            syncResult
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
