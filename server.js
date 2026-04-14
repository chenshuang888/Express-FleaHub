require('dotenv').config();
const express = require('express');
const path = require('path');
const mysql = require('mysql2/promise');
const cors = require('cors');
const multer = require('multer');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const redis = require('redis');

// 验证必需的环境变量
const requiredEnvVars = ['JWT_SECRET', 'DB_HOST', 'DB_PASSWORD', 'EMAIL_USER', 'EMAIL_PASS'];
const missingVars = requiredEnvVars.filter(varName => !process.env[varName]);
if (missingVars.length > 0) {
    console.error('❌ 错误: 缺少必需的环境变量:', missingVars.join(', '));
    console.error('请检查 .env 文件配置，参考 .env.example');
    process.exit(1);
}

// 上传文件所需
const { uploadMultipleToCOS } = require('./utils/uploadToCOS.js');
const { uploadToCOS } = require('./utils/uploadToCOS.js');
const { dbConfig } = require('./config/cloud.js');

const app = express();
const port = process.env.PORT || 3000;
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 5 * 1024 * 1024 // 限制5MB
    }
});

// 中间件
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// 静态文件服务
app.use(express.static(path.join(__dirname, 'public'), { index: ['index.html'] }));

const JWT_SECRET = process.env.JWT_SECRET;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

console.log(`🚀 环境: ${IS_PRODUCTION ? '生产' : '开发'}`);
console.log(`🔑 JWT密钥已加载: ${JWT_SECRET ? '✅' : '❌'}`);

// 统一错误响应函数
const errorResponse = (res, statusCode, message, error = null) => {
    const response = {
        success: false,
        message
    };

    // 只在开发环境返回详细错误信息
    if (!IS_PRODUCTION && error) {
        response.debug = error.message;
        response.stack = error.stack;
    }

    return res.status(statusCode).json(response);
};


// 创建数据库连接池（推荐使用连接池）
let pool;
try {
    pool = mysql.createPool(dbConfig);
    console.log('数据库连接池创建成功');
} catch (error) {
    console.error('创建数据库连接池失败:', error);
}

// API接口：用户注册（接收前端提交的数据）
app.post('/api/register', verifyCode, async (req, res) => {
    const startTime = Date.now();

    try {
        // 从前端请求体中获取数据并清理
        const { username, email, password, invitationCode } = req.body;
        const cleanUsername = username?.trim();
        const cleanEmail = email?.trim().toLowerCase();

        // 1. 验证必填字段
        if (!cleanUsername || !cleanEmail || !password || !invitationCode) {
            console.warn(`[注册] 缺少必填字段 - Email: ${cleanEmail}`);
            return res.status(400).json({
                success: false,
                message: '请填写所有必填字段'
            });
        }

        // 2. 用户名验证：3-20位字符
        if (cleanUsername.length < 3 || cleanUsername.length > 20) {
            return res.status(400).json({
                success: false,
                message: '用户名必须为3-20个字符'
            });
        }

        // 3. 邮箱验证：标准邮箱格式
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                message: '邮箱格式不正确'
            });
        }

        // 4. 密码验证：至少6位
        if (password.length < 6) {
            return res.status(400).json({
                success: false,
                message: '密码至少需要6位字符'
            });
        }

        // 5. 验证邀请码
        const currentInvitationCode = process.env.INVITATION_CODE;
        if (invitationCode !== currentInvitationCode) {
            console.warn(`[注册] 邀请码错误 - Email: ${cleanEmail}, Code: ${invitationCode}`);
            return res.status(400).json({
                success: false,
                message: '邀请码错误，请检查后重试'
            });
        }

        // 6. 加密密码
        const saltRounds = 12;
        const hashedPassword = await bcrypt.hash(password, saltRounds);

        // 7. 插入数据到数据库
        try {
            const [result] = await pool.execute(
                'INSERT INTO users (username, email, password) VALUES (?, ?, ?)',
                [cleanUsername, cleanEmail, hashedPassword]
            );

            const duration = Date.now() - startTime;
            console.log(`[注册成功] ID: ${result.insertId}, Email: ${cleanEmail}, 耗时: ${duration}ms`);

            return res.status(201).json({
                success: true,
                message: '注册成功',
                data: {
                    userId: result.insertId,
                    username: cleanUsername,
                    email: cleanEmail
                }
            });
        } catch (dbError) {
            // 处理数据库唯一约束冲突
            if (dbError.code === 'ER_DUP_ENTRY') {
                if (dbError.message.includes('username')) {
                    console.warn(`[注册] 用户名已存在 - Username: ${cleanUsername}`);
                    return res.status(409).json({
                        success: false,
                        message: '该用户名已被使用，请更换'
                    });
                } else if (dbError.message.includes('email')) {
                    console.warn(`[注册] 邮箱已注册 - Email: ${cleanEmail}`);
                    return res.status(409).json({
                        success: false,
                        message: '该邮箱已被注册'
                    });
                }
            }
            throw dbError; // 其他数据库错误抛出到外层处理
        }
    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[注册失败] 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '服务器错误，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// 密码登录接口
