const config = require('./config.js');

/** 统一请求封装 */
function request(path, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    wx.request({
      url: config.BASE_URL + path,
      method: opts.method || 'GET',
      data: opts.data,
      header: opts.header || { 'Content-Type': 'application/json' },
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

/**
 * 上传单个文件：先拿签名地址，再 PUT 上去。
 * 小程序不能像浏览器那样直传大文件，这里先按能跑通的方式做（≤100MB），
 * 超过的引导用户去网页端上传。
 */
async function uploadFile(filePath, contentType, onProgress) {
  const size = await fileSize(filePath);
  if (size > 100 * 1024 * 1024) {
    throw new Error('小程序内单个文件上限 100MB，更大的视频请用网页端上传');
  }

  const name = filePath.split('/').pop();
  const target = await request('/api/sign', {
    method: 'POST',
    data: { filename: name, contentType, size },
  });

  const buffer = await readFile(filePath);

  await new Promise((resolve, reject) => {
    const task = wx.request({
      url: target.uploadUrl,
      method: 'PUT',
      data: buffer,
      header: { 'Content-Type': contentType },
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error('上传失败（' + res.statusCode + '）'));
      },
      fail(e) {
        reject(new Error('上传失败：' + ((e && e.errMsg) || '')));
      },
    });

    if (onProgress && task && task.onProgressUpdate) {
      task.onProgressUpdate((res) => onProgress(res.progress / 100));
    }
  });

  return target.publicUrl;
}

function createPage(payload) {
  return request('/api/page', { method: 'POST', data: payload });
}

function getPage(id) {
  return request('/api/page/' + id);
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
  extractId,
  BASE_URL: config.BASE_URL,
};