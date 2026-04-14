// 前端API配置文件
// 根据当前环境自动选择API地址

const API_CONFIG = {
    // 生产环境API地址
    sameOrigin: '/api',

    // 开发环境API地址
    development: 'http://localhost:3000/api',

    // 当前使用的API地址（自动检测）
    get baseURL() {
        if (window.__API_BASE_URL__) return window.__API_BASE_URL__;
        if (window.location.protocol === 'file:') return this.development;
        // 如果是localhost或127.0.0.1，使用开发环境
        if (window.location.hostname === 'localhost' ||
            window.location.hostname === '127.0.0.1') {
            return this.development;
        }
        // 否则使用生产环境
        return this.sameOrigin;
    }
};

// 导出API辅助函数
const API = {
    // 获取完整的API URL
    url(endpoint) {
        // 确保endpoint以/开头
        const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
        return `${API_CONFIG.baseURL}${path}`;
    },

    // 带token的fetch请求
    async fetch(endpoint, options = {}) {
        const token = localStorage.getItem('token');
        const headers = new Headers(options.headers || {});

        if (token && !headers.has('Authorization')) {
            headers.set('Authorization', `Bearer ${token}`);
        }

        const isFormData =
            typeof FormData !== 'undefined' &&
            options.body instanceof FormData;

        if (options.body != null && !isFormData && !headers.has('Content-Type')) {
            headers.set('Content-Type', 'application/json');
        }

        return fetch(this.url(endpoint), {
            ...options,
            headers
        });
    }
};

// 如果在浏览器环境，将API对象挂载到window
if (typeof window !== 'undefined') {
    window.API = API;
    window.API_CONFIG = API_CONFIG;
}