app.post('/api/passwordlogin', async (req, res) => {
    const startTime = Date.now();

    try {
        const { email, password } = req.body;
        const cleanEmail = email?.trim().toLowerCase();

        // 1. 验证必填字段
        if (!cleanEmail || !password) {
            console.warn('[密码登录] 缺少必填字段');
            return res.status(400).json({
                success: false,
                message: '邮箱和密码不能为空'
            });
        }

        // 2. 验证邮箱格式
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                message: '邮箱格式不正确'
            });
        }

        // 3. 查询数据库，验证用户是否存在
        const [users] = await pool.execute(
            'SELECT * FROM users WHERE email = ?',
            [cleanEmail]
        );

        if (users.length === 0) {
            console.warn(`[密码登录] 用户不存在 - Email: ${cleanEmail}`);
            return res.status(401).json({
                success: false,
                message: '邮箱或密码错误'
            });
        }

        const user = users[0];

        // 4. 验证密码
        const isPasswordValid = await bcrypt.compare(password, user.password);

        if (!isPasswordValid) {
            console.warn(`[密码登录] 密码错误 - Email: ${cleanEmail}`);
            return res.status(401).json({
                success: false,
                message: '邮箱或密码错误'
            });
        }

        // 5. 生成 JWT Token
        const token = jwt.sign(
            {
                id: user.id,
                username: user.username,
                email: user.email
            },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        const duration = Date.now() - startTime;
        console.log(`[密码登录] 成功 - User: ${user.username}, Email: ${cleanEmail}, 耗时: ${duration}ms`);

        return res.status(200).json({
            success: true,
            message: '登录成功',
            data: {
                token,
                user: {
                    id: user.id,
                    username: user.username,
                    email: user.email,
                    avatar_url: user.avatar_url
                }
            }
        });

    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[密码登录] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '服务器错误，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});
// 验证码登录接口
app.post('/api/codelogin', verifyCode, async (req, res) => {
    const startTime = Date.now();

    try {
        const { email } = req.body;
        const cleanEmail = email?.trim().toLowerCase();

        // 1. 验证邮箱格式
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!cleanEmail || !emailRegex.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                message: '邮箱格式不正确'
            });
        }

        // 2. 查询数据库，验证用户是否存在
        const [users] = await pool.execute(
            'SELECT * FROM users WHERE email = ?',
            [cleanEmail]
        );

        if (users.length === 0) {
            console.warn(`[验证码登录] 用户不存在 - Email: ${cleanEmail}`);
            return res.status(401).json({
                success: false,
                message: '该邮箱未注册'
            });
        }

        const user = users[0];

        // 3. 生成 JWT Token
        const token = jwt.sign(
            {
                id: user.id,
                username: user.username,
                email: user.email
            },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        const duration = Date.now() - startTime;
        console.log(`[验证码登录] 成功 - User: ${user.username}, Email: ${cleanEmail}, 耗时: ${duration}ms`);

        return res.status(200).json({
            success: true,
            message: '登录成功',
            data: {
                token,
                user: {
                    id: user.id,
                    username: user.username,
                    email: user.email,
                    avatar_url: user.avatar_url
                }
            }
        });

    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[验证码登录] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '服务器错误，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// 修改密码接口
app.put('/api/revisepassword', verifyCode, async (req, res) => {
    const startTime = Date.now();
    let connection;

    try {
        const { email, password } = req.body;
        const cleanEmail = email?.trim().toLowerCase();

        // 1. 验证必填字段
        if (!cleanEmail || !password) {
            console.warn('[修改密码] 缺少必填字段');
            return res.status(400).json({
                success: false,
                message: '邮箱和密码不能为空'
            });
        }

        // 2. 验证邮箱格式
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                message: '邮箱格式不正确'
            });
        }

        // 3. 验证密码长度
        if (password.length < 6) {
            return res.status(400).json({
                success: false,
                message: '密码至少需要6位字符'
            });
        }

        // 4. 检查用户是否存在
        const [users] = await pool.execute(
            'SELECT id FROM users WHERE email = ?',
            [cleanEmail]
        );

        if (users.length === 0) {
            console.warn(`[修改密码] 用户不存在 - Email: ${cleanEmail}`);
            return res.status(404).json({
                success: false,
                message: '该邮箱未注册'
            });
        }

        // 5. 加密新密码
        const saltRounds = 12;
        const hashedPassword = await bcrypt.hash(password, saltRounds);

        // 6. 获取数据库连接并开始事务
        connection = await pool.getConnection();
        await connection.beginTransaction();

        // 7. 更新密码
        const [result] = await connection.execute(
            'UPDATE users SET password = ?, updated_at = NOW() WHERE email = ?',
            [hashedPassword, cleanEmail]
        );

        // 8. 检查是否成功更新
        if (result.affectedRows === 0) {
            await connection.rollback();
            console.error(`[修改密码] 更新失败 - Email: ${cleanEmail}`);
            return res.status(500).json({
                success: false,
                message: '密码更新失败，请重试'
            });
        }

        // 9. 提交事务
        await connection.commit();

        const duration = Date.now() - startTime;
        console.log(`[修改密码] 成功 - Email: ${cleanEmail}, 耗时: ${duration}ms`);

        // 10. 返回成功响应
        return res.status(200).json({
            success: true,
            message: '密码修改成功'
        });

    } catch (error) {
        // 错误处理：回滚事务
        if (connection) {
            await connection.rollback();
        }

        const duration = Date.now() - startTime;
        console.error(`[修改密码] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '服务器错误，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    } finally {
        // 释放数据库连接
        if (connection) {
            connection.release();
        }
    }
});

// 健康检查接口
app.get('/api/health', async (req, res) => {
    const health = {
        status: 'ok',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        environment: IS_PRODUCTION ? 'production' : 'development'
    };

    // 检查数据库连接
    try {
        await pool.query('SELECT 1');
        health.database = 'connected';
    } catch (error) {
        health.database = 'disconnected';
        health.status = 'error';
    }

    // 检查 Redis 连接
    try {
        await client.ping();
        health.redis = 'connected';
    } catch (error) {
        health.redis = 'disconnected';
        health.status = 'error';
    }

    const statusCode = health.status === 'ok' ? 200 : 503;
    res.status(statusCode).json(health);
});

// 验证 Token 的中间件
const authenticateToken = (req, res, next) => {
    // 从请求头获取 token
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];  // Bearer TOKEN

    if (!token) {
        return res.status(401).json({
            success: false,
            message: '访问令牌不存在'
        });
    }

    // 验证 token
    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(403).json({
                success: false,
                message: '令牌无效或已过期'
            });
        }

        // token 验证成功，将用户信息添加到请求对象
        req.user = decoded;
        next();  // 继续执行下一个中间件或路由处理函数
    });
};

// 商品发布接口
app.post('/api/goodsubmit', authenticateToken, upload.array('images'), async (req, res) => {
    const startTime = Date.now();
    let connection;

    try {
        const { title, describe, category, status } = req.body;
        const { id, username } = req.user;
        const images = req.files;

        // 1. 验证必填字段
        if (!title || !describe || !category || !status) {
            console.warn(`[商品发布] 缺少必填字段 - User: ${username}`);
            return res.status(400).json({
                success: false,
                message: '请填写所有必填字段'
            });
        }

        // 2. 验证标题长度
        const cleanTitle = title.trim();
        if (cleanTitle.length < 5) {
            return res.status(400).json({
                success: false,
                message: '商品标题至少需要5个字符'
            });
        }
        if (cleanTitle.length > 100) {
            return res.status(400).json({
                success: false,
                message: '商品标题不能超过100个字符'
            });
        }

        // 3. 验证描述长度
        const cleanDescribe = describe.trim();
        if (cleanDescribe.length < 10) {
            return res.status(400).json({
                success: false,
                message: '商品描述至少需要10个字符'
            });
        }
        if (cleanDescribe.length > 500) {
            return res.status(400).json({
                success: false,
                message: '商品描述不能超过500个字符'
            });
        }

        // 4. 验证图片
        if (!images || images.length === 0) {
            return res.status(400).json({
                success: false,
                message: '请至少上传一张商品图片'
            });
        }

        if (images.length > 5) {
            return res.status(400).json({
                success: false,
                message: '最多只能上传5张图片'
            });
        }

        // 5. 上传图片到腾讯云 COS
        console.log(`[商品发布] 开始上传图片 - User: ${username}, 图片数量: ${images.length}`);
        const imageUrls = await uploadMultipleToCOS(images, 'goods');
        console.log(`[商品发布] 图片上传成功 - URLs:`, imageUrls);

        // 6. 获取数据库连接并开始事务
        connection = await pool.getConnection();
        await connection.beginTransaction();

        // 7. 保存商品信息到数据库
        const [result] = await connection.execute(
            `INSERT INTO goods (title, description, category, status, image_urls, userid)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
                cleanTitle,
                cleanDescribe,
                category,
                status,
                JSON.stringify(imageUrls),
                id
            ]
        );

        const goodsId = result.insertId;

        // 8. 提交事务
        await connection.commit();

        const duration = Date.now() - startTime;
        console.log(`[商品发布] 成功 - ID: ${goodsId}, User: ${username}, 耗时: ${duration}ms`);

        // 9. 返回成功响应
        return res.status(201).json({
            success: true,
            message: '商品发布成功',
            data: {
                id: goodsId,
                title: cleanTitle,
                category,
                status,
                imageUrls: imageUrls,
                createdAt: new Date().toISOString()
            }
        });

    } catch (error) {
        // 错误处理：回滚事务
        if (connection) {
            await connection.rollback();
        }

        const duration = Date.now() - startTime;
        console.error(`[商品发布] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        // 根据错误类型返回不同的消息
        let errorMessage = '发布失败，请重试';
        let statusCode = 500;

        if (error.code === 'ER_DATA_TOO_LONG') {
            errorMessage = '输入内容过长，请检查标题和描述长度';
            statusCode = 400;
        } else if (error.message.includes('文件上传失败')) {
            errorMessage = '图片上传失败，请检查图片格式和大小';
            statusCode = 400;
        } else if (error.code === 'ER_NO_REFERENCED_ROW') {
            errorMessage = '选择的分类不存在';
            statusCode = 400;
        }

        return res.status(statusCode).json({
            success: false,
            message: errorMessage,
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    } finally {
        // 释放数据库连接
        if (connection) {
            connection.release();
        }
    }
});

app.get('/api/goods', authenticateToken, async (req, res) => {
    try {
        const { category = 'all', page = 1, limit = 10 } = req.query;

        console.log('收到请求参数:', { category, page, limit });

        // 参数处理和验证
        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.min(50, Math.max(1, parseInt(limit) || 10));
        const offset = (pageNum - 1) * limitNum;

        console.log('处理后的参数:', { pageNum, limitNum, offset });

        let sql;
        let params;

        if (category === 'all') {
    sql = `SELECT id, title, description, category, status, image_urls, userid, created_at 
           FROM goods 
           ORDER BY created_at DESC 
           LIMIT ${limitNum} OFFSET ${offset}`;
    params = [];
} else {
    sql = `SELECT id, title, description, category, status, image_urls, userid, created_at 
           FROM goods 
           WHERE category = ? 
           ORDER BY created_at DESC 
           LIMIT ${limitNum} OFFSET ${offset}`;
    params = [category];
}


        console.log('执行SQL:', sql);

        // 使用参数化查询
        const [rows] = await pool.execute(sql, params);

        console.log(`查询成功: ${rows.length} 条数据`);

        // 处理图片URL
        const goods = rows.map(item => {
            let imageUrls = [];

            try {
                if (item.image_urls) {
                    if (typeof item.image_urls === 'string' && item.image_urls.startsWith('[')) {
                        imageUrls = JSON.parse(item.image_urls);
                    } else if (typeof item.image_urls === 'string') {
                        imageUrls = [item.image_urls];
                    } else if (Array.isArray(item.image_urls)) {
                        imageUrls = item.image_urls;
                    }
                }
            } catch (parseError) {
                console.warn('解析图片URL失败:', parseError);
                imageUrls = [];
            }

            return {
                ...item,
                image_urls: imageUrls
            };
        });

        res.json({
            success: true,
            data: goods,
            hasMore: rows.length === limitNum,
            pagination: {
                page: pageNum,
                limit: limitNum
            }
        });

    } catch (error) {
        console.error('获取商品失败:', error);
        console.error('错误详情:', {
            message: error.message,
            code: error.code,
            sql: error.sql
        });
        res.status(500).json({
            success: false,
            message: '获取商品列表失败: ' + error.message
        });
    }
});

// 获取用户商品列表接口
app.get('/api/orders', authenticateToken, async (req, res) => {
    const startTime = Date.now();

    try {
        const { page = 1, limit = 10 } = req.query;
        const { id: userid, username } = req.user;

        // 参数处理和验证
        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.min(50, Math.max(1, parseInt(limit) || 10)); // 限制最大50条
        const offset = (pageNum - 1) * limitNum;

        console.log(`[获取用户商品] User: ${username}, Page: ${pageNum}, Limit: ${limitNum}`);


        
        // 修改后
const sql = `SELECT id, title, description, category, status, image_urls, userid, created_at 
             FROM goods 
             WHERE userid = ? 
             ORDER BY created_at DESC 
             LIMIT ${limitNum} OFFSET ${offset}`;
const [rows] = await pool.execute(sql, [userid]);

        // 处理图片URL
        const goods = rows.map(item => {
            let imageUrls = [];

            try {
                if (item.image_urls) {
                    if (typeof item.image_urls === 'string' && item.image_urls.startsWith('[')) {
                        imageUrls = JSON.parse(item.image_urls);
                    } else if (typeof item.image_urls === 'string') {
                        imageUrls = [item.image_urls];
                    } else if (Array.isArray(item.image_urls)) {
                        imageUrls = item.image_urls;
                    }
                }
            } catch (parseError) {
                console.warn(`[获取用户商品] 解析图片URL失败 - GoodID: ${item.id}`, parseError.message);
                imageUrls = [];
            }

            return {
                ...item,
                image_urls: imageUrls
            };
        });

        const duration = Date.now() - startTime;
        console.log(`[获取用户商品] 成功 - User: ${username}, 数量: ${rows.length}, 耗时: ${duration}ms`);

        return res.status(200).json({
            success: true,
            data: goods,
            hasMore: rows.length === limitNum,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total: rows.length
            }
        });

    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[获取用户商品] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '获取商品列表失败，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// 获取指定用户信息接口
app.get('/api/getuser', authenticateToken, async (req, res) => {
    const startTime = Date.now();

    try {
        const { userid } = req.query;

        // 验证参数
        if (!userid) {
            console.warn('[获取用户] 缺少用户ID参数');
            return res.status(400).json({
                success: false,
                message: '缺少用户ID参数'
            });
        }

        // 查询数据库，只获取需要的字段
        const [users] = await pool.execute(
            'SELECT id, username, qq FROM users WHERE id = ?',
            [userid]
        );

        if (users.length === 0) {
            console.warn(`[获取用户] 用户不存在 - ID: ${userid}`);
            return res.status(404).json({
                success: false,
                message: '用户不存在'
            });
        }

        const user = users[0];
        const duration = Date.now() - startTime;
        console.log(`[获取用户] 成功 - User: ${user.username}, 耗时: ${duration}ms`);

        return res.status(200).json({
            success: true,
            user: {
                username: user.username,
                phone: user.qq
            }
        });
    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[获取用户] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '服务器错误，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// 删除商品接口
// 删除商品接口
app.delete('/api/deleteGood', authenticateToken, async (req, res) => {
    const startTime = Date.now();

    try {
        const { goodid } = req.body;
        const { id: userId, username } = req.user;

        // 验证参数
        if (!goodid) {
            console.warn(`[删除商品] 缺少商品ID - User: ${username}`);
            return res.status(400).json({
                success: false,
                message: '商品ID不能为空'
            });
        }

        // 先查询商品是否存在且属于当前用户
        const [goods] = await pool.execute(
            'SELECT id, userid, title FROM goods WHERE id = ?',
            [goodid]
        );

        if (goods.length === 0) {
            console.warn(`[删除商品] 商品不存在 - ID: ${goodid}, User: ${username}`);
            return res.status(404).json({
                success: false,
                message: '商品不存在'
            });
        }

        const good = goods[0];

        // 验证商品是否属于当前用户
        if (good.userid !== userId) {
            console.warn(`[删除商品] 无权限 - GoodID: ${goodid}, Owner: ${good.userid}, User: ${userId}`);
            return res.status(403).json({
                success: false,
                message: '您没有权限删除此商品'
            });
        }

        // 执行删除操作
        const [deleteResult] = await pool.execute(
            'DELETE FROM goods WHERE id = ?',
            [goodid]
        );

        if (deleteResult.affectedRows === 0) {
            console.error(`[删除商品] 删除失败 - ID: ${goodid}`);
            return res.status(500).json({
                success: false,
                message: '删除失败，请重试'
            });
        }

        const duration = Date.now() - startTime;
        console.log(`[删除商品] 成功 - ID: ${goodid}, Title: ${good.title}, User: ${username}, 耗时: ${duration}ms`);

        return res.status(200).json({
            success: true,
            message: '商品删除成功'
        });

    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[删除商品] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '服务器错误，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

app.get('/api/search', authenticateToken, async (req, res) => {
    try {
        const { q } = req.query;

        if (!q || q.trim() === '') {
            return res.status(400).json({
                success: false,
                message: '搜索关键词不能为空'
            });
        }

        const searchQuery = q.trim();
        console.log('搜索请求:', { query: searchQuery });

        let results = [];

        // 如果是用户名，搜索该用户的商品
        if (isLikelyUsername(searchQuery)) {
            console.log('检测到用户名搜索，查找该用户的商品');
            results = await searchGoodsByUsername(searchQuery);
            if (!results.length) {
                console.log('fail');

                results = await searchGoodsByKeyword(searchQuery);
            }
        } else {
            // 否则按商品关键词搜索
            console.log('按商品关键词搜索');
            results = await searchGoodsByKeyword(searchQuery);
            if (!results.length) {
                results = await searchGoodsByUsername(searchQuery);
            }
        }

        console.log(`搜索成功: ${results.length} 条结果`);

        res.json({
            success: true,
            data: results
        });

    } catch (error) {
        console.error('搜索失败:', error);
        res.status(500).json({
            success: false,
            message: '搜索失败: ' + error.message
        });
    }
});

// 智能推测函数 - 判断是否是用户名
function isLikelyUsername(query) {
    // 用户名特征：较短、纯中文或英文数字
    return (query.length <= 8 && /^[\u4e00-\u9fa5]+$/.test(query)) ||
        (query.length <= 12 && /^[a-zA-Z0-9_]+$/.test(query));
}

// 添加这个函数到你的后端代码中
function processImageUrls(imageUrls) {
    let urls = [];
    try {
        if (imageUrls) {
            if (typeof imageUrls === 'string' && imageUrls.startsWith('[')) {
                urls = JSON.parse(imageUrls);
            } else if (typeof imageUrls === 'string') {
                urls = [imageUrls];
            } else if (Array.isArray(imageUrls)) {
                urls = imageUrls;
            }
        }
    } catch (error) {
        console.warn('解析图片URL失败:', error);
    }
    return urls;
}

// 根据用户名搜索该用户的商品
async function searchGoodsByUsername(username) {
    const searchQuery = `%${username}%`;

    const sql = `
        SELECT g.id, g.title, g.description, g.category, g.status, g.image_urls, g.userid, g.created_at
        FROM goods g
        INNER JOIN users u ON g.userid = u.id
        WHERE u.username LIKE ?
        ORDER BY g.created_at DESC 
    `;

    const [rows] = await pool.execute(sql, [searchQuery]);

    const goods = rows.map(item => ({
        ...item,
        image_urls: processImageUrls(item.image_urls)
    }));

    return goods;
}

// 根据关键词搜索商品
async function searchGoodsByKeyword(keyword) {
    const searchQuery = `%${keyword}%`;

    const sql = `
        SELECT id, title, description, category, status, image_urls, userid, created_at
        FROM goods 
        WHERE title LIKE ? OR description LIKE ? OR category LIKE ?
        ORDER BY 
            CASE 
                WHEN title LIKE ? THEN 3
                WHEN category LIKE ? THEN 2 
                WHEN description LIKE ? THEN 1
                ELSE 0
            END DESC,
            created_at DESC 
    `;

    const [rows] = await pool.execute(sql, [
        searchQuery, searchQuery, searchQuery,
        searchQuery, searchQuery, searchQuery
    ]);

    const goods = rows.map(item => ({
        ...item,
        image_urls: processImageUrls(item.image_urls)
    }));

    return goods;
}

// 修改个人信息接口
app.put('/api/reviseperson', authenticateToken, upload.single('avatar'), async (req, res) => {
    const startTime = Date.now();
    let connection;

    try {
        const { username, qq } = req.body;
        const { id, username: currentUsername } = req.user;
        const avatarFile = req.file;

        // 1. 查询用户当前信息
        const [users] = await pool.execute(
            'SELECT remaining_chances FROM users WHERE id = ?',
            [id]
        );

        if (users.length === 0) {
            console.warn(`[修改个人信息] 用户不存在 - ID: ${id}`);
            return res.status(404).json({
                success: false,
                message: '用户不存在'
            });
        }

        const user = users[0];
        const remainingChances = user.remaining_chances;

        // 2. 检查修改次数
        if (remainingChances <= 0) {
            console.warn(`[修改个人信息] 本月次数已用完 - User: ${currentUsername}`);
            return res.status(400).json({
                success: false,
                message: '本月修改次数已用完，请下月再试'
            });
        }

        // 3. 验证必填字段
        const cleanUsername = username?.trim();
        const cleanQQ = qq?.trim();

        if (!cleanUsername || !cleanQQ) {
            console.warn(`[修改个人信息] 缺少必填字段 - User: ${currentUsername}`);
            return res.status(400).json({
                success: false,
                message: '请填写所有必填字段'
            });
        }

        // 4. 验证用户名长度
        if (cleanUsername.length < 2) {
            return res.status(400).json({
                success: false,
                message: '用户名至少需要2个字符'
            });
        }
        if (cleanUsername.length > 20) {
            return res.status(400).json({
                success: false,
                message: '用户名不能超过20个字符'
            });
        }

        // 5. 验证QQ号格式
        const qqRegex = /^[1-9][0-9]{4,10}$/;
        if (!qqRegex.test(cleanQQ)) {
            return res.status(400).json({
                success: false,
                message: '请输入正确的QQ号（5-11位数字）'
            });
        }

        // 6. 上传头像到腾讯云 COS（如果有新头像）
        let avatarUrl = null;
        if (avatarFile) {
            console.log(`[修改个人信息] 开始上传头像 - User: ${currentUsername}`);
            avatarUrl = await uploadToCOS(avatarFile, 'users');
            console.log(`[修改个人信息] 头像上传成功 - URL: ${avatarUrl}`);
        }

        // 7. 获取数据库连接并开始事务
        connection = await pool.getConnection();
        await connection.beginTransaction();

        // 8. 构建更新字段
        let updateFields = ['username = ?', 'qq = ?', 'remaining_chances = ?'];
        let updateValues = [cleanUsername, cleanQQ, 0];

        if (avatarUrl) {
            updateFields.push('avatar_url = ?');
            updateValues.push(avatarUrl);
        }

        updateValues.push(id);

        // 9. 更新用户信息到数据库
        const [result] = await connection.execute(
            `UPDATE users SET ${updateFields.join(', ')}, updated_at = NOW() WHERE id = ?`,
            updateValues
        );

        // 10. 检查是否成功更新
        if (result.affectedRows === 0) {
            await connection.rollback();
            console.error(`[修改个人信息] 更新失败 - User: ${currentUsername}`);
            return res.status(500).json({
                success: false,
                message: '更新失败，请重试'
            });
        }

        // 11. 提交事务
        await connection.commit();

        const duration = Date.now() - startTime;
        console.log(`[修改个人信息] 成功 - User: ${cleanUsername}, 耗时: ${duration}ms`);

        // 12. 返回成功响应
        return res.status(200).json({
            success: true,
            message: '信息修改成功',
            data: {
                id: id,
                username: cleanUsername,
                qq: cleanQQ,
                avatar: avatarUrl,
                remaining_chances: 0
            }
        });

    } catch (error) {
        // 错误处理：回滚事务
        if (connection) {
            await connection.rollback();
        }

        const duration = Date.now() - startTime;
        console.error(`[修改个人信息] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        // 根据错误类型返回不同的消息
        let errorMessage = '修改失败，请重试';
        let statusCode = 500;

        if (error.code === 'ER_DUP_ENTRY') {
            errorMessage = '用户名已存在，请更换其他用户名';
            statusCode = 409;
        } else if (error.code === 'ER_DATA_TOO_LONG') {
            errorMessage = '输入内容过长，请检查用户名长度';
            statusCode = 400;
        } else if (error.message.includes('文件上传失败')) {
            errorMessage = '头像上传失败，请检查图片格式和大小';
            statusCode = 400;
        }

        return res.status(statusCode).json({
            success: false,
            message: errorMessage,
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    } finally {
        // 释放数据库连接
        if (connection) {
            connection.release();
        }
    }
});

// 获取当前用户信息接口
app.get('/api/getmymassage', authenticateToken, async (req, res) => {
    const startTime = Date.now();

    try {
        const { id } = req.user;

        // 查询数据库，获取用户信息
        const [users] = await pool.execute(
            'SELECT username, qq, avatar_url, remaining_chances FROM users WHERE id = ?',
            [id]
        );

        if (users.length === 0) {
            console.warn(`[获取用户信息] 用户不存在 - ID: ${id}`);
            return res.status(404).json({
                success: false,
                message: '用户不存在'
            });
        }

        const user = users[0];
        const duration = Date.now() - startTime;
        console.log(`[获取用户信息] 成功 - User: ${user.username}, 耗时: ${duration}ms`);

        return res.status(200).json({
            success: true,
            user: {
                username: user.username,
                phone: user.qq,
                avatar: user.avatar_url,
                remainingchances: user.remaining_chances
            }
        });
    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[获取用户信息] 失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '服务器错误，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// 每月1号凌晨重置次数
cron.schedule('0 0 1 * *', async () => {
    console.log('🔄 重置用户修改次数...');
    try {
        const [result] = await pool.execute('UPDATE users SET remaining_chances = 1');
        console.log(`✅ 重置了 ${result.affectedRows} 个用户`);
    } catch (error) {
        console.error('❌ 重置失败:', error);
    }
}, {
    timezone: "Asia/Shanghai"
});

console.log('✅ 定时任务已启动');

// 创建 Redis 客户端
const client = redis.createClient({
    socket: {
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT) || 6379
    }
});

// 连接 Redis
client.connect().catch(console.error);

// Redis 错误处理
client.on('error', (err) => {
    console.log('Redis错误: ', err);
});


const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.qq.com',
    port: parseInt(process.env.EMAIL_PORT) || 587,
    secure: false, // true for 465, false for other ports
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});
// 3. 生成随机验证码
function generateVerificationCode() {
    return Math.random().toString().slice(2, 8); // 6位数字验证码
}
// 发送验证码接口
app.post('/api/send-verification-code', async (req, res) => {
    const startTime = Date.now();

    try {
        const { email } = req.body;
        const cleanEmail = email?.trim().toLowerCase();

        // 1. 验证邮箱格式
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!cleanEmail || !emailRegex.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                message: '请输入正确的邮箱地址'
            });
        }

        // 2. 检查发送频率（防止滥用）
        const lastSent = await client.get(`rate_limit:${cleanEmail}`);
        if (lastSent) {
            const ttl = await client.ttl(`rate_limit:${cleanEmail}`);
            console.warn(`[验证码] 发送过于频繁 - Email: ${cleanEmail}, 剩余: ${ttl}秒`);
            return res.status(429).json({
                success: false,
                message: `请${ttl}秒后再试`
            });
        }

        // 3. 生成验证码
        const code = generateVerificationCode();
        console.log(`[验证码] 生成成功 - Email: ${cleanEmail}, Code: ${code}`);

        // 4. 存储到 Redis（5分钟过期）
        await client.setEx(`verification:${cleanEmail}`, 300, code);

        // 5. 设置频率限制（60秒内不能重复发送）
        await client.setEx(`rate_limit:${cleanEmail}`, 60, '1');

        // 6. 发送邮件
        await transporter.sendMail({
            from: `"龙王山电子厂" <${process.env.EMAIL_USER}>`,
            to: cleanEmail,
            subject: '【龙王山电子厂】验证码',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f9f9f9;">
                    <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 20px; border-radius: 10px 10px 0 0;">
                        <h2 style="color: #ffffff; margin: 0; text-align: center;">验证码</h2>
                    </div>
                    <div style="background: #ffffff; padding: 30px; border-radius: 0 0 10px 10px;">
                        <p style="font-size: 16px; color: #333;">您好！</p>
                        <p style="font-size: 14px; color: #666;">您正在进行身份验证，验证码为：</p>
                        <div style="background: #f4f4f4; padding: 20px; text-align: center; font-size: 32px; font-weight: bold; letter-spacing: 8px; margin: 25px 0; border-radius: 8px; color: #667eea;">
                            ${code}
                        </div>
                        <p style="font-size: 14px; color: #666;">验证码 <strong style="color: #667eea;">5分钟</strong> 内有效，请尽快完成验证。</p>
                        <p style="font-size: 14px; color: #999; margin-top: 20px;">如果这不是您本人的操作，请忽略此邮件。</p>
                        <hr style="border: none; border-top: 1px solid #eee; margin: 25px 0;">
                        <p style="color: #999; font-size: 12px; text-align: center;">此为系统邮件，请勿回复</p>
                    </div>
                </div>
            `
        });

        const duration = Date.now() - startTime;
        console.log(`[验证码] 发送成功 - Email: ${cleanEmail}, 耗时: ${duration}ms`);

        return res.status(200).json({
            success: true,
            message: '验证码已发送，请查收邮箱'
        });

    } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[验证码] 发送失败 - 耗时: ${duration}ms, 错误:`, error.message);

        return res.status(500).json({
            success: false,
            message: '验证码发送失败，请稍后重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// 验证验证码中间件
async function verifyCode(req, res, next) {
    try {
        const { email, verificationCode } = req.body;
        const cleanEmail = email?.trim().toLowerCase();

        // 1. 验证必填字段
        if (!cleanEmail || !verificationCode) {
            console.warn('[验证码] 缺少必填字段');
            return res.status(400).json({
                success: false,
                message: '邮箱和验证码不能为空'
            });
        }

        // 2. 从 Redis 获取存储的验证码
        const storedCode = await client.get(`verification:${cleanEmail}`);

        if (!storedCode) {
            console.warn(`[验证码] 已过期 - Email: ${cleanEmail}`);
            return res.status(400).json({
                success: false,
                message: '验证码已过期，请重新获取'
            });
        }

        // 3. 验证码比对
        if (storedCode !== verificationCode.trim()) {
            console.warn(`[验证码] 错误 - Email: ${cleanEmail}, 输入: ${verificationCode}, 正确: ${storedCode}`);
            return res.status(400).json({
                success: false,
                message: '验证码错误，请检查后重试'
            });
        }

        // 4. 验证通过，删除验证码（防止重复使用）
        await client.del(`verification:${cleanEmail}`);
        console.log(`[验证码] 验证成功 - Email: ${cleanEmail}`);

        next();
    } catch (error) {
        console.error('[验证码] 验证失败:', error.message);
        return res.status(500).json({
            success: false,
            message: '验证码验证失败，请重试',
            debug: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
}

// 全局错误处理中间件
app.use((err, req, res, next) => {
    console.error('❌ 未捕获的错误:', err);

    // 处理 Multer 文件上传错误
    if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
            success: false,
            message: '文件大小超过限制（最大5MB）'
        });
    }

    // 处理 JSON 解析错误
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({
            success: false,
            message: '请求数据格式错误'
        });
    }

    // 其他错误
    return errorResponse(res, 500, '服务器内部错误', err);
});

// 404 处理
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: '请求的资源不存在'
    });
});

// 优雅关闭
process.on('SIGTERM', async () => {
    console.log('📴 收到 SIGTERM 信号，准备关闭服务器...');

    // 关闭数据库连接池
    if (pool) {
        await pool.end();
        console.log('✅ 数据库连接池已关闭');
    }

    // 关闭 Redis 连接
    if (client) {
        await client.quit();
        console.log('✅ Redis 连接已关闭');
    }

    process.exit(0);
});

// 启动服务器
app.listen(port, '0.0.0.0', () => {
    console.log(`✅ 服务器运行在 http://localhost:${port}`);
    console.log(`📝 环境: ${IS_PRODUCTION ? '生产环境' : '开发环境'}`);
    console.log(`🌐 API地址: http://localhost:${port}/api`);
    console.log(`📊 健康检查: http://localhost:${port}/api/health`);
});
