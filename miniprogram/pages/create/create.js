const api = require('../../utils/api.js');
const qr = require('../../utils/qr.js');

let seq = 0;
function key() {
  seq += 1;
  return 'b' + Date.now() + '_' + seq;
}

Page({
  data: {
    title: '',
    blocks: [],
    busy: false,
    resultUrl: '',
    resultInfo: '',
    qrTempPath: '',
    priv: false,
    pin: '',
    locked: false,
  },

  onShareAppMessage() {
    return { title: '扫码即看：图文视频做成一个二维码', path: '/pages/create/create' };
  },

  /* ---------------------------- 内容块 ---------------------------- */

  addText() {
    const blocks = this.data.blocks.concat([{ key: key(), type: 'text', text: '' }]);
    this.setData({ blocks });
  },

  onTitle(e) {
    this.setData({ title: e.detail.value });
  },

  onPrivChange(e) {
    const priv = !!e.detail.value;
    this.setData({ priv, pin: priv ? this.data.pin : '' });
  },

  onPinInput(e) {
    this.setData({ pin: e.detail.value });
  },

  onTextInput(e) {
    const index = e.currentTarget.dataset.index;
    this.setData({ ['blocks[' + index + '].text']: e.detail.value });
  },

  removeBlock(e) {
    const index = e.currentTarget.dataset.index;
    const blocks = this.data.blocks.slice();
    blocks.splice(index, 1);
    this.setData({ blocks });
  },

  chooseImages() {
    wx.chooseMedia({
      count: 9,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: (res) => {
        res.tempFiles.forEach((f) => this.pushAndUpload('image', f));
      },
    });
  },

  chooseVideo() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['video'],
      maxDuration: 600,
      sizeType: ['compressed'],
      success: (res) => {
        const f = res.tempFiles[0];
        if (f && f.size > 100 * 1024 * 1024) {
          wx.showModal({
            title: '视频有点大',
            content: '小程序内单个文件上限 100MB。这个视频请用网页端上传，那边支持到 500MB。',
            showCancel: false,
          });
          return;
        }
        this.pushAndUpload('video', f);
      },
    });
  },

  pushAndUpload(type, file) {
    const block = {
      key: key(),
      type,
      name: (file.tempFilePath || '').split('/').pop(),
      preview: type === 'image' ? file.tempFilePath : '',
      status: 'uploading',
      percent: 0,
    };

    const blocks = this.data.blocks.concat([block]);
    this.setData({ blocks });

    const index = blocks.length - 1;
    const contentType = type === 'video' ? 'video/mp4' : 'image/jpeg';

    api
      .uploadFile(file.tempFilePath, contentType, (p) => {
        this.setData({ ['blocks[' + index + '].percent']: Math.round(p * 100) });
      })
      .then((url) => {
        this.setData({
          ['blocks[' + index + '].url']: url,
          ['blocks[' + index + '].status']: 'done',
          ['blocks[' + index + '].percent']: 100,
        });
      })
      .catch((err) => {
        this.setData({
          ['blocks[' + index + '].status']: 'failed',
          ['blocks[' + index + '].error']: err.message,
        });
      });
  },

  /* ---------------------------- 生成 ---------------------------- */

  submit() {
    if (this.data.busy) return;

    const uploading = this.data.blocks.some((b) => b.status === 'uploading');
    if (uploading) {
      wx.showToast({ title: '还有文件在上传', icon: 'none' });
      return;
    }

    const failed = this.data.blocks.some((b) => b.status === 'failed');
    if (failed) {
      wx.showToast({ title: '有文件上传失败，删掉重试', icon: 'none' });
      return;
    }

    const blocks = [];
    this.data.blocks.forEach((b) => {
      if (b.type === 'text') {
        const t = (b.text || '').trim();
        if (t) blocks.push({ type: 'text', text: t });
      } else if (b.url) {
        blocks.push({ type: b.type, url: b.url });
      }
    });

    if (!blocks.length) {
      wx.showToast({ title: '先加点内容', icon: 'none' });
      return;
    }

    let pin = '';
    if (this.data.priv) {
      pin = (this.data.pin || '').trim();
      if (!/^\d{4,8}$/.test(pin)) {
        wx.showToast({ title: '口令要 4-8 位数字', icon: 'none' });
        return;
      }
    }

    this.setData({ busy: true });
    wx.showLoading({ title: '生成中', mask: true });

    api
      .createPage({ title: this.data.title.trim(), blocks, pin })
      .then((res) => {
        this.setData({ resultUrl: res.url, qrTempPath: '', locked: !!res.locked }, () => {
          this.renderQr(res.url);
        });
      })
      .catch((err) => {
        wx.showModal({ title: '生成失败', content: err.message, showCancel: false });
      })
      .then(() => {
        wx.hideLoading();
        this.setData({ busy: false });
      });
  },

  renderQr(url) {
    wx.createSelectorQuery()
      .select('#qrCanvas')
      .fields({ node: true, size: true })
      .exec((res) => {
        const item = res && res[0];
        if (!item || !item.node) return;

        const canvas = item.node;
        const ctx = canvas.getContext('2d');
        const dpr = wx.getWindowInfo ? wx.getWindowInfo().pixelRatio : 2;
        const px = Math.floor(item.width * dpr);

        canvas.width = px;
        canvas.height = px;

        const matrix = qr.makeQr(url, 'M');
        const info = qr.drawQr(ctx, matrix, px);

        wx.canvasToTempFilePath({
          canvas,
          success: (r) => this.setData({ qrTempPath: r.tempFilePath }),
        });

        this.setData({
          resultInfo:
            info.moduleCount + '×' + info.moduleCount + ' 模块 · 微信/支付宝可扫' +
            (this.data.locked ? ' · 🔒 已加口令' : ''),
        });
      });
  },

  /* ---------------------------- 结果操作 ---------------------------- */

  previewQr() {
    if (!this.data.qrTempPath) return;
    wx.previewImage({ urls: [this.data.qrTempPath] });
  },

  copyUrl() {
    wx.setClipboardData({ data: this.data.resultUrl });
  },

  saveQr() {
    if (!this.data.qrTempPath) {
      wx.showToast({ title: '二维码还在生成', icon: 'none' });
      return;
    }
    wx.saveImageToPhotosAlbum({
      filePath: this.data.qrTempPath,
      success: () => wx.showToast({ title: '已保存', icon: 'success' }),
      fail: (err) => {
        const msg = (err && err.errMsg) || '';
        if (msg.indexOf('auth') > -1) {
          wx.showModal({
            title: '需要相册权限',
            content: '保存二维码需要访问相册，去设置里打开？',
            success: (r) => r.confirm && wx.openSetting(),
          });
          return;
        }
        wx.showToast({ title: '保存失败', icon: 'none' });
      },
    });
  },
});