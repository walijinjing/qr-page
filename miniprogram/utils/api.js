const config = require('./config.js');

/** 会话令牌：认领过 openid 的页面靠它证明"我是主人" */
let sessionToken = '';
try {
  sessionToken = wx.getStorageSync('qr_token') || '';
} catch (e) {
  sessionToken = '';
}

function setToken(token) {
  sessionToken = token || '';
  try {
    if (token) wx.setStorageSync('qr_token', token);
    else wx.removeStorageSync('qr_token');
  } catch (e) {
    /* 存不进去也不影响本次会话 */
  }
}

/** 统一请求封装 */
function request(path, options) {
  const opts = options || {};
  const header = Object.assign({ 'Content-Type': 'application/json' }, opts.header || {});
  if (sessionToken) header.Authorization = 'Bearer ' + sessionToken;

  return new Promise((resolve, reject) => {
    wx.request({
      url: config.BASE_URL + path,
      method: opts.method || 'GET',
      data: opts.data,
      header,
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data);
        } else {
          const msg = (res.data && res.data.error) || '请求失败（' + res.statusCode + '）';
          reject(new Error(msg));
        }
      },
      fail(e) {
        reject(new Error('网络异常：' + ((e && e.errMsg) || '')));
      },
    });
  });
}

function fileSize(filePath) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().getFileInfo({
      filePath,
      success: (res) => resolve(res.size),
      fail: reject,
    });
  });
}

function readFile(filePath) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      success: (res) => resolve(res.data),
      fail: reject,
    });
  });
}

function readChunk(filePath, position, length) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      position,
      length,
      success: (res) => resolve(res.data),
      fail: reject,
    });
  });
}

const PART_SIZE = 5 * 1024 * 1024; // 小程序里一片 5MB 更稳，断了重传成本也低

/**
 * 分片上传：切片 → 逐片 PUT → 合并。和网页端走同一套接口，500MB 视频也能传。
 */
async function uploadFile(filePath, contentType, onProgress) {
  const size = await fileSize(filePath);
  const limit = contentType.indexOf('video/') === 0 ? 500 * 1024 * 1024 : 20 * 1024 * 1024;
  if (size > limit) {
    throw new Error('文件超出上限（' + Math.round(limit / 1024 / 1024) + 'MB）');
  }

  const name = (filePath.split('/').pop() || 'file').replace(/[?#]/g, '');
  const init = await request('/api/up/init', {
    method: 'POST',
    data: { filename: name, contentType, size, partSize: PART_SIZE },
  });

  const parts = [];
  let sent = 0;

  for (let i = 0; i < init.partCount; i++) {
    const start = i * init.partSize;
    const len = Math.min(init.partSize, size - start);
    const buf = await readChunk(filePath, start, len);

    const url =
      config.BASE_URL +
      '/api/up/part?key=' + encodeURIComponent(init.key) +
      '&uploadId=' + encodeURIComponent(init.uploadId) +
      '&part=' + (i + 1);

    const res = await new Promise((resolve, reject) => {
      wx.request({
        url,
        method: 'PUT',
        data: buf,
        header: { 'Content-Type': 'application/octet-stream' },
        success(r) {
          if (r.statusCode >= 200 && r.statusCode < 300 && r.data && r.data.etag) resolve(r.data);
          else reject(new Error((r.data && r.data.error) || '上传失败（' + r.statusCode + '）'));
        },
        fail(e) {
          reject(new Error('上传失败：' + ((e && e.errMsg) || '')));
        },
      });
    });

    parts.push({ partNumber: i + 1, etag: res.etag });
    sent += len;
    if (onProgress) onProgress(sent / size);
  }

  const done = await request('/api/up/done', {
    method: 'POST',
    data: { key: init.key, uploadId: init.uploadId, parts, partCount: init.partCount },
  });

  return done.publicUrl;
}

function createPage(payload) {
  return request('/api/page', { method: 'POST', data: payload });
}

function getPage(id) {
  return request('/api/page/' + id);
}

/** 用 wx.login 的 code 换 openid 和会话令牌 */
function wxLogin() {
  return new Promise((resolve, reject) => {
    wx.login({
      success(r) {
        if (!r.code) {
          reject(new Error('没拿到微信登录码'));
          return;
        }
        request('/api/wx/login', { method: 'POST', data: { code: r.code } })
          .then((res) => {
            setToken(res.token);
            resolve(res);
          })
          .catch(reject);
      },
      fail(e) {
        reject(new Error('微信登录失败：' + ((e && e.errMsg) || '')));
      },
    });
  });
}

/** 认领：把当前微信写成这一页的主人，之后只有本人能看 */
function claimPage(id) {
  return request('/api/page/' + id + '/claim', { method: 'POST' });
}

/** 私密内容：输口令换正文 */
function unlockPage(id, pin) {
  return request('/api/page/' + id + '/unlock', { method: 'POST', data: { pin } });
}

/** 从扫码结果里取出内容 id（兼容完整短链和纯 id） */
function extractId(text) {
  if (!text) return '';
  const m = /\/p\/([A-Za-z0-9]{6})/.exec(text);
  if (m) return m[1];
  const t = String(text).trim();
  if (/^[A-Za-z0-9]{6}$/.test(t)) return t;
  return '';
}

module.exports = {
  request,
  uploadFile,
  createPage,
  getPage,
  unlockPage,
  wxLogin,
  claimPage,
  setToken,
  extractId,
  BASE_URL: config.BASE_URL,
};