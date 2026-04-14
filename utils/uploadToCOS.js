// utils/uploadToCOS.js

// 导入腾讯云 COS SDK
const COS = require('cos-nodejs-sdk-v5');

// 从配置文件导入 COS 配置 - 改成 require
const { cosConfig } = require('../config/cloud.js');

// 创建 COS 实例
const cos = new COS({
    SecretId: cosConfig.SecretId,
    SecretKey: cosConfig.SecretKey
});

/**
 * 上传单个文件到腾讯云 COS
 */
const uploadToCOS = async (file, fileurl) => {
    return new Promise((resolve, reject) => {
        try {
            // 生成唯一的文件名，避免重名
            const fileExtension = getFileExtension(file.mimetype);
            const fileName = `${fileurl}/${Date.now()}-${Math.random().toString(36).substring(2, 15)}${fileExtension}`;

            console.log(`开始上传文件: ${fileName}`);

            // 调用腾讯云 COS SDK 上传文件
            cos.putObject({
                Bucket: cosConfig.Bucket,
                Region: cosConfig.Region,
                Key: fileName,
                Body: file.buffer,
                ContentType: file.mimetype
            }, (err, data) => {
                if (err) {
                    console.error('COS 上传失败:', err);
                    reject(new Error(`文件上传失败: ${err.message}`));
                } else {
                    console.log('COS 上传成功:', data);
                    const url = `https://${data.Location}`;
                    resolve(url);
                }
            });

        } catch (error) {
            console.error('上传过程出错:', error);
            reject(new Error(`上传过程出错: ${error.message}`));
        }
    });
};

/**
 * 上传多个文件到腾讯云 COS
 */
const uploadMultipleToCOS = async (files, fileurl) => {
    try {
        console.log(`开始上传 ${files.length} 个文件`);

        const uploadPromises = files.map(file => uploadToCOS(file, fileurl));
        const urls = await Promise.all(uploadPromises);

        console.log(`所有文件上传完成，共 ${urls.length} 个文件`);
        return urls;

    } catch (error) {
        console.error('批量上传失败:', error);
        throw new Error(`批量上传失败: ${error.message}`);
    }
};

/**
 * 根据 MIME 类型获取文件扩展名
 */
function getFileExtension(mimeType) {
    const extensions = {
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/png': '.png',
        'image/gif': '.gif',
        'image/webp': '.webp'
    };

    return extensions[mimeType] || '.jpg';
}

// 导出函数 - 改成 CommonJS
module.exports = {
    uploadToCOS,
    uploadMultipleToCOS
};